# Pure C++ TurboModule for React Native autolinking (react-native.config.js).
cmake_minimum_required(VERSION 3.13)
project(ZakuraNative)
set(CMAKE_CXX_STANDARD 20)

set(ZAKURA_ROOT ${CMAKE_CURRENT_LIST_DIR}/..)

# The native library ships 64-bit Android ABIs only. The message names the package from
# its package.json: every native package ships this file unchanged (#391).
if(NOT ANDROID_ABI MATCHES "^(arm64-v8a|x86_64)$")
  file(READ "${ZAKURA_ROOT}/package.json" ZAKURA_PACKAGE_JSON)
  string(REGEX MATCH "\"name\": *\"([^\"]+)\"" ZAKURA_PACKAGE_NAME "${ZAKURA_PACKAGE_JSON}")
  message(FATAL_ERROR "The Zakura native module (${CMAKE_MATCH_1}) supports arm64-v8a and x86_64 only (building ${ANDROID_ABI}). "
    "Set reactNativeArchitectures=arm64-v8a,x86_64 in android/gradle.properties, or use the Expo config plugin.")
endif()

add_library(zcashjs_bindings_native SHARED IMPORTED)
# The Rust library has no SONAME. Linked by its path, libappmodules.so would record this
# build machine's absolute path as a dependency, fail to load on the device, and take
# React Native's own modules with it ('PlatformConstants' could not be found). Link by
# name so the app records plain libzcashjs_bindings_native.so, packaged beside it.
set_target_properties(zcashjs_bindings_native PROPERTIES
  IMPORTED_LOCATION ${CMAKE_CURRENT_LIST_DIR}/src/main/jniLibs/${ANDROID_ABI}/libzcashjs_bindings_native.so
  IMPORTED_NO_SONAME TRUE)

add_library(react_codegen_zakura_native OBJECT
  ${ZAKURA_ROOT}/cpp/NativeZakura.cpp
  ${ZAKURA_ROOT}/cpp/ZakuraJsi.cpp)
target_include_directories(react_codegen_zakura_native PUBLIC ${ZAKURA_ROOT}/cpp ${ZAKURA_ROOT}/include)
# React Native >= 0.76 merges its native libraries into libreactnative.so.
target_link_libraries(react_codegen_zakura_native jsi reactnative react_codegen_ZakuraNativeSpec
  zcashjs_bindings_native)
