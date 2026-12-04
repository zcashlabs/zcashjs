#include "ZakuraJsi.h"
#include "zakura_native.h"

#include <atomic>
#include <cmath>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

using namespace facebook;

namespace zakura {
namespace {

// Argument bytes copied out of JS. They can hold a mnemonic, seed, passphrase or
// storage key, so they are wiped before the memory is freed (#285).
class Secret {
 public:
  explicit Secret(std::vector<uint8_t> bytes) : bytes_(std::move(bytes)) {}
  Secret(const Secret &) = delete;
  Secret &operator=(const Secret &) = delete;
  ~Secret() {
    // Volatile stores, which the compiler may not drop as dead before the free.
    volatile uint8_t *bytes = bytes_.data();
    for (size_t i = 0; i < bytes_.size(); i++) bytes[i] = 0;
  }
  const uint8_t *data() const { return bytes_.data(); }
  size_t size() const { return bytes_.size(); }

 private:
  std::vector<uint8_t> bytes_;
};

// Copy a Uint8Array argument (handles views at any offset).
std::vector<uint8_t> bytesOf(jsi::Runtime &rt, const jsi::Value &value) {
  if (!value.isObject()) throw jsi::JSError(rt, "INVALID_ARGUMENT");
  jsi::Object view = value.asObject(rt);
  jsi::Value backing = view.getProperty(rt, "buffer");
  if (!backing.isObject() || !backing.asObject(rt).isArrayBuffer(rt)) throw jsi::JSError(rt, "INVALID_ARGUMENT");
  jsi::ArrayBuffer buffer = backing.asObject(rt).getArrayBuffer(rt);
  const jsi::Value offsetValue = view.getProperty(rt, "byteOffset");
  const jsi::Value lengthValue = view.getProperty(rt, "byteLength");
  if (!offsetValue.isNumber() || !lengthValue.isNumber()) throw jsi::JSError(rt, "INVALID_ARGUMENT");
  const double offset = offsetValue.asNumber();
  const double length = lengthValue.asNumber();
  // Whole, finite and in bounds: a NaN fails every comparison, and converting it (or
  // an infinity) to size_t is undefined behaviour. A view object is app-supplied (any
  // JS can call __zakuraNative), so nothing here is trusted (#350).
  const double size = static_cast<double>(buffer.size(rt));
  if (!std::isfinite(offset) || !std::isfinite(length) || std::floor(offset) != offset ||
      std::floor(length) != length || !(offset >= 0) || !(length >= 0) || !(offset <= size) ||
      !(length <= size - offset)) {
    throw jsi::JSError(rt, "INVALID_ARGUMENT");
  }
  const uint8_t *data = buffer.data(rt) + static_cast<size_t>(offset);
  return std::vector<uint8_t>(data, data + static_cast<size_t>(length));
}

uint64_t idOf(jsi::Runtime &rt, const jsi::Value &value) {
  if (!value.isNumber()) throw jsi::JSError(rt, "INVALID_ARGUMENT");
  const double number = value.asNumber();
  if (!(number >= 0 && number <= 9007199254740991.0) || std::floor(number) != number) {
    throw jsi::JSError(rt, "INVALID_ARGUMENT");
  }
  return static_cast<uint64_t>(number);
}

// A native result buffer, freed by whichever thread releases it last.
class Result {
 public:
  explicit Result(ZbBuffer buffer) : buffer_(buffer) {}
  Result(const Result &) = delete;
  Result &operator=(const Result &) = delete;
  ~Result() { zb_buffer_free(buffer_); }
  size_t size() const { return buffer_.len; }
  uint8_t *data() { return buffer_.ptr; }

 private:
  ZbBuffer buffer_;
};

// A native result adopted by a JS ArrayBuffer without copying.
class ResultBuffer : public jsi::MutableBuffer {
 public:
  explicit ResultBuffer(std::shared_ptr<Result> result) : result_(std::move(result)) {}
  size_t size() const override { return result_->size(); }
  uint8_t *data() override { return result_->data(); }

