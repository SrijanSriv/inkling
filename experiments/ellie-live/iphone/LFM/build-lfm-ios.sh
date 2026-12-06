#!/bin/sh
# Builds the LFM2.5-Audio runner (llama.cpp PR 18641, commit ec9d1fd) for iOS arm64 with Metal, as static
# libraries in build/lfm, which the Voice target links. Usage: LFM/build-lfm-ios.sh [path to that llama.cpp checkout]
set -eu
SRC=${1:-$HOME/models/lfm-audio/llama.cpp}
HERE=$(cd "$(dirname "$0")/.." && pwd)
B=$HERE/build/lfm-cmake
OUT=$HERE/build/lfm
[ "$(git -C "$SRC" rev-parse --short=7 HEAD)" = ec9d1fd ] || echo "warning: $SRC is not at ec9d1fd"
cmake -S "$SRC" -B "$B" -G Xcode -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=18.0 \
  -DBUILD_SHARED_LIBS=OFF -DLLAMA_OPENSSL=OFF -DLLAMA_CURL=OFF -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_NATIVE=OFF \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=OFF -DLLAMA_BUILD_TOOLS=ON \
  -DCMAKE_XCODE_ATTRIBUTE_CODE_SIGNING_ALLOWED=NO >/dev/null
cmake --build "$B" --config Release --target liquid-audio -- -sdk iphoneos -quiet
rm -rf "$OUT"; mkdir -p "$OUT/lib" "$OUT/include"
find "$B" -path '*Release-iphoneos*' -name 'lib*.a' ! -name 'libcpp-httplib.a' -exec cp {} "$OUT/lib/" \;
for d in include common ggml/include tools/mtmd tools/liquid-audio vendor; do cp -R "$SRC/$d/." "$OUT/include/"; done
echo "built $(ls "$OUT/lib" | wc -l | tr -d ' ') libraries in $OUT"
