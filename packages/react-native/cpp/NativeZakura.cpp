#include "NativeZakura.h"
#include "ZakuraJsi.h"

namespace facebook::react {

NativeZakura::NativeZakura(std::shared_ptr<CallInvoker> jsInvoker)
    : NativeZakuraCxxSpec(std::move(jsInvoker)) {}

NativeZakura::~NativeZakura() {
  std::lock_guard<std::mutex> lock(mutex_);
  for (auto &session : sessions_) zakura::close(session.lock());
}

bool NativeZakura::install(jsi::Runtime &runtime) {
  auto session = zakura::install(runtime, jsInvoker_);
  std::lock_guard<std::mutex> lock(mutex_);
  sessions_.push_back(session);
  return true;
}

}  // namespace facebook::react
