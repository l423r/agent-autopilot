#!/usr/bin/env bash
# Linux, native CPU build. Dependencies: curl, ca-certificates, tar, make,
# g++, cmake (tested with 3.31.6), util-linux, coreutils and FFmpeg 7.1.
# Only this installer needs network access. No service/config changes.
set -euo pipefail
umask 077
target=${1:-/opt/agent-autopilot-voice}
model=${2:-base}
case "$model" in
  tiny) hash=818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7 ;;
  base) hash=422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898 ;;
  *) echo 'Expected tiny or base' >&2; exit 1 ;;
esac
repo=$(realpath "$(dirname "$0")/..")
if [[ "$target" != /* || "$(realpath -m "$target")" != "$target" || "$target" == "$repo"/* || -e "$target" || -L "$target" ]]; then
  echo 'Use a new absolute directory outside the checkout' >&2
  exit 1
fi
for tool in curl cmake make g++ ffmpeg prlimit nice setpriv; do command -v "$tool" >/dev/null; done
work=$(mktemp -d "$(dirname "$target")/.voice.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
download() {
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 -o "$1" "$2"
  printf '%s  %s\n' "$3" "$1" | sha256sum -c -
}
mkdir app
download whisper.tgz https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.7.6 \
  166140e9a6d8a36f787a2bd77f8f44dd64874f12dd8359ff7c1f4f9acb86202e
revision=5359861c739e955e79d9a303bcbc70fb988958b1
download app/model.bin "https://huggingface.co/ggerganov/whisper.cpp/resolve/$revision/ggml-$model-q5_1.bin" "$hash"
download app/LICENSE.whisper https://raw.githubusercontent.com/openai/whisper/v20250625/LICENSE \
  b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d
tar -xzf whisper.tgz
cp whisper.cpp-1.7.6/LICENSE app/LICENSE.whisper.cpp
cmake -S whisper.cpp-1.7.6 -B build -DBUILD_SHARED_LIBS=OFF -DGGML_OPENMP=OFF \
  -DWHISPER_BUILD_TESTS=OFF -DCMAKE_BUILD_TYPE=Release
nice -n 15 cmake --build build --target whisper-cli -j1
install -m 700 build/bin/whisper-cli app/
(cd app && sha256sum whisper-cli model.bin > SHA256SUMS)
mv -T app "$target"
