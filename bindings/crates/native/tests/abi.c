/* C ABI smoke test: symbols, header, encoding and runtime lifecycle.
 *   cargo build --release -p zcashjs-bindings-native
 *   cc crates/native/tests/abi.c -Icrates/native/include -Ltarget/release -lzcashjs_bindings_native -o abi
 *   LD_LIBRARY_PATH=target/release ./abi        (DYLD_LIBRARY_PATH on macOS) */
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "zakura_native.h"

#define CHECK(cond, label) do { if (!(cond)) { fprintf(stderr, "FAIL: %s\n", label); return 1; } } while (0)

/* A zb_call_start_cb completion: records the result's status byte and frees it. */
struct completion { atomic_int calls; int status; };
static void complete(void *context, ZbBuffer result) {
  struct completion *c = context;
  c->status = result.len ? result.ptr[0] : -1;
  zb_buffer_free(result);
  atomic_fetch_add(&c->calls, 1);
}

int main(void) {
  CHECK(zb_abi_version() == 1, "abi version");
  /* identity() with no arguments: status 0 (ok), then a string value (tag 2). */
  ZbBuffer id = zb_call(0, (const uint8_t *)"identity", 8, NULL, 0);
  CHECK(id.len > 6 && id.ptr[0] == 0 && id.ptr[1] == 2, "identity result");
  CHECK(memmem(id.ptr, id.len, "zakura-native/1", 15) != NULL, "identity format");
  zb_buffer_free(id);
  /* transaction_id(bytes [1,2,3], u32 0): an error string (status 1). */
  const uint8_t args[] = {3, 3, 0, 0, 0, 1, 2, 3, 1, 0, 0, 0, 0};
  ZbBuffer tx = zb_call(0, (const uint8_t *)"transaction_id", 14, args, sizeof args);
  CHECK(tx.len > 2 && tx.ptr[0] == 1 && tx.ptr[1] == 2, "string error");
  zb_buffer_free(tx);
  /* Unknown function: fatal (status 2). Malformed arguments: error. */
  ZbBuffer unknown = zb_call(0, (const uint8_t *)"nope", 4, NULL, 0);
  CHECK(unknown.len > 1 && unknown.ptr[0] == 2, "unknown function is fatal");
  zb_buffer_free(unknown);
  const uint8_t bad[] = {9};
  ZbBuffer malformed = zb_call(0, (const uint8_t *)"identity", 8, bad, sizeof bad);
  CHECK(malformed.len > 1 && malformed.ptr[0] == 1, "malformed arguments");
  zb_buffer_free(malformed);
  /* A runtime runs owner-bound calls; poll eventually returns the result. */
  uint64_t runtime = zb_runtime_create();
  CHECK(runtime != 0, "runtime");
  uint64_t ticket = zb_call_start(runtime, (const uint8_t *)"storage_binding", 15, (const uint8_t[]){1, 1, 0, 0, 0}, 5);
  ZbBuffer polled;
  for (;;) {
    polled = zb_call_poll(ticket);
    if (!(polled.len == 1 && polled.ptr[0] == 3)) break;
    zb_buffer_free(polled);
  }
  CHECK(polled.ptr[0] == 1 && memmem(polled.ptr, polled.len, "STALE_HANDLE", 12) != NULL, "owner call result");
  zb_buffer_free(polled);
  /* Completion callbacks: once per call, from the owner thread or synchronously. */
  struct completion owner = {0, -1}, stateless = {0, -1};
  zb_call_start_cb(runtime, (const uint8_t *)"storage_binding", 15, (const uint8_t[]){1, 1, 0, 0, 0}, 5, complete, &owner);
  zb_call_start_cb(0, (const uint8_t *)"identity", 8, NULL, 0, complete, &stateless);
  while (atomic_load(&owner.calls) == 0 || atomic_load(&stateless.calls) == 0) sched_yield();
  CHECK(owner.status == 1 && stateless.status == 0, "completion results");
  zb_runtime_destroy(runtime);
  CHECK(atomic_load(&owner.calls) == 1 && atomic_load(&stateless.calls) == 1, "one completion per call");
  ZbBuffer closed = zb_call_wait(zb_call_start(runtime, (const uint8_t *)"storage_binding", 15, (const uint8_t[]){1, 1, 0, 0, 0}, 5));
  CHECK(closed.ptr[0] == 2 && memmem(closed.ptr, closed.len, "CLOSED", 6) != NULL, "destroyed runtime refuses calls");
  zb_buffer_free(closed);
  /* The blocking zb_call refuses calls that would wait on another thread. */
  uint64_t other = zb_runtime_create();
  ZbBuffer blocking = zb_call(other, (const uint8_t *)"identity", 8, NULL, 0);
  CHECK(blocking.ptr[0] == 2 && memmem(blocking.ptr, blocking.len, "METHOD_NOT_SUPPORTED", 20) != NULL, "zb_call refuses a runtime");
  zb_buffer_free(blocking);
  zb_runtime_destroy(other);
  const uint8_t next[] = {1, 1, 0, 0, 0};
  blocking = zb_call(0, (const uint8_t *)"grpc_next", 9, next, sizeof next);
  CHECK(blocking.ptr[0] == 2 && memmem(blocking.ptr, blocking.len, "METHOD_NOT_SUPPORTED", 20) != NULL, "zb_call refuses grpc_next");
  zb_buffer_free(blocking);
  /* Sessions (#350): calls and runtimes of a session; closing it destroys its runtimes
   * and refuses its later calls. */
  uint64_t session = zb_session_open();
  CHECK(session != 0, "session");
  uint64_t owned = zb_session_runtime_create(session);
  CHECK(owned != 0, "session runtime");
  struct completion in_session = {0, -1};
  zb_session_call_start_cb(session, 0, (const uint8_t *)"identity", 8, NULL, 0, complete, &in_session);
  while (atomic_load(&in_session.calls) == 0) sched_yield();
  CHECK(in_session.status == 0, "session call");
  struct completion on_owner = {0, -1};
  zb_session_call_start_cb(session, owned, (const uint8_t *)"identity", 8, NULL, 0, complete, &on_owner);
  while (atomic_load(&on_owner.calls) == 0) sched_yield();
  CHECK(on_owner.status == 0, "session owner call");
  ZbBuffer sync = zb_session_call(session, 0, (const uint8_t *)"identity", 8, NULL, 0);
  CHECK(sync.len > 1 && sync.ptr[0] == 0, "session blocking call");
  zb_buffer_free(sync);
  /* Like zb_call, zb_session_call refuses calls that would wait on another thread. */
  blocking = zb_session_call(session, owned, (const uint8_t *)"identity", 8, NULL, 0);
  CHECK(blocking.ptr[0] == 2 && memmem(blocking.ptr, blocking.len, "METHOD_NOT_SUPPORTED", 20) != NULL, "zb_session_call refuses a runtime");
  zb_buffer_free(blocking);
  blocking = zb_session_call(session, 0, (const uint8_t *)"grpc_next", 9, next, sizeof next);
  CHECK(blocking.ptr[0] == 2 && memmem(blocking.ptr, blocking.len, "METHOD_NOT_SUPPORTED", 20) != NULL, "zb_session_call refuses grpc_next");
  zb_buffer_free(blocking);
  zb_session_close(session);
  zb_session_close(session);
  ZbBuffer gone = zb_session_call(session, 0, (const uint8_t *)"identity", 8, NULL, 0);
  CHECK(gone.len > 1 && gone.ptr[0] == 2 && memmem(gone.ptr, gone.len, "CLOSED", 6) != NULL, "closed session refuses calls");
  zb_buffer_free(gone);
  ZbBuffer destroyed = zb_call_wait(zb_call_start(owned, (const uint8_t *)"identity", 8, NULL, 0));
  CHECK(destroyed.ptr[0] == 2 && memmem(destroyed.ptr, destroyed.len, "CLOSED", 6) != NULL, "closed session's runtime destroyed");
  zb_buffer_free(destroyed);
  puts("abi ok");
  return 0;
}