 private:
  std::shared_ptr<Result> result_;
};

jsi::Value toUint8Array(jsi::Runtime &rt, std::shared_ptr<Result> result) {
  jsi::ArrayBuffer buffer(rt, std::make_shared<ResultBuffer>(std::move(result)));
  return rt.global().getPropertyAsFunction(rt, "Uint8Array").callAsConstructor(rt, buffer);
}

jsi::Function method(jsi::Runtime &rt, const char *name, unsigned arity, jsi::HostFunctionType body) {
  return jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, name), arity, std::move(body));
}

}  // namespace

// One install of the transport into one JS runtime. The functions it installs hold it,
// so it lives as long as JS can reach them; the TurboModule holds it weakly and closes
// it when React Native drops the module (a reload). Either way the runtimes it created
// are destroyed, releasing their wallets (#279).
//
// Threads (#280): the library completes calls on its own threads (#284), and they post
// only plain data (a call id and the result) to the JS thread through the CallInvoker.
// Promise resolvers stay in `pending_`, which only the JS thread touches. A completion
// that finds the session closed or gone, or a post the CallInvoker drops, frees its
// result and resolves nothing.
//
// The library knows the install as a session too (#350): every call names it, so the
// state runtime 0 keeps for it (gRPC calls, native objects, voting drivers) is
// released by zb_session_close when the install closes, as its JavaScript (gone after
// a reload) never will.
class Session {
 public:
  explicit Session(std::shared_ptr<react::CallInvoker> invoker)
      : invoker_(std::move(invoker)), id_(zb_session_open()) {}
  Session(const Session &) = delete;
  Session &operator=(const Session &) = delete;
  ~Session() {
    close();
    // The JS runtime released the transport, most likely while being torn down, when
    // releasing a jsi::Function is no longer safe: leak the resolvers of the calls that
    // never finished instead (a few handles per reload).
    if (!pending_.empty()) new std::unordered_map<uint64_t, jsi::Function>(std::move(pending_));
  }

  // Any thread. Destroys the runtimes this install created: each closes its wallets,
  // releasing their directories, once its current call finishes. Then closes the
  // library session, releasing runtime 0's state for this install. Results still on
  // their way are dropped. Idempotent.
  void close() {
    std::vector<uint64_t> runtimes;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      closed_.store(true, std::memory_order_release);
      runtimes.swap(runtimes_);
    }
    for (uint64_t runtime : runtimes) zb_runtime_destroy(runtime);
    zb_session_close(id_);
  }

  uint64_t id() const { return id_; }

  uint64_t createRuntime() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed()) return 0;
    const uint64_t runtime = zb_session_runtime_create(id_);
    if (runtime != 0) runtimes_.push_back(runtime);
    return runtime;
  }

  void destroyRuntime(uint64_t runtime) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      for (auto it = runtimes_.begin(); it != runtimes_.end(); ++it) {
        if (*it == runtime) {
          runtimes_.erase(it);
          break;
        }
      }
    }
    zb_runtime_destroy(runtime);
  }

  // JS thread: start a call; the promise resolves with its encoded result.
  static jsi::Value start(jsi::Runtime &rt, const std::shared_ptr<Session> &self, uint64_t runtime,
                          const std::string &name, const uint8_t *args, size_t length) {
    const uint64_t call = ++self->nextCall_;
    jsi::Function promise = rt.global().getPropertyAsFunction(rt, "Promise");
    jsi::Value result = promise.callAsConstructor(rt, method(rt, "executor", 2,
        [self, call](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *executor, size_t count) -> jsi::Value {
          if (count < 1) throw jsi::JSError(rt, "INVALID_ARGUMENT");
          self->pending_.emplace(call, executor[0].asObject(rt).asFunction(rt));
          return jsi::Value::undefined();
        }));
    zb_session_call_start_cb(self->id_, runtime, reinterpret_cast<const uint8_t *>(name.data()), name.size(), args,
                             length, &Session::complete, new Completion{self, call});
    return result;
  }

 private:
  struct Completion {
    std::weak_ptr<Session> session;
    uint64_t call;
  };

  bool closed() const { return closed_.load(std::memory_order_acquire); }

  // The library's thread: hand the result to the JS thread.
  static void complete(void *context, ZbBuffer buffer) noexcept {
    std::unique_ptr<Completion> completion(static_cast<Completion *>(context));
    try {
      auto result = std::make_shared<Result>(buffer);
      std::shared_ptr<Session> session = completion->session.lock();
      if (!session || session->closed()) return;
      session->invoker_->invokeAsync([weak = completion->session, call = completion->call, result](jsi::Runtime &rt) {
        // Checked again on the JS thread: the runtime may have been torn down meanwhile.
        std::shared_ptr<Session> session = weak.lock();
        if (session && !session->closed()) session->resolve(rt, call, result);
      });
    } catch (...) {
      // Out of memory: the call's result is lost.
    }
  }

  // JS thread.
  void resolve(jsi::Runtime &rt, uint64_t call, const std::shared_ptr<Result> &result) {
    auto it = pending_.find(call);
    if (it == pending_.end()) return;
    jsi::Function resolve = std::move(it->second);
    pending_.erase(it);
    resolve.call(rt, toUint8Array(rt, result));
  }

  const std::shared_ptr<react::CallInvoker> invoker_;
  // 0 if the library had no session to give: calls then run as no session's.
  const uint64_t id_;
  std::mutex mutex_;
  std::atomic<bool> closed_{false};
  std::vector<uint64_t> runtimes_;
  // JS thread only.
  std::unordered_map<uint64_t, jsi::Function> pending_;
  uint64_t nextCall_ = 0;
};

