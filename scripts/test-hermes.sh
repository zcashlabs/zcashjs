#!/usr/bin/env bash
# Run dist/react-native on the Hermes engine React Native pins, through the real JSI
# module (packages/react-native/cpp) over the native library, after React Native's
# Babel preset, with React Native's AbortController (the abort-controller polyfill up to
# 0.86, its own abort-api from 0.87) and the companion's URL setup. Needs g++, git and
# `npm run build`; building Hermes (first run) also needs cmake, make and ICU (libicu-dev).
#
#   scripts/test-hermes.sh [--rn VERSION]
#
# VERSION (or RN_VERSION) picks the React Native release, default the example app's
# 0.79.2 (legacy Hermes). React Native 0.84 and later pin Hermes V1 (.hermesv1version,
# a Hermes release tag), e.g. --rn 0.88.1.
set -euo pipefail
RN_VERSION="${RN_VERSION:-0.79.2}"
while [ $# -gt 0 ]; do
  case "$1" in
    --rn) RN_VERSION="${2:?--rn needs a React Native version}"; shift 2 ;;
    *) echo "usage: scripts/test-hermes.sh [--rn VERSION]" >&2; exit 2 ;;
  esac
done
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$root/build/hermes-check"
mkdir -p "$work"
cmake="${CMAKE:-cmake}"

# Prerequisites, all reported at once. cmake, make and ICU only build Hermes, so a
# cached Hermes library runs without them.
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
# Legacy Hermes: .hermesversion ends in the commit up to React Native 0.82, and from 0.83
# is a release tag (hermes-v0.14.1). Hermes V1 (React Native 0.84+): .hermesv1version
# names a release tag of facebook/hermes.
# Hermes V1 builds the engine as libhermesvm, with JSI shared as the legacy libhermes has it.
hermes_repo=https://github.com/facebook/hermes.git
hermes_target=libhermes hermes_lib=API/hermes/libhermes.so hermes_flags=()
# A tag's commit; an annotated tag's is its peeled (^{}) entry.
tag_commit() {
  git ls-remote "$hermes_repo" "refs/tags/$1" "refs/tags/$1^{}" | sort -k2 | tail -n 1 | cut -f1
}
hermes_commit=
if [ -f "$rn/sdks/.hermesversion" ]; then
  hermes_commit="$(sed -n 's/.*-\([0-9a-f]\{40\}\)$/\1/p' "$rn/sdks/.hermesversion")"
  if [ -z "$hermes_commit" ]; then
    hermes_tag="$(tr -d '[:space:]' < "$rn/sdks/.hermesversion")"
    [ -z "$hermes_tag" ] || hermes_commit="$(tag_commit "$hermes_tag")"
  fi
elif [ -f "$rn/sdks/.hermesv1version" ]; then
  hermes_target=hermesvm hermes_lib=lib/libhermesvm.so hermes_flags=(-DHERMES_BUILD_SHARED_JSI=ON)
  hermes_tag="$(tr -d '[:space:]' < "$rn/sdks/.hermesv1version")"
  hermes_commit="$(tag_commit "$hermes_tag")"
fi
[ -n "$hermes_commit" ] || { echo "test:hermes: no Hermes version in React Native $RN_VERSION (sdks/)" >&2; exit 1; }
# One Hermes build per commit, so another RN_VERSION never reuses it.
hermes_build="$work/hermes-build/$hermes_commit"
if [ ! -f "$hermes_build/$hermes_lib" ]; then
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
  git clone -q "$hermes_repo" "$work/hermes-src"
fi
# A commit newer than the clone (another React Native version) is fetched by id.
git -C "$work/hermes-src" cat-file -e "$hermes_commit^{commit}" 2>/dev/null \
  || git -C "$work/hermes-src" fetch -q "$hermes_repo" "$hermes_commit"
git -C "$work/hermes-src" -c advice.detachedHead=false checkout -q "$hermes_commit"
if [ ! -f "$hermes_build/$hermes_lib" ]; then
  icu=()
  [ -n "${ICU_INCLUDE_DIR:-}" ] && icu=(-DICU_INCLUDE_DIR="$ICU_INCLUDE_DIR" -DICU_UC_LIBRARY_RELEASE="$ICU_UC" \
    -DICU_I18N_LIBRARY_RELEASE="$ICU_I18N" -DICU_DATA_LIBRARY_RELEASE="$ICU_DATA")
  "$cmake" -S "$work/hermes-src" -B "$hermes_build" -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release \
    -DHERMES_ENABLE_INTL=OFF -DHERMES_ENABLE_TEST_SUITE=OFF -DHERMES_ENABLE_DEBUGGER=OFF "${hermes_flags[@]}" "${icu[@]}" >/dev/null
  "$cmake" --build "$hermes_build" --target "$hermes_target" -j"$(nproc)" >/dev/null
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

# React Native 0.87+ installs its own AbortController/AbortSignal (src/private/webapis/
# dom/abort-api), whose AbortSignal.any holds dependents strongly (#301): the run uses it,
# transformed by this version's Babel preset, instead of the abort-controller polyfill.
rn_abort_api=
if [ -f "$rn/src/private/webapis/dom/abort-api/AbortSignal.js" ]; then
  rn_abort_api="$(node "$root/tests/react-native/rn-abort-api.mjs" "$RN_VERSION" "$rn")"
fi

# The native library built from bindings/ (host build, cached per bindings/ tree).
native="$(cd "$root" && node --input-type=module -e "import { buildMobileHost } from './scripts/build-native-wallet.js'; console.log(buildMobileHost());")"

HERMES_SRC="$work/hermes-src" HERMES_BUILD="$hermes_build" HERMES_LIB="$hermes_build/$hermes_lib" RN_ROOT="$rn" POLYFILLS="$work/polyfills/node_modules" \
  NATIVE="$native" BABEL="$babel/node_modules" RN_ABORT_API="$rn_abort_api" RN_VERSION="$RN_VERSION" \
  node "$root/tests/react-native/hermes/run.mjs"
