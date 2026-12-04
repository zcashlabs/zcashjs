require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

# The Android-only builds (-native-android, -native-voting-android) ship neither this
# podspec nor the iOS library. packages/react-native assembled from an Android build only
# has no iOS library either, and is not autolinked on iOS (react-native.config.js).
# Named from package.json: every native package ships this file unchanged (#391).
unless File.exist?(File.join(__dir__, "ios/ZakuraNative.xcframework"))
  family = package["name"].sub(/-(android|ios)\z/, "")
  raise "#{package["name"]} has no iOS library: install #{family} with an iOS build, or #{family}-ios, for iOS"
end

Pod::Spec.new do |s|
  s.name         = "ZakuraNative"
  s.version      = package["version"]
  # CocoaPods caps a summary at 140 characters, which the packages' descriptions exceed (#379).
  s.summary      = "#{package["name"]}: the native Zakura core of zcash.js for React Native"
  s.description  = package["description"]
  s.homepage     = "https://github.com/zcashlabs/zcashjs"
  s.license      = package["license"]
  s.authors      = "Zcash Labs"
  s.platforms    = { :ios => "15.1" }
  # Apps install the pod from node_modules (a :path pod, through autolinking), which never
  # reads this. Tools that do (`pod spec lint`, `pod repo push`) get the npm tarball the
  # package is installed from: its files are this pod's, under the tarball's package/.
  s.source       = { :http => "https://registry.npmjs.org/#{package["name"]}/-/#{package["name"].split("/").last}-#{package["version"]}.tgz",
                     :flatten => true }

  s.source_files = "cpp/**/*.{h,cpp}", "ios/**/*.{h,mm}", "include/*.h"
  s.public_header_files = "ios/ZakuraModuleProvider.h"
  # Built by `cargo xtask build-mobile` in bindings/ (device + simulator).
  s.vendored_frameworks = "ios/ZakuraNative.xcframework"
  # The library's privacy manifest (#289), in a bundle of its own so it never clashes
  # with the app's PrivacyInfo.xcprivacy: no tracking, no collected data, and the
  # required-reason APIs its bundled SQLite calls (stat/fstat/lstat: FileTimestamp
  # C617.1; statfs/fstatfs: DiskSpace E174.1). See docs/api/platforms.md.
  s.resource_bundles = { "ZakuraNativePrivacy" => ["ios/PrivacyInfo.xcprivacy"] }
  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++20",
    "HEADER_SEARCH_PATHS" => "\"$(PODS_TARGET_SRCROOT)/include\" \"$(PODS_TARGET_SRCROOT)/cpp\""
  }

  # An app's Podfile (React Native's react_native_pods.rb) defines
  # install_modules_dependencies: React Native's pods for the app's architecture. Outside
  # one (`pod spec lint`, `pod lib lint`, `pod ipc spec`, `pod repo push`) it is
  # undefined (#379), and the pod depends on React-Core, which the module's headers need.
  if respond_to?(:install_modules_dependencies, true)
    install_modules_dependencies(s)
  else
    s.dependency "React-Core"
  end
end
