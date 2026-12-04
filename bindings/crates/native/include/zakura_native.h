/* zcashjs-bindings-native C ABI (version 1). See crates/native/src/wire.rs for the
 * argument/result encoding. Every ZbBuffer returned must be passed to zb_buffer_free.
 *
 * Pointer arguments: `name` and `args` must point to `name_len` and `args_len` readable
 * bytes, and may be NULL only with a zero length. A NULL pointer with a nonzero length
 * (or a length over PTRDIFF_MAX) is refused: the call completes with an INVALID_ARGUMENT
 * error. A non-NULL pointer is not checked further, so it must be valid. */
#ifndef ZAKURA_NATIVE_H
#define ZAKURA_NATIVE_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct { uint8_t *ptr; size_t len; } ZbBuffer;
uint32_t zb_abi_version(void);
uint64_t zb_runtime_create(void);
/* The call the runtime is running finishes; calls still queued complete with a fatal
 * CLOSED without running. The runtime then closes its wallets, releasing their
 * directories, and its thread exits. */
void zb_runtime_destroy(uint64_t runtime);
uint64_t zb_call_start(uint64_t runtime, const uint8_t *name, size_t name_len, const uint8_t *args, size_t args_len);
ZbBuffer zb_call_wait(uint64_t ticket);
ZbBuffer zb_call_poll(uint64_t ticket);
/* Runs a call that completes on the calling thread: a stateless call on runtime 0, other
 * than network (grpc_next, voting_fetch), voting_wait, and file or proving-parameter calls.
 * Any other call would wait on another thread, so it is refused, unrun, with a fatal
 * METHOD_NOT_SUPPORTED: start it with zb_call_start or zb_call_start_cb. */
ZbBuffer zb_call(uint64_t runtime, const uint8_t *name, size_t name_len, const uint8_t *args, size_t args_len);
/* Wipes the buffer, then frees it: a result can hold keys, PCZTs or a hotkey secret. */
void zb_buffer_free(ZbBuffer buffer);
/* Receives a zb_call_start_cb result; the callee owns `result` and frees it. */
typedef void (*ZbCompletion)(void *context, ZbBuffer result);
/* Starts a call that completes through `done` instead of a ticket, so no thread waits
 * for it. `done` runs exactly once per call with `context`, on whichever thread
 * finishes it: a runtime's owner thread, a gRPC thread, or the calling thread before
 * zb_call_start_cb returns. It also runs (with CLOSED) for a call queued before
 * zb_runtime_destroy.
 * `done` must return promptly and must not wait for another call. A NULL `done`
 * starts nothing. */
void zb_call_start_cb(uint64_t runtime, const uint8_t *name, size_t name_len, const uint8_t *args, size_t args_len,
                      ZbCompletion done, void *context);
/* Sessions: one per JavaScript runtime using the library. zb_session_open returns 0 when
 * too many are open (calls with session 0 run as no session's, as zb_call_start does).
 * The calls and runtimes of a session, and what they leave on runtime 0 (gRPC calls,
 * native objects, voting drivers), are released by zb_session_close: it destroys the
 * session's runtimes as zb_runtime_destroy does, cancels its gRPC calls and voting
 * drivers and frees its objects. Later calls of a closed session fail with CLOSED.
 * zb_session_close is idempotent. zb_session_call refuses what zb_call refuses: start
 * those calls with zb_session_call_start_cb. */
uint64_t zb_session_open(void);
void zb_session_close(uint64_t session);
uint64_t zb_session_runtime_create(uint64_t session);
void zb_session_call_start_cb(uint64_t session, uint64_t runtime, const uint8_t *name, size_t name_len,
                              const uint8_t *args, size_t args_len, ZbCompletion done, void *context);
ZbBuffer zb_session_call(uint64_t session, uint64_t runtime, const uint8_t *name, size_t name_len,
                         const uint8_t *args, size_t args_len);
#ifdef __cplusplus
}
#endif
#endif
