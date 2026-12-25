#!/bin/bash
# Makes the .deb and the AppImage. Run as root on a clean Ubuntu 22.04 x64 machine (16 GB memory or more),
# from the root of the repository. The packages go to dist/.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
export DEBIAN_FRONTEND=noninteractive HOME=${HOME:-/root}
SDK=1.4.363.0

apt-get update -q
apt-get install -yq build-essential cmake git curl wget xz-utils pkg-config libclang-dev clang libssl-dev file fuse libfuse2 \
  libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libasound2-dev libpulse-dev libopenblas-dev libx11-dev libxtst-dev libxrandr-dev

command -v node >/dev/null || { curl -fsSL https://deb.nodesource.com/setup_20.x | bash -; apt-get install -yq nodejs; }
npm install -g pnpm@9.15.9
# Rust 1.100 moved the build folders; tauri-build 2.6 and ort-sys 2.0.0-rc.10 need the old place.
[ -x "$HOME/.cargo/bin/cargo" ] || curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.99.1
. "$HOME/.cargo/env"
rustup default 1.99.1

if [ ! -d "/opt/vulkan/$SDK" ]; then
  mkdir -p /opt/vulkan
  curl -fL --retry 3 -o /tmp/vulkan-sdk.tar.xz "https://sdk.lunarg.com/sdk/download/$SDK/linux/vulkansdk-linux-x86_64-$SDK.tar.xz"
  echo "197962f5cbf80baf2775a03336a01cee7c8745686c65aaa70d3f751ade4d7e43  /tmp/vulkan-sdk.tar.xz" | sha256sum -c -
  tar -xf /tmp/vulkan-sdk.tar.xz -C /opt/vulkan
fi
set +u; . "/opt/vulkan/$SDK/setup-env.sh" --set-dep-ld; set -u
export LIBRARY_PATH="$VULKAN_SDK/lib/VulkanLoader/lib${LIBRARY_PATH:+:$LIBRARY_PATH}"

# Do not tune the program for the CPU of the build machine.
export CMAKE_PROJECT_INCLUDE="$ROOT/scripts/release/force-portable-ggml.cmake"
export RUSTFLAGS="-C target-cpu=x86-64-v2" WHISPER_NO_AVX=ON WHISPER_NO_AVX2=ON CI=true

CMAKE_DISABLE_FIND_PACKAGE_OpenSSL=TRUE cargo build --release -p llama-helper --features vulkan
mkdir -p frontend/src-tauri/binaries dist
cp target/release/llama-helper frontend/src-tauri/binaries/llama-helper-x86_64-unknown-linux-gnu
(cd frontend && pnpm install --frozen-lockfile && pnpm exec tauri build --bundles deb,appimage --features vulkan)
node scripts/release/verify-portable-ggml.cjs target/release --require-llama

# The bundled libwayland-client breaks newer desktops, and the default AppImage runtime needs libfuse2.
WORK=$(mktemp -d)
cp target/release/bundle/appimage/*.AppImage "$WORK/app.AppImage"
cd "$WORK"
chmod +x app.AppImage
./app.AppImage --appimage-extract >/dev/null
find squashfs-root -name "libwayland-client.so*" -type f -delete
wget -q https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
wget -q https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
echo "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0  appimagetool-x86_64.AppImage" | sha256sum -c -
echo "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  runtime-x86_64" | sha256sum -c -
chmod +x appimagetool-x86_64.AppImage
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 ./appimagetool-x86_64.AppImage --no-appstream --runtime-file runtime-x86_64 squashfs-root "$ROOT/dist/Meeting-Notes-linux.AppImage"
cp "$ROOT"/target/release/bundle/deb/*.deb "$ROOT/dist/Meeting-Notes-linux.deb"
ls -l "$ROOT/dist"
