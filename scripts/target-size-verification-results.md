# Target-Size Encoding Verification Results

Empirical verification of constrained file-size encoding claims against this repository's vendored multi-threaded FFmpeg WebAssembly core (`vendor/ffmpeg-core/mt`, FFmpeg + x264 core 165 + x265 + libvpx + libaom 3.9.1 realtime-only + SVT-AV1 v1.2.1) and upstream FFmpeg C source (`libavcodec/encode.c`, `libx264.c`, `libx265.c`, `libvpxenc.c`, `libaomenc.c`, `libsvtav1.c`, `libavformat/mux_utils.c`, `fftools/ffmpeg_mux.c`).

- **Script**: [`scripts/test-target-size.ts`](./test-target-size.ts)
- **Raw JSON output**: [`scripts/target-size-results.json`](./target-size-results.json)
- **Command run**: `node --experimental-strip-types scripts/test-target-size.ts --json scripts/target-size-results.json`

## Summary of Inaccuracies Found & Fixed

| # | Guide Claim / Previous Assumption | Verified Reality (FFmpeg Source + WASM Tests) | Fix Applied |
|---|---|---|---|
| 1 | Default `vbv-init` is `0.9` for x264/x265 and `0.67` for VP9/VP8/libaom | `libavcodec/encode.c` sets `rc_initial_buffer_occupancy = 3/4 * rc_buffer_size` (**`0.75`**) whenever `-bufsize` is set without `-rc_init_occupancy` (`libx264`, `libx265`, `libvpx-vp9`, `libvpx`, `libaom-av1`). Only `libsvtav1` ignores it and defaults to `0.9`. | Updated `defaultVbvInit` to `0.75` for x264/x265/VP9/VP8/libaom and `0.9` for SVT-AV1. |
| 2 | `libx265` does not reliably accept FFmpeg's `-maxrate` / `-bufsize` | `libavcodec/libx265.c` maps `-maxrate`/`-bufsize` directly AND populates `AVCPBProperties` (which stayed `0/0/0` when only `-x265-params` was used). Using `-rc_init_occupancy` when `vbv-init` is enabled also avoids `libx265.c`'s `vbvBufferInit == 0.9` overwrite bug. | `libx265` now passes `-maxrate`, `-bufsize`, and optional `-rc_init_occupancy`. |
| 3 | `libsvtav1` Capped CRF uses only `mbr=` (no VBV buffer) | `libavcodec/libsvtav1.c` maps `-maxrate` → `mbr` and applies a `1000 ms` VBV buffer (`buf-sz`) even in Capped CRF (`221,639 B` on 5s 300k clip ≈ `300k × (5 + 0.9s)`). `mbr-overshoot-pct` is rejected in vendored SVT-AV1 v1.2.1. | Enabled `cappedCrfUsesBufsize: true` for `libsvtav1`; emits `-maxrate` + `buf-sz` (+ optional `buf-initial-sz`). |
| 4 | VP9 & libaom 1-pass Constrained Quality (`-crf` + `-b:v` + `-maxrate` + `-bufsize`) strictly enforces the size cap | `-maxrate` is a **no-op in 1-pass** (`libvpxenc.c` & `libaomenc.c` only use it for 2-pass `maxsection_pct`). On a 5s noisy clip at 300k (`187.5 KB` raw), 1-pass CQ produced `293,010 B` (+56%) in VP9 and `284,159 B` (+52%) in libaom, while VP9 2-pass ABR hit `165,870 B` and CBR hit `210,174 B` / `215,008 B` (`≈ 300k × (5 + 0.75s)`). | Omitted no-op `-maxrate` in 1-pass CQ for VP9/VP8/libaom; added UI warning pointing to 2-pass / CBR / `-fs` for strict caps. |
| 5 | Strict CBR always pads quiet scenes with filler bits | Only `libx264` (`nal-hrd=cbr`, `186,156 B`) and `libx265` (`strict-cbr=1`, `184,235 B`) pad a 5s black clip to ~187.5 KB. `libvpx-vp9` (`4,453 B`), `libaom-av1` (`4,640 B`), and `libsvtav1` (`4,339 B`) do **not** pad quiet scenes AND can drain `vbv-init × bufsize` on complex clips (`210–215 KB`). | Added `strictCbrPadsFiller` flag; non-filler encoders now reserve `vbvInit × B` in Strict CBR math & estimation and show accurate copy. |
| 6 | Hard Cutoff (`-fs <targetBytes>`) never exceeds the target cap | `fftools/ffmpeg_mux.c` stops accepting new packets once written bytes ≥ limit, then flushes buffered packets and writes the container trailer (`moov` atom). `-fs 200000` in MP4 produced **`272,924 B`**. | `defaultFsMb` now reserves container trailer margin, and `estimateTargetSizeBytes` includes trailer overhead for `-fs`. |
| 7 | MPEG-TS `.ts` headroom `10%` (8% overhead) & AVI `2%` overhead | Measured 5s 300k libx264 CBR overhead: `.mp4` `+1.5%`, `.mkv` `+2.1%`, `.flv` `+2.2%`, `.avi` `+6.6%`, `.ts` **`+23.5%`**. | Raised MPEG-TS default headroom to `15%` (`12%` est. overhead), AVI to `6%` (`3%`), FLV/OGV to `2%`, MP4/MKV/WebM to `1%`. |
| 8 | Verified accurate (kept as-is) | `libx264` silent CBR trap (`-b:v` + `-bufsize` without `-maxrate` logs `VBV maxrate unspecified, assuming CBR`), `libx264` `nal-hrd=cbr` works in MP4/MKV/TS via FFmpeg, `-movflags +faststart` re-opens the output file in-place (compatible with `DISK_FS`), and all x264/x265 preset `rc-lookahead`/`qcomp`/`keyint` defaults match empirically. | Kept intact. |

