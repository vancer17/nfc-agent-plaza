#!/bin/bash
# 为 Apple Silicon 演示服务构建可搬移的 FFmpeg，包含照片转码、剪辑、字幕与回放所需编解码器。
set -euo pipefail
dest="$1"
project="$PWD"
mkdir -p "$dest/bin" "$dest/licenses"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
export HOMEBREW_NO_AUTO_UPDATE=1 MACOSX_DEPLOYMENT_TARGET=14.0
brew install pkgconf x264 webp freetype harfbuzz fontconfig lame
curl -fsSL --retry 4 https://ffmpeg.org/releases/ffmpeg-8.1.1.tar.xz -o source.xz
echo 'b6863adde98898f42602017462871b5f6333e65aec803fdd7a6308639c52edf3  source.xz' | shasum -a 256 -c -
tar xf source.xz
cd ffmpeg-8.1.1
export PKG_CONFIG_PATH="$(brew --prefix)/lib/pkgconfig:$(brew --prefix)/share/pkgconfig"
./configure --disable-debug --disable-doc --disable-ffplay --disable-autodetect --disable-network \
  --disable-devices --enable-indev=lavfi --enable-gpl --enable-libx264 --enable-libwebp \
  --enable-libfreetype --enable-libharfbuzz --enable-libfontconfig --enable-libmp3lame \
  --enable-zlib --extra-cflags="-I$(brew --prefix)/include -I$(brew --prefix lame)/include" \
  --extra-ldflags="-L$(brew --prefix)/lib -L$(brew --prefix lame)/lib -Wl,-headerpad_max_install_names" \
  || { tail -100 ffbuild/config.log; exit 1; }
make -s -j"$(sysctl -n hw.ncpu)" ffmpeg ffprobe
cp ffmpeg ffprobe "$dest/bin/"
cp COPYING.GPLv2 LICENSE.md "$dest/licenses"
cp "$project/scripts/macos/ffmpeg.sh" "$dest/licenses/"
python3 "$project/scripts/macos/relocate.py" "$dest"
"$dest/bin/ffmpeg" -loglevel error -f lavfi -i color=size=128x128 -frames:v 1 -c:v libwebp -y test.webp
"$dest/bin/ffprobe" -loglevel error -show_entries stream=codec_name test.webp | grep webp
