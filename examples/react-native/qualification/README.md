# Physical Android qualification (#455 P4)

Runs the #455 journey on a physical Pixel with the packaged native React Native bindings,
against a disposable regtest stack on the host's loopback, reached from the phone over
`adb reverse`. No public network, real wallet or real funds is involved: the wallets use the
public BIP39 test vectors and a random per-run storage key.

- `journey.js`: the device phases. `Screen.js` shows them. `App.js` shows that screen only
  when the build was made with `ZCASH_QUALIFICATION_CONTROL` set (`app.config.js`). Only
  that build allows cleartext HTTP, and only to the host's `127.0.0.1` port.
- `host.mjs`: the host runner. Without `--run` it is a dry run. The only thing it does on the
  device is the read-only `adb devices` listing. It prints the exact commands a run would issue.

## Journey

Each phase is a fresh app launch. The app asks the host which phase to run
(`GET /phase`), asks it to mine (`POST /mine`), and posts one JSON result (`POST /result`).

1. `setup`: three encrypted `native-filesystem` wallets: A (funder), B (Ironwood) and C
   (Bonsai-only receiver). The host then funds A's Bonsai address with the PQ signer's
   `fund` tool, from a regtest coinbase.
2. `fund`: A runs explicit Bonsai discovery, then sends Bonsai to B's Ironwood address
   (`funding: 'bonsai'`).
3. `pay`: B's plain propose to C's Bonsai-only address is refused. So is one without
   recipient consent. The Ironwood to Bonsai payment then goes through
   (`funding: 'ironwood'`, `allowBonsaiRecipient`, v7).
4. `discover`: C sees the receipt only through `sync({ bonsai })`. Coverage is complete,
   with 300000 zatoshis.
5. `spend-sign`: C proposes the spend back to B and signs it. The host kills the app before
   broadcast.
6. `spend-recover`: after the relaunch, C finds the operation through `operations.list`
   and `get`, with no saved IDs. It broadcasts the stored bytes and confirms the same txid
   through `operations.resume`.
7. `handoff-export`: B's ordinary payment to A goes through `build` and `pczt.export`. The
   host then kills the app.
8. `handoff-resume`: after the relaunch, B finds the operation through
   `operations.list`/`get` and resumes it through `operations.artifact`. It then signs,
   proves, finalizes, broadcasts and confirms. **Dependency:** `operations.artifact` comes
   from #455 P3 (`fix/455-p3-restart-parity`). An SDK without it records
   `{ skipped: ... }` for phases 7 and 8.
9. `reopen`: each wallet refuses a wrong key (`STORAGE_KEY_MISMATCH`) and reopens with the
   right one. The accounts, operations and balances are recorded.

Results go to `/home/jack/nu8-tmp/455-mob-<run>/results.json`. A run also saves
`logcat.txt` (`ReactNativeJS`) and `stack/` (zakurad and ztreamerd logs).

## Building the APK (needs separate approval: native and gradle build)

This follows `/home/jack/nu8-tmp/build.sh`. Use an SDK tree that has `operations.artifact`,
and choose the control port before building (the default is 8790):

```sh
# repo root: npm ci && npm run build; cargo xtask build-mobile --targets android ... (or reuse
# /home/jack/nu8-tmp/native-android*), then node scripts/build-react-native-package.js --require android <out>
cd examples/react-native && npm install --no-audit --no-fund
ZCASH_QUALIFICATION_CONTROL=http://127.0.0.1:8790 npx expo prebuild --clean --platform android
cd android && ZCASH_QUALIFICATION_CONTROL=http://127.0.0.1:8790 \
  ./gradlew assembleRelease --no-daemon --max-workers=1 -PreactNativeArchitectures=arm64-v8a
# APK: examples/react-native/android/app/build/outputs/apk/release/app-release.apk
```

A release build bundles the JavaScript, so no Metro server or extra reverse port is needed.

## Run

```sh
node examples/react-native/qualification/host.mjs --device <serial> --apk <apk>           # dry run
ZAKURAD=... PQ_SIGNER=... node examples/react-native/qualification/host.mjs \
  --device <serial> --apk <apk> --run
```

## Approval checklist

- [ ] **Device:** the serial passed to `--device` is the approved Pixel. It shows as `device`
      in `adb devices`. `--run` refuses any other device.
- [ ] **Installed:** one APK, package `com.zcashlabs.zcashjs.example`, with the sha256 the
      dry run prints. `--run` refuses to start if that package is already installed.
- [ ] **Device changes during a run:** `adb reverse` for the control port and the regtest
      gRPC port, `adb install`, and `am start` / `am force-stop` of that package. Reads:
      `adb devices`, `pm list packages`, `logcat -d`. No settings are changed. Nothing is
      pushed to the device.
- [ ] **Data on the device:** the regtest wallets are created under the app's
      `noBackupFilesDir`. They are removed with the app.
- [ ] **Removed afterwards (even on failure):** both `adb reverse` entries and the app with
      its data (`adb uninstall com.zcashlabs.zcashjs.example`; `--keep-app` skips this).
      On the host, the Docker container is removed and the chain directory deleted.
- [ ] **Host:** zakurad, ztreamerd and the control server listen on `127.0.0.1` only.
      Docker runs through the ssh-to-localhost route. There is no public network.
