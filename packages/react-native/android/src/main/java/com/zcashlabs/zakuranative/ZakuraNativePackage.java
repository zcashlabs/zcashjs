package com.zcashlabs.zakuranative;

import com.facebook.react.BaseReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.module.model.ReactModuleInfo;
import com.facebook.react.module.model.ReactModuleInfoProvider;
import java.util.HashMap;
import java.util.Map;

/**
 * Autolinking entry point. NativeZakura is a pure C++ TurboModule registered through
 * the C++ autolinking in react-native.config.js; this package provides the one Java
 * module, NativeZakuraStorage.
 */
public class ZakuraNativePackage extends BaseReactPackage {
  @Override
  public NativeModule getModule(String name, ReactApplicationContext context) {
    return NativeZakuraStorageSpec.NAME.equals(name) ? new ZakuraStorageModule(context) : null;
  }

  @Override
  public ReactModuleInfoProvider getReactModuleInfoProvider() {
    return () -> {
      Map<String, ReactModuleInfo> modules = new HashMap<>();
      modules.put(NativeZakuraStorageSpec.NAME, new ReactModuleInfo(NativeZakuraStorageSpec.NAME,
          ZakuraStorageModule.class.getName(), false, false, false, true));
      return modules;
    };
  }
}
