# Video Encoder Preset Benchmark Results

Empirical comparison of `libx264` (CRF 23) and `libx265` (CRF 28) presets against this repository's vendored FFmpeg WebAssembly cores (`vendor/ffmpeg-core/mt` and `vendor/ffmpeg-core/jspi`) in headless Chrome via Playwright, measuring encode time, output size, PSNR, and VMAF via native FFmpeg's `libvmaf` filter.

- **Script**: [`scripts/benchmark-presets.ts`](./benchmark-presets.ts)
- **Raw JSON output**: [`scripts/preset-benchmark-results.json`](./preset-benchmark-results.json)
- **Commands run**:
  - `node scripts/benchmark-presets.ts --core mt --fixture standard --json scripts/preset-benchmark-results.json --markdown scripts/preset-benchmark-results.md`
  - `node scripts/benchmark-presets.ts --core jspi --encoders libx264 --presets veryfast,faster,fast,medium --fixture standard`
- **Input**: Deterministic 6 s `1280x720` @ `30 fps` (180 frames) multi-scene reference clip (animated color gradients, zooming Mandelbrot fractal, scrolling `testsrc2` pattern, 0.5 s `xfade` cross-fades and fade-out), encoded as high-bitrate H.264 CRF 16 MP4 (~5.0 MB, ~6.9 Mbps).
- **Host CPU**: Intel(R) Xeon(R) CPU @ 2.30GHz (4 cores)
- **Quality tool**: Native FFmpeg (`N-130956-g65a7c554fe-20261226`) with `libvmaf` (mean, harmonic mean, 5th-percentile `p05`, and min) and composite `psnr`.

## Key Takeaways

1. **`libx264` (CRF 23): `faster` is the sharpest quality-per-second upgrade over `veryfast`.**
   - `veryfast` has the **lowest VMAF of the entire ladder** (`94.55` mean, `85.08` p05 / `82.34` min on `mt`), because its minimal `subme=2`, `ref=1`, `trellis=0`, and `rc-lookahead=10` drop detail more aggressively at the same CRF number.
   - Moving from `veryfast` → `faster` captures **~82% of the total VMAF gain between `veryfast` and `slow`** (`+1.50` VMAF mean, **`+3.28` p05 VMAF**, `+0.91 dB` PSNR on `mt`; `+1.47` VMAF mean, `+3.70` p05 VMAF on `jspi`) for **`1.42x` encode time on `mt`** (`1.60x` on `jspi`) and `+8.7%` file size.
   - Beyond `faster`, diminishing returns hit hard: `fast` adds another `+33%` encode time (`1.88x` vs `veryfast`) and `+6.9%` file size for only `+0.18` VMAF; `medium` takes `2.42x` vs `veryfast` for only `+0.32` VMAF over `faster`.
   - `ultrafast` (`+161%` size) and `superfast` (`+80%` size) disable `mbtree` (`rc-lookahead=0`) and bloat CRF output dramatically.
2. **`libx265` (CRF 28): keep `veryfast` (no gain from `faster`).**
   - `veryfast` (`27.73 s`, VMAF `90.89`) and `faster` (`28.52 s`, VMAF `90.96`) are virtually identical in x265.
   - `medium` (`37.81 s`, `1.36x` of `veryfast`) beat `fast` (`39.34 s`) in both speed and efficiency (`-2.9%` smaller, `+1.16` VMAF), but at `0.16x` real-time (~6× slower than real-time on 720p), `veryfast` remains the more practical browser default.

## 1. `libx264` (CRF 23, `mt` core, `-threads 4`)

