// Pure C++ TurboModule: install() adds the JSI transport to the calling runtime.
#pragma once
#include <ZakuraNativeSpecJSI.h>
#include <memory>
#include <mutex>
#include <vector>

namespace zakura {
class Session;
}

namespace facebook::react {

class NativeZakura : public NativeZakuraCxxSpec<NativeZakura> {
 public:
  static constexpr auto kModuleName = "NativeZakura";
  explicit NativeZakura(std::shared_ptr<CallInvoker> jsInvoker);
  // React Native drops the module with its instance (a reload or teardown): the
  // native runtimes its installs created are destroyed, releasing their wallets.
  ~NativeZakura() override;
  bool install(jsi::Runtime &runtime);

 private:
  std::mutex mutex_;
  std::vector<std::weak_ptr<zakura::Session>> sessions_;
};

}  // namespace facebook::react
