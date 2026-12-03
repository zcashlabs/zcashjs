// Installs globalThis.__zakuraNative: the transport @zcashlabs/zcash.js uses on
// React Native to reach the Zakura core (zcashjs-bindings-native C ABI).
#pragma once
#include <jsi/jsi.h>
#include <ReactCommon/CallInvoker.h>
#include <memory>

namespace zakura {
class Session;
// The session lives while `runtime` can reach the transport; when it ends, or at
// close(), the native runtimes it created are destroyed (their wallets close).
std::shared_ptr<Session> install(facebook::jsi::Runtime &runtime,
                                 std::shared_ptr<facebook::react::CallInvoker> invoker);
// Any thread; idempotent. Pending results are dropped.
void close(const std::shared_ptr<Session> &session);
}  // namespace zakura
