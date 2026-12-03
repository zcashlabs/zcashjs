package com.zcashlabs.zakuranative;

import com.facebook.react.bridge.ReactApplicationContext;
import java.io.File;

/**
 * NativeZakuraStorage on Android: a directory inside the app's noBackupFilesDir, which
 * Auto Backup and device-to-device transfer always leave out, whatever the app's
 * backup rules say.
 */
public class ZakuraStorageModule extends NativeZakuraStorageSpec {
  ZakuraStorageModule(ReactApplicationContext context) {
    super(context);
  }

  @Override
  public String noBackupDirectory() {
    File directory = new File(getReactApplicationContext().getNoBackupFilesDir(), "zcash.js");
    if (!directory.mkdirs() && !directory.isDirectory()) {
      throw new IllegalStateException("Cannot create the no-backup directory " + directory);
    }
    return directory.getAbsolutePath();
  }
}
