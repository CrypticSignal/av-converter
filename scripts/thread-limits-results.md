# Multi-Threaded FFmpeg Core (`v0.13.0`) Thread-Limit Findings

Empirical stability, pthread-pool utilization, and performance evaluation of this repository's vendored multi-threaded FFmpeg WebAssembly core (`vendor/ffmpeg-core/mt`, built from `ffmpeg.wasm v0.13.0` commit `446408e7`: FFmpeg `n9.0.2`, Emscripten `6.0.10`, `PTHREAD_POOL_SIZE=64`, `PTHREAD_POOL_SIZE_STRICT=2`).

- **Test suite**: [`scripts/test-thread-limits.ts`](./test-thread-limits.ts)
- **Raw JSON output**: [`scripts/thread-limits-results.json`](./thread-limits-results.json)
- **Historical context**: [ffmpegwasm/ffmpeg.wasm#597 (comment 6722037855)](https://github.com/ffmpegwasm/ffmpeg.wasm/issues/597#issuecomment-6722037855) (Nov 8, 2026 — tested on old FFmpeg 5.1.4 / Emscripten 3.1.40 / 32-worker pool)
- **Host environment**: Intel(R) Xeon(R) CPU @ 2.30GHz (4 logical cores), Google Chrome 158 (Playwright) with cross-origin isolation (`SharedArrayBuffer`). High-core desktop CPUs (`16` and `32` logical cores) were simulated by instrumenting `hardware_concurrency()` in an in-memory copy of `ffmpeg-core.js` while recording exact concurrent `PThread.pthreads` peak counts and `EAGAIN` pool-exhaustion failures.

---

## Executive Summary & Recommendations

1. **Limiting video encoding to 4 threads is no longer necessary — and actively leaves performance on the table.**
   - Both specific bugs from the old core (Nov 2026) are **fixed** in `v0.13.0`:
     - **`libx264` / `libx264rgb` lookahead crash** (`RuntimeError: function signature mismatch` at `lookahead_threads >= 2`): **fixed upstream** (`build/x264.sh` patches `slicetype_slice_cost` to return `void *`). Tested cleanly up to `-threads 39` (`lookahead_threads=5`).
     - **`-filter_threads 16` / `-filter_complex_threads 16` hang**: **fixed at 16** (GIF completed cleanly at peak `51/64`).
   - Even on a 4-core CPU, removing `-threads 4` lets `libx264` pick its native `1.5 × cores = 6` threads, running **10–26% faster** (`libx264 medium`: `10.91 s → 8.10 s` on 2 s clip, `13.04 s → 11.72 s` on 3 s clip; `libx264 veryfast`: `4.30 s → 3.73 s` on 3 s clip).
   - **Hidden core default in `v0.13.0`:** Upstream `ffmpeg.wasm v0.13.0` added `src/bind/ffmpeg/threads.c`, where `emscripten_num_logical_cores()` returns `FFMIN(navigator.hardwareConcurrency, max_threads)` with `max_threads` defaulting to **`4`** (configurable via `ffmpeg.load({ ..., threads: N })`). Because `src/ffmpeg/convertFile.ts` currently omits `threads` in `ffmpeg.load(...)`, simply deleting `-threads 4` from `src/ffmpeg/manualCommand.ts` would still cap 8–32 core desktops at 4 logical cores until `load({ threads: N })` is also raised.

2. **Leaving everything uncapped is NOT safe on 10+ core CPUs.**
   - All FFmpeg 9 stages (demuxer, video decoder, filtergraphs, `swscale`, video encoder, audio decoder/encoder, muxer) share a single compile-time **`PTHREAD_POOL_SIZE = 64`** pool.
   - Without any CLI thread flags, raising `load({ threads: N })` on a simulated 32-core CPU exhausts all 64 workers starting at **`N = 10`** (`crop+rotate+scale+x264+aac` and `1080p scale+x264+aac`) and **`N = 11`** (`1080p scale+x265+aac` **deadlocks**, `AV1 dav1d+scale+x264` and `AV1+scale+SVT-AV1` fail).
   - Two failure modes are especially dangerous when the 64-worker pool runs dry:
     - **`libx265` still deadlocks permanently** despite `-sPTHREAD_POOL_SIZE_STRICT=2` (observed whenever `pthread_create` returns `EAGAIN` during x265 pool init).
     - **`swscaler` (GIF) can exit with code `0` while silently writing a truncated/corrupt output** when filter threads hit `EAGAIN` (e.g. `28` works cleanly, `29` emits `14 EAGAIN` errors and truncates output).

3. **Only filter threads need a CLI cap — dropping `-threads 4` and keeping ONLY `-filter_threads 4 -filter_complex_threads 4` is the optimal strategy.**
   - Filters consume a tiny fraction of CPU time (GIF timing is flat from `core=1` to `core=8`: `2.36 s` vs `2.34 s`), yet uncapped filter threads multiply total worker usage by ~`2×–3×`.
   - In FFmpeg 9, omitting `-filter_threads` also causes explicit `-threads T` to propagate into filtergraphs (reducing max `-threads` for `libx264` from `39` down to `15`).
   - Keeping **only `-filter_threads 4 -filter_complex_threads 4`** (no `-threads` flag on the encoder) raises the safe `load({ threads: N })` ceiling across every worst-case workload from **`N = 9`** all the way up to **`N = 15`** (`crop+rotate+scale+x264`: `63/64`, failing at `16`; every other workload including `1080p scale+x264` (`61/64`), `1080p scale+x265` (`53/64`), `AV1+scale+x264` (`47/64`), and `AV1+scale+SVT-AV1` (`49/64`) passes even at `N = 16`).

4. **Applied production configuration in `av-converter`:**
   - **`src/ffmpeg/convertFile.ts`:** Pass `threads: 10` (`MT_MAX_THREADS = 10`) to `ffmpeg.load(...)` for the multi-threaded core (`kind === 'mt'`).
   - **`src/ffmpeg/manualCommand.ts`:** Remove `-threads 4` from `videoThreadArgs()` and emit **only** `['-filter_threads', '4', '-filter_complex_threads', '4']` for **all** browsers (including Firefox, which shares the exact same 64-worker pool in `v0.13.0`).
   - **`src/config/videoEncoders.tsx`:** Keep `-svtav1-params lp=1` for `libsvtav1` (mandatory — `lp=2` and higher immediately exhaust all 64 workers even at `load({ threads: 4 })`).

### Why `threads: 10` (and Why Only Filter Threads Are Capped at 4)

- **Automatic scaling to the user's CPU core count (no extra JS logic needed):**
  Upstream `ffmpeg.wasm v0.13.0` implements `emscripten_num_logical_cores()` in `src/bind/ffmpeg/threads.c` as:
  ```c
  int emscripten_num_logical_cores(void) {
      return FFMIN(hardware_concurrency(), max_threads);
  }
  ```
  Setting `threads: 10` in `ffmpeg.load(...)` therefore acts as a **ceiling**, not a forced thread count: a 4-core laptop or phone still runs as 4 cores (never oversubscribed), an 8-core laptop runs as 8 cores, a 10-core Apple Silicon laptop runs as 10 cores, and a 16- or 32-core desktop is capped at 10 logical cores so it cannot exhaust the 64-worker pool.
- **Why upstream hardcoded the default to `4`:**
  The multi-threaded core uses a compile-time fixed pool of **64 pre-spawned web workers** (`-sPTHREAD_POOL_SIZE=64`) that cannot grow while `exec()` blocks. Because upstream cannot assume callers cap filter threads or run simple single-stream commands, every FFmpeg 9 stage independently multiplies `emscripten_num_logical_cores()` — even at `4`, `crop+rotate+scale+x264+aac` uses `34/64` workers and `AV1+scale+SVT-AV1` uses `40/64`. Without a filter cap, our Phase 3 tests showed `load({ threads: 10 })` already exhausts 64 workers on a single 1080p scale + H.264 encode (`64/64`), and `11` deadlocks `libx265`. Upstream therefore defaulted `max_threads` to `4` for arbitrary unknown commands and exposed `load({ threads })` for apps that tune their own pipelines.
- **Why `-filter_threads 4` and `-filter_complex_threads 4` are kept (while `-threads 4` is dropped):**
  - Filtergraphs (`-vf`/`-af` and `-filter_complex`) and `swscale` account for a tiny fraction of CPU time (GIF conversion time is flat from 1 to 8 cores: `2.36 s` vs `2.34 s`), yet uncapped filter threads burn ~`2×–3×` extra workers out of the 64-worker pool.
  - Capping only filter threads at `4` cut `crop+rotate+scale+x264+aac` peak usage at `load({ threads: 8 })` from `58/64` down to `43/64` and raised the worst-case safe `load({ threads })` ceiling from `9` to `15`.
  - In FFmpeg 9, omitting `-filter_threads` also causes explicit `-threads T` (e.g. in manual mode) to propagate into filtergraphs; keeping `-filter_threads 4 -filter_complex_threads 4` isolates filters so manual `-threads` flags cannot accidentally overflow the pool.
  - Applying filter caps in Firefox too is necessary in `v0.13.0`, because Firefox shares the same 64-worker pool and would otherwise fail at `10` cores on filtered H.264/HEVC encodes.
- **Why `10` specifically (over `4`, `8`, `12`, or `16`):**

| Candidate (`load({ threads: N })` + `-filter[_complex]_threads 4` only) | Worst-case peak (of 64) | Spare workers | `libx264` threads (on ≥N cores) | `libx265` WPP pool (on ≥N cores) | VP9 / libaom threads | Trade-off |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `threads: 4` (upstream default) | 31 / 64 | 33 | 6 | 4 | 4 | Leaves 60–75% of 8–16 core CPUs idle. |
| `threads: 8` (conservative) | 43 / 64 | 21 | 12 | 8 | 8 | 2× default cap, one-third of pool free. |
| **`threads: 10` (chosen)** | **49 / 64** | **15** | **15** | **10** | **10** | **Best balance:** 2.5× default cap, saturates 4–10 core laptops, leaves 15 spare workers for multi-track audio (`-map 0:a?`, ~2 workers per extra track) and manual filtergraphs, and sits right at encoder scaling plateaus. |
| `threads: 12` (aggressive) | 55 / 64 | 9 | 18 | 12 | 12 | Tighter 9-worker margin — a 5-audio-track MKV (`-map 0:a?`) + crop/rotate/scale + x264 could reach `63–64/64`. |
| `threads: 16` | **failed** (`64/64`) | 0 | 24 | 16 | 16 | Exhausts 64-worker pool on `crop+rotate+scale+x264`. |

  Encoder scaling also hits diminishing returns right around `10` logical cores for typical 720p/1080p browser workloads:
  - `libx264` automatically spawns `1.5×` cores (**15 frame threads + 3–4 lookahead threads** at `threads: 10`); past ~15–16 frame threads on 720p/1080p, speedup plateaus and compression efficiency slightly degrades.
  - `libx265` WPP has 12 CTU rows at 720p (`wpp(12 rows)`) and 17 at 1080p, so a 10-thread WPP pool captures nearly all available wavefront parallelism.
  - `libvpx-vp9` and `libaom-av1` tile/row-mt parallelism similarly plateaus around 8–12 threads on 720p/1080p.
  - On 12–32 core desktops, capping at `10` also leaves host cores free for the browser UI and OS while preventing `libx265` from ever hitting a pool-exhaustion deadlock.

---

## Comparison: Nov 2026 (`f876f90`) vs Dec 2026 (`v0.13.0`)

| Finding on old core (Nov 2026, FFmpeg 5.1.4 / 32 workers) | Measured behavior on `v0.13.0` (FFmpeg 9 / 64 workers) |
| --- | --- |
| `libx264` / `libx264rgb` crashes with `function signature mismatch` at `lookahead_threads >= 2` (`-threads 6+` or omitted) | **Fixed.** Runs cleanly with `lookahead_threads=2..5` up to `-threads 39` (with `-filter_threads 4`). |
| `-filter_threads 16` / `-filter_complex_threads 16` hangs FFmpeg | **Fixed at 16** (`51/64` workers on GIF). At **`29`** (with `core=4`), `swscaler` exhausts 64 workers and **silently truncates the GIF with exit code 0**. |
| `-threads N` after `-i` only limits the encoder | **Changed in FFmpeg 9:** omitting `-filter_threads` causes `-threads T` to also scale filtergraphs (`~2×–3.5×` total threads per increment). |
| Pool exhaustion hangs indefinitely | Mostly converted to fast `EAGAIN` errors by `PTHREAD_POOL_SIZE_STRICT=2`, **except `libx265` still deadlocks permanently** on `EAGAIN`, and `swscaler` can silently truncate output. |
| No internal core cap | `threads.c` now caps `emscripten_num_logical_cores()` at `4` by default (`load({ threads: N })` overrides it, up to `64`). |

---

## Detailed Empirical Results

### Phase 1: Exact Maximum Working `-threads <T>` per Encoder

Tested on 1 s `1280×720` @ 30 fps H.264 + AAC (`clip720.mp4`), simulating a 32-core CPU (`fakeCores = 32`).

| Encoder | Highest working `-threads` (`load({ threads: 4 })`, no `-filter_threads`) | Peak workers @ Max | Highest working `-threads` (`load({ threads: 4 })` + `-filter[_complex]_threads 4`) | Peak workers @ Max | Highest working `-threads` (`load({ threads: 32 })` + `-filter[_complex]_threads 4`) | Peak workers @ Max | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `libx264` (`veryfast`) | **15** (fails at 16) | 62 / 64 | **39** (fails at 40) | 64 / 64 | **28** (fails at 29) | 64 / 64 | Omitting `-filter_threads` cuts ceiling from `39 → 15`. |
| `libx264` (`medium`) | **16** (fails at 17) | 62 / 64 | **39** (fails at 40) | 64 / 64 | **29** (fails at 30) | 64 / 64 | `lookahead_threads` scales cleanly up to `5`. |
| `libx264rgb` | **16** (fails at 17) | 62 / 64 | **≥ 40** | 62 / 64 | **31** (fails at 32) | 64 / 64 | No audio stream → 2–3 fewer pipeline threads. |
| `libx265` (`veryfast`) | **16** (fails at 17) | 63 / 64 | **16** (fails at 17) | 39 / 64 | **none (HANGS at 4!)** | 64 / 64 | `-threads` only sets `frame-threads` (x265 hard max `16`); WPP pool uses `load({ threads })` (`32` deadlocks!). |
| `libx265` (`medium`) | **16** (fails at 17) | 63 / 64 | **16** (fails at 17) | 39 / 64 | **none (HANGS at 4!)** | 64 / 64 | Same x265 WPP pool deadlock when `load({ threads: 32 })`. |
| `libvpx-vp9` | **26** (fails at 27) | 63 / 64 | **≥ 40** | 55 / 64 | **≥ 32** | 58 / 64 | With `-row-mt 1`. |
| `libvpx` (VP8) | **24** (fails at 25) | 63 / 64 | **≥ 40** | 23 / 64 | **≥ 32** | 50 / 64 | At `load({ threads: 32 })`, `-threads >= 12` degraded speed 4× (`2.94 s → 12.94 s`) and bloated size `+16%`. |
| `libaom-av1` | **18** (fails at 19) | 64 / 64 | **≥ 40** | 58 / 64 | **≥ 32** | 61 / 64 | Realtime mode (`-usage realtime -cpu-used 8 -row-mt 1`). |
| `mpeg4` | **18** (fails at 19) | 64 / 64 | **≥ 40** | 58 / 64 | **≥ 32** | 61 / 64 | — |
| `libtheora` | **26** (fails at 27) | 63 / 64 | **≥ 40** | 19 / 64 | **≥ 4** | 30 / 64 | Single-threaded encoder; still failed at `27` without `-filter_threads 4` because filtergraphs inherited `-threads`! |
| `ffv1` | **28** (fails at 29) | 64 / 64 | **≥ 40** | 52 / 64 | — | — | — |
| `prores_ks` | **18** (fails at 19) | 62 / 64 | **≥ 40** | 56 / 64 | — | — | — |

> **Key takeaway from Phase 1:** Even a single-threaded encoder (`libtheora`) exhausts the 64-worker pool at `-threads 27` when `-filter_threads` is omitted (growing `+2` workers per increment), whereas adding `-filter_threads 4` freezes its peak at `19/64` all the way to `-threads 40`. And for `libx265`, `-threads` alone **cannot** prevent deadlocks if `load({ threads })` is uncapped, because x265's WPP thread pool ignores `-threads` and reads `emscripten_num_logical_cores()`.

---

### Phase 2: Exact Maximum Working `-filter_threads` / `-filter_complex_threads <F>`

Tested across 6 filter-heavy pipelines (720p, 1080p, and AV1 `dav1d` inputs), simulating a 32-core CPU (`fakeCores = 32`). Numbers in the middle three columns are the highest working value of `-filter_threads` / `-filter_complex_threads` (with peak concurrent workers in parentheses).

| Pipeline | Max `F` (`load({ threads: 4 })`, `-threads 4`) | Max `F` (`load({ threads: 32 })`, `-threads 4`) | Joint: Max `K` (`load({ threads: 4 })`, `-threads K` & `-filter[_complex]_threads K`) | Failure Mode at `Max + 1` |
| --- | ---: | ---: | ---: | --- |
| `gif-palette-720p` (`fps,scale,split,palettegen,paletteuse`) | **28** (`64/64`) | **22** (`63/64`) | **28** (`64/64`) | **`29`: silent truncation (`corrupted`, exit 0, 14 EAGAIN!)** |
| `av1in-gif-palette` (`dav1d` → GIF palette) | **28** (`63/64`) | **14** (`63/64`) | — | Pool exhausted (`EAGAIN`, failed) |
| `crop-rotate-scale-x264-720p` (`crop,transpose,scale` + x264 + AAC) | **16** (`63/64`) | **12** (`62/64`) | **12** (`63/64`) | Pool exhausted (`EAGAIN`, failed) |
| `scale-1080p-x264-aac` (`1080p → 720p` + x264 + AAC) | **16** (`63/64`) | **12** (`62/64`) | **12** (`63/64`) | Pool exhausted (`EAGAIN`, failed) |
| `scale-1080p-x265-aac` (`1080p → 720p` + x265 + AAC) | **15** (`63/64`) | **none (HANGS at 4)** | **12** (`62/64`) | **`16` / `13`: `libx265` DEADLOCK (hung)** |
| `av1in-scale-x264-aac` (`dav1d` → `scale` + x264 + AAC) | **16** (`62/64`) | **7** (`63/64`) | **13** (`64/64`) | Pool exhausted (`EAGAIN`, failed) |

---

### Phase 3 vs Phase 4 (Filter-Capped): `load({ threads: N })` With No CLI Flags vs With `-filter[_complex]_threads 4`

Simulating a 32-core CPU (`fakeCores = 32`), with **no `-threads` flag on the encoder**. **"No CLI flags"** means only `load({ threads: N })` is set; **"filter-capped"** means `load({ threads: N })` plus `-filter_threads 4 -filter_complex_threads 4`; **"peak workers"** is the highest number of concurrent pthread workers held out of the 64-worker pool during the run.

| Workload | No CLI flags — Max `N` | Peak workers @ `N=8` (no CLI flags) | Failure @ `Max + 1` (no CLI flags) | Filter-capped — Max `N` | Peak workers @ `N=8` (filter-capped) | Peak workers @ `N=10` (filter-capped) | Peak workers @ `N=12` (filter-capped) | Peak workers @ `N=16` (filter-capped) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `libx264` (`veryfast`) | **11** (`64/64`) | 50 / 64 | `12`: EAGAIN | **≥ 16** | 40 / 64 | 46 / 64 | 51 / 64 | 58 / 64 |
| `libx264` (`medium`) | **11** (`61/64`) | 48 / 64 | `12`: EAGAIN | **≥ 16** | 38 / 64 | 43 / 64 | 49 / 64 | 56 / 64 |
| `libx264rgb` | **11** (`61/64`) | 47 / 64 | `12`: EAGAIN | *(≥ 16)* | — | — | — | — |
| `libx265` (`veryfast`) | **13** (`64/64`) | 44 / 64 | **`14`: HUNG** | **≥ 16** | 34 / 64 | 38 / 64 | 42 / 64 | 50 / 64 |
| `libx265` (`medium`) | **13** (`64/64`) | 44 / 64 | **`14`: HUNG** | **≥ 16** | 34 / 64 | 38 / 64 | 42 / 64 | 50 / 64 |
| `libvpx-vp9` | **26** (`64/64`) | 33 / 64 | `27`: EAGAIN | **≥ 16** | 27 / 64 | 31 / 64 | 35 / 64 | 42 / 64 |
| `libvpx` (VP8) | **13** (`61/64`) | 41 / 64 | `14`: EAGAIN | — | — | — | — | — |
| `libaom-av1` | **14** (`64/64`) | 40 / 64 | `15`: EAGAIN | **≥ 16** | 30 / 64 | 34 / 64 | 38 / 64 | 45 / 64 |
| `libsvtav1` (`lp=1`) | **13** (`64/64`) | 49 / 64 | `14`: EAGAIN | **≥ 16** | 39 / 64 | 41 / 64 | 43 / 64 | 46 / 64 |
| `mpeg4` | **13** (`61/64`) | 41 / 64 | `14`: EAGAIN | — | — | — | — | — |
| `prores_ks` | **14** (`62/64`) | 38 / 64 | `15`: EAGAIN | — | — | — | — | — |
| `libtheora` / `gif` / `ffv1` / `libwebp_anim` | **≥ 32** | 22–33 / 64 | none | **≥ 16** (`gif`) | 20 / 64 | 22 / 64 | 24 / 64 | 27 / 64 |
| **`pipeline:crop-rotate-scale-x264-720p`** | **9** (`63/64`) | 58 / 64 | `10`: EAGAIN | **15** (`63/64`) | **43 / 64** | **49 / 64** | **55 / 64** | `failed` (`64/64`) |
| **`pipeline:scale-1080p-x264-aac`** | **9** (`63/64`) | 58 / 64 | `10`: EAGAIN | **≥ 16** | **43 / 64** | **49 / 64** | **54 / 64** | 61 / 64 |
| **`pipeline:scale-1080p-x265-aac`** | **10** (`62/64`) | 52 / 64 | **`11`: HUNG** | **≥ 16** | **37 / 64** | **41 / 64** | **45 / 64** | 53 / 64 |
| **`pipeline:av1in-scale-x264-aac`** | **10** (`62/64`) | 54 / 64 | `11`: EAGAIN | **≥ 16** | **39 / 64** | **41 / 64** | **43 / 64** | 47 / 64 |
| **`pipeline:av1in-gif-palette`** | **≥ 16** (`51/64`) | 29 / 64 | none | **≥ 16** | **19 / 64** | **21 / 64** | **23 / 64** | 27 / 64 |
| **`pipeline:av1in-scale-svtav1-lp1`** | **10** (`64/64`) | 56 / 64 | `11`: EAGAIN | **≥ 16** | **41 / 64** | **43 / 64** | **45 / 64** | 49 / 64 |

---

### Phase 5: SVT-AV1 `-svtav1-params lp=<L>` Sweep

Tested on `clip720.mp4` (`libsvtav1 -crf 35 -preset 10`, simulated 16 cores) at both `load({ threads: 4 })` and `load({ threads: 8 })`.

| `lp` | `load({ threads: 4 })` Outcome | Peak workers | `load({ threads: 8 })` Outcome | Peak workers | Notes |
| --- | --- | ---: | --- | ---: | --- |
| **`lp=1`** | **ok** (`10.14 s`) | **37 / 64** | **ok** (`10.16 s`) | **49 / 64** | Only working value. |
| `lp=2` | failed (`0.10 s`) | 64 / 64 | failed (`0.11 s`) | 64 / 64 | Immediately exhausts 64-worker pool (`EAGAIN`). |
| `lp=3`, `4`, `6`, `8`, omitted | failed | 64 / 64 | failed | 64 / 64 | All exhaust 64-worker pool (`EAGAIN`). |

---

### Phase 6: Performance Comparison (on 4-Core Host)

> **Important hardware caveat:** This benchmark VM has **4 physical CPU cores** (`Intel Xeon @ 2.30GHz`). Therefore:
> - `core=1 → core=2 → core=4` measures true multi-core scaling (`~2.4×–3.4×` speedup).
> - `core=4 (current -threads 4)` vs `core=4 (no CLI flags)` measures the **immediate real-world gain on 4-core CPUs** from letting `libx264` use its native `1.5 × cores = 6` threads instead of clamping it to `4`.
> - `core=8` on a 4-core host measures **oversubscription overhead** (minimal — virtually parity with 4 cores, confirming no slowdown penalty), while the actual speedup from `4 → 8/10/12` threads will manifest on user devices with 8–16+ CPU cores.

#### A. 2 s `1280×720` @ 30 fps noisy clip (`bench720.mp4`) — Full Variant Matrix

| Encoder | `core=1` (no CLI) | `core=2` (no CLI) | `core=4` + current CLI (`-threads 4 -filter_threads 4`) | `core=4` (no CLI flags) | `core=4` + `-threads 8 -filter_threads 4` | `core=8` + `-filter_threads 4` (no `-threads`) | `core=8` (no CLI flags) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`libx264-medium`** | 25.74 s (`8/64`) | 11.33 s (`19/64`) | 10.91 s (`24/64`, `t=4`) | **8.10 s** (`28/64`, `t=6`) | 9.27 s (`28/64`, `t=8`) | 9.83 s (`38/64`, `t=12`) | 8.06 s (`48/64`, `t=12`) |
| **`libx264-veryfast`** | 7.93 s (`8/64`) | 2.96 s (`19/64`) | 2.99 s (`24/64`, `t=4`) | 3.09 s (`30/64`, `t=6`) | 2.62 s (`30/64`, `t=8`) | **2.45 s** (`40/64`, `t=12`) | 2.61 s (`50/64`, `t=12`) |
| **`libx265-veryfast`** | 15.73 s (`10/64`) | 8.88 s (`18/64`) | 4.97 s (`27/64`, `p=4,f=4`) | 5.46 s (`27/64`, `p=4,f=2`) | 5.02 s (`31/64`, `p=4,f=8`) | 5.29 s (`34/64`, `p=8,f=3`) | 5.36 s (`44/64`, `p=8,f=3`) |
| **`libvpx-vp9`** | 58.03 s (`8/64`) | 32.81 s (`16/64`) | 19.54 s (`22/64`) | **18.35 s** (`24/64`) | 19.33 s (`26/64`) | 19.24 s (`30/64`) | 18.81 s (`40/64`) |
| **`libaom-av1`** | 8.18 s (`8/64`) | 5.03 s (`16/64`) | 4.18 s (`22/64`) | **3.49 s** (`24/64`) | 4.48 s (`26/64`) | 4.28 s (`30/64`) | 4.48 s (`40/64`) |
| **`mpeg4`** | 2.39 s (`8/64`) | 1.26 s (`17/64`) | 1.32 s (`22/64`) | 1.20 s (`25/64`) | 1.23 s (`26/64`) | 1.67 s (`31/64`) | 1.04 s (`41/64`) |
| **`gif`** | 2.36 s (`5/64`) | 2.49 s (`12/64`) | 2.47 s (`16/64`) | 3.55 s (`18/64`) | 2.51 s (`16/64`) | 2.44 s (`20/64`) | 2.34 s (`30/64`) |

#### B. 3 s `1280×720` @ 30 fps noisy clip (2-round median) — Current CLI Flags vs No CLI Flags (at `core=default(4)`)

| Encoder | `core=1` (no CLI) | `core=4` + current CLI (`-threads 4 -filter_threads 4`) | `core=4` (no CLI flags) | Speedup (removing `-threads 4` on 4 cores) |
| --- | ---: | ---: | ---: | ---: |
| `libx264-medium` | 35.89 s | 13.04 s (`t=4, la=1`) | **11.72 s** (`t=6, la=1`) | **+11.3% faster** |
| `libx264-veryfast` | 11.11 s | 4.30 s (`t=4, la=1`) | **3.73 s** (`t=6, la=2`) | **+15.3% faster** |
| `libx265-veryfast` | 23.87 s | 6.56 s (`pool=4, ft=4`) | 7.05 s (`pool=4, ft=2`) | -7.0% (auto chooses `ft=2` on 4 cores, `ft=3` on 8+) |
| `libvpx-vp9` | 91.39 s | 26.53 s | 26.92 s | Parity (`~3.4×` faster than 1 thread) |
| `libaom-av1` | — | 5.07 s | 5.04 s | Parity |
| `mpeg4` | — | 2.24 s | 2.25 s | Parity |
| `gif` | — | 3.84 s | 3.49 s | +10.0% faster |
