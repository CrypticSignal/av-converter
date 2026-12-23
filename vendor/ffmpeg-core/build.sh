#!/usr/bin/env bash
# Rebuilds the FFmpeg WebAssembly cores in this directory from ffmpeg.wasm's source, with the
# patches in patches/ applied: they add SVT-AV1 and libaom (AV1 encoding).
#
# Why: @ffmpeg/core and @ffmpeg/core-mt 0.13.0 include the 5 MB stack for libopus and dav1d for
# AV1 decoding, but still don't include an AV1 encoder.
#
# Needs Docker with buildx. Takes about 30 minutes on 4 cores, and several GB of disk.
# Usage: vendor/ffmpeg-core/build.sh [commit]
# The commit can be on any branch, in a pull request, or in a fork of ffmpeg.wasm (give its full SHA).
set -euo pipefail

# The ffmpeg.wasm commit to build (tag v0.13.0). Update it (and the README) to pick up upstream changes.
COMMIT="${1:-446408e72652486ca7f759ee777440e93cc81d40}"
DEST="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

git clone --quiet https://github.com/ffmpegwasm/ffmpeg.wasm.git "$WORK/ffmpeg.wasm"
cd "$WORK/ffmpeg.wasm"
# A commit on no upstream branch (from a pull request or a fork) isn't cloned, but GitHub
# serves any commit in ffmpeg.wasm's fork network by its full SHA.
if ! git checkout --quiet "$COMMIT" 2>/dev/null; then
  git fetch --quiet origin "$COMMIT"
  git checkout --quiet FETCH_HEAD
fi

# Apply the patches in order (see the README).
for patch in "$DEST"/patches/*.patch; do
  git apply "$patch"
done

# The same production builds upstream publishes as @ffmpeg/core (ST + JSPI) and @ffmpeg/core-mt.
make prd
make prd-jspi
make prd-mt

# The app only uses the ES module builds (0.13 has no separate ffmpeg-core.worker.js).
mkdir -p "$DEST/st" "$DEST/jspi" "$DEST/mt"
cp packages/core/dist/esm/ffmpeg-core.js packages/core/dist/esm/ffmpeg-core.wasm "$DEST/st/"
cp packages/core/dist/esm/ffmpeg-core-jspi.js packages/core/dist/esm/ffmpeg-core-jspi.wasm "$DEST/jspi/"
cp packages/core-mt/dist/esm/ffmpeg-core.js packages/core-mt/dist/esm/ffmpeg-core.wasm "$DEST/mt/"
echo "Built ffmpeg.wasm $COMMIT into $DEST"