std::shared_ptr<Session> install(jsi::Runtime &rt, std::shared_ptr<react::CallInvoker> invoker) {
  if (zb_abi_version() != 1) throw jsi::JSError(rt, "PROTOCOL_MISMATCH");
  auto session = std::make_shared<Session>(std::move(invoker));
  jsi::Object native(rt);

  native.setProperty(rt, "call", method(rt, "call", 3,
      [session](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *args, size_t count) -> jsi::Value {
        if (count != 3 || !args[1].isString()) throw jsi::JSError(rt, "INVALID_ARGUMENT");
        const uint64_t runtime = idOf(rt, args[0]);
        const std::string name = args[1].asString(rt).utf8(rt);
        const Secret bytes(bytesOf(rt, args[2]));
        return toUint8Array(rt, std::make_shared<Result>(zb_session_call(session->id(), runtime,
            reinterpret_cast<const uint8_t *>(name.data()), name.size(), bytes.data(), bytes.size())));
      }));

  // Owner-thread and network calls: the library works on its own threads and completes
  // through Session::complete, which resolves the promise on the JS thread.
  native.setProperty(rt, "start", method(rt, "start", 3,
      [session](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *args, size_t count) -> jsi::Value {
        if (count != 3 || !args[1].isString()) throw jsi::JSError(rt, "INVALID_ARGUMENT");
        const uint64_t runtime = idOf(rt, args[0]);
        const std::string name = args[1].asString(rt).utf8(rt);
        const Secret bytes(bytesOf(rt, args[2]));
        return Session::start(rt, session, runtime, name, bytes.data(), bytes.size());
      }));

  native.setProperty(rt, "createRuntime", method(rt, "createRuntime", 0,
      [session](jsi::Runtime &, const jsi::Value &, const jsi::Value *, size_t) -> jsi::Value {
        return jsi::Value(static_cast<double>(session->createRuntime()));
      }));

  native.setProperty(rt, "destroyRuntime", method(rt, "destroyRuntime", 1,
      [session](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *args, size_t count) -> jsi::Value {
        if (count != 1) throw jsi::JSError(rt, "INVALID_ARGUMENT");
        session->destroyRuntime(idOf(rt, args[0]));
        return jsi::Value::undefined();
      }));

  rt.global().setProperty(rt, "__zakuraNative", std::move(native));
  return session;
}

void close(const std::shared_ptr<Session> &session) {
  if (session) session->close();
}

}  // namespace zakura
