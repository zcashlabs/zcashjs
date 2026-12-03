#!/usr/bin/env bash
# Run dist/react-native on the Hermes engine React Native pins, through the real JSI
# module (packages/react-native/cpp) over the native library, after React Native's
# Babel preset, with React Native's abort-controller polyfill and the companion's URL
# setup. Needs g++, git and `npm run build`; building Hermes (first run) also needs
# cmake, make and ICU (libicu-dev).
set -euo pipefail
RN_VERSION="${RN_VERSION:-0.79.2}"
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$root/build/hermes-check"
mkdir -p "$work"
cmake="${CMAKE:-cmake}"

# Prerequisites, all reported at once. cmake, make and ICU only build Hermes, so a
# cached libhermes.so runs without them.
report() {
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "test:hermes: missing prerequisites:" >&2
    printf '  - %s\n' "${missing[@]}" >&2
    exit 1
  fi
}
missing=()
for tool in git g++; do command -v "$tool" >/dev/null || missing+=("$tool"); done
report

# React Native package (CallInvoker headers, pinned Hermes commit), cached per RN_VERSION.
RN_VERSION="$RN_VERSION" "$root/scripts/check-react-native-cpp.sh" >/dev/null
rn="$root/build/rn-cpp-check/$RN_VERSION/rn"
hermes_commit="$(sed -n 's/.*-\([0-9a-f]\{40\}\)$/\1/p' "$rn/sdks/.hermesversion")"
[ -n "$hermes_commit" ]
# One Hermes build per commit, so another RN_VERSION never reuses it.
hermes_build="$work/hermes-build/$hermes_commit"
if [ ! -f "$hermes_build/API/hermes/libhermes.so" ]; then
  command -v "$cmake" >/dev/null || missing+=("$cmake")
  command -v make >/dev/null || missing+=(make)
  if [ -n "${ICU_INCLUDE_DIR:-}" ]; then
    [ -f "$ICU_INCLUDE_DIR/unicode/uchar.h" ] || missing+=("ICU headers (no unicode/uchar.h in ICU_INCLUDE_DIR=$ICU_INCLUDE_DIR)")
  elif ! pkg-config --exists icu-uc 2>/dev/null \
    && ! printf '#include <unicode/uchar.h>\n' | g++ -x c++ -fsyntax-only - 2>/dev/null; then
    missing+=("ICU headers (libicu-dev, or set ICU_INCLUDE_DIR, ICU_UC, ICU_I18N, ICU_DATA)")
  fi
  report
fi
if [ ! -d "$work/hermes-src" ]; then
  git clone -q https://github.com/facebook/hermes.git "$work/hermes-src"
fi
git -C "$work/hermes-src" -c advice.detachedHead=false checkout -q "$hermes_commit"
if [ ! -f "$hermes_build/API/hermes/libhermes.so" ]; then
  icu=()
  [ -n "${ICU_INCLUDE_DIR:-}" ] && icu=(-DICU_INCLUDE_DIR="$ICU_INCLUDE_DIR" -DICU_UC_LIBRARY_RELEASE="$ICU_UC" \
    -DICU_I18N_LIBRARY_RELEASE="$ICU_I18N" -DICU_DATA_LIBRARY_RELEASE="$ICU_DATA")
  "$cmake" -S "$work/hermes-src" -B "$hermes_build" -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release \
    -DHERMES_ENABLE_INTL=OFF -DHERMES_ENABLE_TEST_SUITE=OFF -DHERMES_ENABLE_DEBUGGER=OFF "${icu[@]}" >/dev/null
  "$cmake" --build "$hermes_build" --target libhermes -j"$(nproc)" >/dev/null
fi

# What React Native installs around Hermes, and Metro's Babel preset.
if [ ! -d "$work/polyfills/node_modules/react-native-url-polyfill" ]; then
  mkdir -p "$work/polyfills" && (cd "$work/polyfills" && printf '{"private":true}\n' > package.json \
    && npm install --ignore-scripts --no-audit --no-fund abort-controller@3.0.0 react-native-url-polyfill@2.0.0 >/dev/null)
fi
babel="$work/babel/$RN_VERSION"
if [ ! -d "$babel/node_modules/@react-native/babel-preset" ]; then
  mkdir -p "$babel" && (cd "$babel" && printf '{"private":true}\n' > package.json \
    && npm install --ignore-scripts --no-audit --no-fund @babel/core@7 "@react-native/babel-preset@$RN_VERSION" >/dev/null)
fi

# The native library built from bindings/ (host build, cached per bindings/ tree).
native="$(cd "$root" && node --input-type=module -e "import { buildMobileHost } from './scripts/build-native-wallet.js'; console.log(buildMobileHost());")"

HERMES_SRC="$work/hermes-src" HERMES_BUILD="$hermes_build" RN_ROOT="$rn" POLYFILLS="$work/polyfills/node_modules" \
  NATIVE="$native" BABEL="$babel/node_modules" node "$root/tests/react-native/hermes/run.mjs"