## Measured Test Results

Fixtures: `noisy.mp4` (5s 320×240 30fps noisy video + audio, `6,396,011 B`) and `black.mp4` (5s 320×240 30fps static black, `9,629 B`).
Baseline raw video payload for 5s @ 300 kbps = **`187,500 B`** (`300k × (5 + 0.75s)` = **`215,625 B`**, `300k × (5 + 0.9s)` = **`221,250 B`**).

### 1. Noisy Clip Rate-Control Cap Behavior (5s, video-only, 300 kbps cap)

| Case | Exit Code(s) | Output Bytes | Notes |
|---|---|---|---|
| `libx264` Capped CRF (`-maxrate 300k -bufsize 300k`) | `0` | `219,708` | Matches VBV cap (`vbv-init` 0.75) + MP4 muxing |
| `libx264` silent CBR trap (`-b:v 300k -bufsize 600k`, no `-maxrate`) | `0` | `201,603` | Logged `VBV maxrate unspecified, assuming CBR` (`rc=cbr`) |
| `libx264` 2-Pass ABR (`300k`) | `0, 0` | `195,954` | Accurate 2-pass average bitrate |
| `libx265` Capped CRF (`-maxrate 300k -bufsize 600k`) | `0` | `210,243` | Logged `VBV/HRD buffer / max-rate / init: 600 / 300 / 0.750` + CPB populated |
| `libx265` Capped CRF (`-rc_init_occupancy 540000` → `vbv-init=0.9`) | `0` | `221,175` | Logged `VBV/HRD buffer / max-rate / init: 600 / 300 / 0.900` |
| `libx265` 2-Pass ABR (`300k`) | `0, 0` | `189,065` | Accurate 2-pass average bitrate |
| `libsvtav1` Capped CRF (`-maxrate 300k`, `buf-sz=1000`) | `0` | `221,639` | Logged `capped CRF / 28 / 300`, CPB `buffer size: 300000` |
| `libsvtav1` 1-Pass ABR (`-b:v 300k`, `rc=1`) | `0` | `187,161` | Logged `VBR / 300` |
| `libsvtav1` Strict CBR (`-b:v 300k`, `rc=2:buf-sz=1000`) | `0` | `195,680` | Logged `CBR / 300` (with SVT low-delay WIP warning) |
| `libvpx-vp9` 1-Pass Capped CRF (`-crf 24 -b:v 300k -bufsize 300k`) | `0` | **`293,010`** | **Overshot +56%** over 187.5 KB raw payload |
| `libvpx-vp9` 1-Pass Strict CBR (`-b:v/-minrate/-maxrate 300k -bufsize 300k`) | `0` | `210,174` | Within `300k × (5 + 0.75s)` VBV bound |
| `libvpx-vp9` 2-Pass ABR (`300k`) | `0, 0` | `165,870` | Strictly under cap |
| `libvpx` (VP8) 1-Pass Capped CRF (`-crf 10 -b:v 300k -bufsize 300k`) | `0` | `197,823` | Stayed close to cap |
| `libaom-av1` realtime Capped CRF (`-crf 28 -b:v 300k -bufsize 300k`) | `0` | **`284,159`** | **Overshot +52%** over 187.5 KB raw payload |
| `libaom-av1` realtime Strict CBR (`-b:v/-minrate/-maxrate 300k -bufsize 300k`) | `0` | `215,008` | Matches `300k × (5 + 0.75s) = 215,625 B` |
| `libx264` Hard Cutoff (`-fs 200000` in `.mp4`) | `0` | **`272,924`** | Exceeded `-fs` due to buffered packets + MP4 `moov` trailer |

### 2. Static Black Clip CBR Filler Padding (5s, video-only, 300 kbps = 187,500 B if padded)

| Encoder | Exit Code | Output Bytes | Pads Quiet Scenes? |
|---|---|---|---|
| `libx264` (`nal-hrd=cbr`, `.mp4`) | `0` | `186,156` | Yes (`filler=1`) |
| `libx265` (`strict-cbr=1`, `.mp4`) | `0` | `184,235` | Yes |
| `libvpx-vp9` (`VPX_CBR`, `.webm`) | `0` | `4,453` | No |
| `libaom-av1` (`AOM_CBR`, `.webm`) | `0` | `4,640` | No |
| `libsvtav1` (`rc=2`, `.webm`) | `0` | `4,339` | No |

### 3. Container Muxing Overhead (`libx264` CBR 300k, 5s video-only, 187,500 B raw)

| Container | Output Bytes | Overhead vs 187,500 B |
|---|---|---|
| `.mp4` (`+faststart`) | `190,389` | `+1.54%` |
| `.mkv` | `191,410` | `+2.09%` |
| `.flv` | `191,689` | `+2.23%` |
| `.avi` | `199,872` | `+6.60%` |
| `.ts` | `231,616` | **`+23.53%`** |

### 4. Verified Native Preset Defaults

- **`libx264`** (`qcomp=0.60`, `keyint=250`): `ultrafast: 0`, `superfast: 0`, `veryfast: 10`, `faster: 20`, `fast: 30`, `medium: 40`, `slow: 50`, `slower: 60`, `veryslow: 60`.
- **`libx265`** (`qcomp=0.60`, `keyint=250`): `ultrafast: 5`, `superfast: 10`, `veryfast: 15`, `faster: 15`, `fast: 15`, `medium: 20`, `slow: 25`, `slower: 40`, `veryslow: 40`.
- **`libsvtav1`** (30 fps): `gop size: 161` (~5s aligned to mini-GOP 16).