| Preset | Time | vs `veryfast` | Speed | Size | vs `veryfast` | Bitrate | VMAF (mean) | VMAF (hmean) | VMAF (p05 / min) | PSNR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ultrafast` | 2.81 s | 0.33x | 2.14x | 5541.5 KB | +161.2% | 7566 kbps | 98.13 (+3.58) | 98.06 | 94.25 / 92.13 | 46.63 dB |
| `superfast` | 4.65 s | 0.55x | 1.29x | 3807.8 KB | +79.5% | 5199 kbps | 97.24 (+2.69) | 97.10 | 91.20 / 88.41 | 45.00 dB |
| **`veryfast`** (default) | 8.41 s | 1.00x | 0.71x | 2121.5 KB | +0.0% | 2897 kbps | **94.55** | 94.12 | 85.08 / 82.34 | 41.80 dB |
| `faster` | 11.92 s | 1.42x | 0.50x | 2305.4 KB | +8.7% | 3148 kbps | 96.05 (+1.50) | 95.79 | 88.36 / 86.15 | 42.71 dB |
| `fast` | 15.82 s | 1.88x | 0.38x | 2464.2 KB | +16.2% | 3364 kbps | 96.23 (+1.68) | 96.00 | 88.80 / 86.27 | 43.21 dB |
| `medium` | 20.37 s | 2.42x | 0.29x | 2369.7 KB | +11.7% | 3236 kbps | 96.37 (+1.82) | 96.16 | 89.15 / 87.57 | 43.20 dB |
| `slow` | 31.34 s | 3.73x | 0.19x | 2345.8 KB | +10.6% | 3203 kbps | 96.38 (+1.83) | 96.17 | 88.95 / 87.27 | 43.22 dB |

## 2. `libx264` (CRF 23, `jspi` single-threaded fallback core)

| Preset | Time | vs `veryfast` | Speed | Size | vs `veryfast` | Bitrate | VMAF (mean) | VMAF (hmean) | VMAF (p05 / min) | PSNR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`veryfast`** (default) | 25.29 s | 1.00x | 0.24x | 2157.7 KB | +0.0% | 2946 kbps | **94.86** | 94.43 | 84.45 / 83.73 | 41.77 dB |
| `faster` | 40.46 s | 1.60x | 0.15x | 2319.6 KB | +7.5% | 3167 kbps | 96.33 (+1.47) | 96.09 | 88.15 / 87.08 | 42.67 dB |
| `fast` | 53.57 s | 2.12x | 0.11x | 2437.4 KB | +13.0% | 3328 kbps | 96.53 (+1.67) | 96.31 | 88.47 / 87.16 | 43.19 dB |
| `medium` | 67.14 s | 2.65x | 0.09x | 2335.2 KB | +8.2% | 3188 kbps | 96.67 (+1.81) | 96.46 | 88.75 / 87.72 | 43.16 dB |

## 3. `libx265` (CRF 28, `mt` core, `-threads 4`)

| Preset | Time | vs `veryfast` | Speed | Size | vs `veryfast` | Bitrate | VMAF (mean) | VMAF (hmean) | VMAF (p05 / min) | PSNR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ultrafast` | 13.91 s | 0.50x | 0.43x | 1031.5 KB | -10.3% | 1408 kbps | 87.20 (-3.69) | 85.45 | 68.97 / 63.97 | 38.01 dB |
| `superfast` | 19.54 s | 0.70x | 0.31x | 1161.1 KB | +1.0% | 1585 kbps | 90.47 (-0.42) | 89.38 | 75.77 / 71.46 | 39.13 dB |
| **`veryfast`** (default) | 27.73 s | 1.00x | 0.22x | 1149.5 KB | +0.0% | 1570 kbps | **90.89** | 89.67 | 75.05 / 73.87 | 39.16 dB |
| `faster` | 28.52 s | 1.03x | 0.21x | 1155.3 KB | +0.5% | 1577 kbps | 90.96 (+0.07) | 89.75 | 75.23 / 74.32 | 39.16 dB |
| `fast` | 39.34 s | 1.42x | 0.15x | 1174.0 KB | +2.1% | 1603 kbps | 91.55 (+0.66) | 90.50 | 77.10 / 72.32 | 39.47 dB |
| `medium` | 37.81 s | 1.36x | 0.16x | 1116.4 KB | -2.9% | 1524 kbps | 92.05 (+1.16) | 91.08 | 76.62 / 75.37 | 39.69 dB |
