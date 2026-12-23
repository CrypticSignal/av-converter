# FFmpeg WebAssembly cores

`st/` (single-threaded Asyncify), `jspi/` (single-threaded JSPI), and `mt/` (multi-threaded) hold
the FFmpeg WebAssembly cores the converter loads, in place of the `@ffmpeg/core` and `@ffmpeg/core-mt`
npm packages. `src/utils/convertFile.ts` imports them, and Vite bundles them as content-hashed assets.
The converter selects cores in priority order: `mt` → `jspi` (when `WebAssembly.Suspending` is
available) → `st`.

## Why they're built from source

`@ffmpeg/core` and `@ffmpeg/core-mt` 0.13.0 (December 2026) upgrade to FFmpeg 9 (`n9.0.2`) and
Emscripten 6 (`6.0.10`), and now include both the 5 MB stack fix for libopus and `dav1d` 1.5.4 for
AV1 decoding. However, they still do not include an AV1 encoder.

These files are upstream's own production builds (`make prd`, `make prd-jspi`, and `make prd-mt`) of
ffmpeg.wasm [`v0.13.0`](https://github.com/ffmpegwasm/ffmpeg.wasm/releases/tag/v0.13.0) (commit
[`446408e`](https://github.com/ffmpegwasm/ffmpeg.wasm/commit/446408e72652486ca7f759ee777440e93cc81d40),
December 2026), with the patches in `patches/` applied (see below). Only the ES module files are
kept, as that's all the app uses (0.13 no longer produces a separate `ffmpeg-core.worker.js`). The
JavaScript API is the same as 0.13.0's, so they work with `@ffmpeg/ffmpeg` 0.13.x.

Like the npm packages, the cores are built with `--enable-gpl` and are licensed under the GPL (v2 or
later).

## Patches

The changes to ffmpeg.wasm are kept here as a series of patches applied to the pinned upstream
commit, rather than in a fork of it. Each patch is one change, with a message explaining it (made
with `git format-patch`), so each can be reviewed, updated, dropped or sent upstream on its own.
They add two AV1 encoding libraries to ffmpeg.wasm's Docker build, each built by a script in
`build/` and enabled in FFmpeg's configure (FFmpeg `n9.0.2` supports both, and upstream already
builds `dav1d` 1.5.4 to decode AV1).

1. **`0001-Build-SVT-AV1-to-encode-AV1-in-the-multi-threaded-co.patch`**:
   [SVT-AV1](https://gitlab.com/AOMediaCodec/SVT-AV1) 1.2.1 (`--enable-libsvtav1`) encodes AV1, in
   the multi-threaded core only: it always encodes with threads, and doesn't link without them. Its
   build script makes two changes to its source for WebAssembly:
   - It removes `-fstack-protector-strong`, as Emscripten has no stack protector.
   - It corrects three declarations that say a function returns `void` when it returns
     `EbErrorType`. Native code tolerates the mismatch, but in WebAssembly calling a function
     through the wrong signature traps.

   The converter runs it with `-svtav1-params lp=1` so it stays within the core's fixed pool of web
   workers. Limited to that, and without SIMD, it's slower than libaom here for the same quality
   (see below), but it's offered as a choice.
2. **`0002-Build-libaom-to-encode-AV1.patch`**:
   [libaom](https://aomedia.googlesource.com/aom) 3.9.1 (`--enable-libaom`) encodes AV1, in both
   cores. It's downloaded as the official release tarball, pinned by its SHA-256 checksum (its
   contents match the `v3.9.1` tag). ffmpeg.wasm already had a build script for it, `build/aom.sh`,
   but no Docker stage; the patch adds the stage and changes the script:
   - It sets `CMAKE_BUILD_TYPE`, which libaom 3.x needs.
   - It leaves out libaom's decoder (dav1d decodes AV1), and FFmpeg's wrapper for it
     (`--disable-decoder=libaom_av1`).
   - It builds libaom for realtime mode only (`CONFIG_REALTIME_ONLY`). In WebAssembly, its "good"
     mode took about 13 times as long as realtime mode at the fastest setting, for a file about 6%
     smaller and about 1 dB better on the test clip.

   It works in both cores, unlike SVT-AV1, and was faster than SVT-AV1 for the same quality in the
   multi-threaded core, on the two clips we tested. In Chromium, for 5 s of 720p, libaom at speed 6
   (`-cpu-used 6`) made a file the same size as SVT-AV1 at preset 10 with 1.5 dB higher PSNR, in
   half the time (15 s against 29 s); libaom at speed 8 took 5 s. These numbers come from a
   benchmark script that has since been removed. It is in the git history
   (`git log --diff-filter=D -- scripts/benchmark-encoders.mjs`).

A line-by-line walkthrough of the patches, and of how they apply, is in
[`patches/README.md`](patches/README.md).

The built cores are 38.5 MB (single-threaded Asyncify, ~13.3 MB gzipped), 31.3 MB (single-threaded
JSPI, ~11.1 MB gzipped), and 39.4 MB (multi-threaded, ~13.1 MB gzipped).

## Rebuilding

Once ffmpeg.wasm publishes a release with AV1 encoding support, these files can be deleted in
favour of the npm packages again. Until then, to rebuild (e.g. to pick up a newer upstream
commit), run this with Docker and buildx installed:

```bash
vendor/ffmpeg-core/build.sh [ffmpeg.wasm commit]
```

The commit can be on any branch of ffmpeg.wasm, or (by its full SHA) in a pull request or a fork
of it, e.g. to try a fix before it's merged. It clones ffmpeg.wasm, applies the patches in order,
runs both builds (about 15 minutes each on 4 cores) and copies the files here. Update the commit in
`build.sh` and this README to match.

To change a patch, or to update the series for a newer upstream commit, apply it as commits, edit
or rebase them, and export them again:

```bash
git clone https://github.com/ffmpegwasm/ffmpeg.wasm.git && cd ffmpeg.wasm
git checkout -b patches 446408e72652486ca7f759ee777440e93cc81d40
git am /path/to/av-converter/vendor/ffmpeg-core/patches/*.patch
# ... edit and commit, or: git rebase <newer commit>
git format-patch --zero-commit --no-signature -o /tmp/new-patches 446408e72652486ca7f759ee777440e93cc81d40..patches
```

Then, in the av-converter repo, delete the old `.patch` files in `patches/` and copy in the new ones
from `/tmp/new-patches`. Check the new files first (`git diff` shows what changed), and rebuild
before committing, so the cores match the patches. `patches/README.md` stays.
