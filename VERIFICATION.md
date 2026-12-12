# Verification — DLSS output selection and comparison

Tested on Windows with a GeForce RTX 4060 Laptop GPU. Earlier headless checks used NVIDIA driver 621.14 and Chrome 157.0.8103.80.

## DLSS model hints, Adaptive detail and cuts

Tested on an RTX 4060 Laptop GPU with [NVIDIA DLSS SDK 310.9.16](https://github.com/NVIDIA/DLSS/releases/tag/v310.9.16). The installed SDK already included presets M and L. Prefer DLSS 4.5 sends a hint when creating the feature. Chrome received the helper's L response for 720p to 4K and M for 1080p to 4K. The response records the request, not the model ultimately selected by the driver. Switching hints recreates the feature and starts a new encoder reference chain. The existing D3D11 helper now alternates between two input buffers and only updates its layout constants on changes. Chrome still copies decoded input to system memory.

On three 11-frame compressed pans at 1080p to 4K, Auto and M produced byte-identical H.264 streams. Temporal history reset at the start and both scene changes after the update. It previously missed one cut. Chrome's GPU tests also cover a red-to-green cut at nearly equal luma and an isolated noisy pixel through FSR sharpening.

For an independent check, the first 12 frames of [SVT Crowd Run from Xiph](https://media.xiph.org/video/derf/) were downscaled from 4K to 1080p with Lanczos and compressed with x264 at CRF 24. The native proof used the 30 FPS film profile and compared corresponding decoded frames against the original by index. This is a spatial comparison, not a real-time 50 FPS test. Mean SSIM was 0.813794 with Detail off, 0.811349 with Standard, and 0.812359 with Adaptive. The Adaptive result includes both filtering and lower encoder quantization (QP 13 vs 16). The prototype with stronger sharpening scored 0.810902. Experimental temporal mode scored 0.804289 after motion refinement versus 0.803941 previously. Both sharpening and temporal processing remain opt-in.

With the 1080p23.976 local test pattern, the 11-second seek-and-loop check measured 57.45 processed FPS with the M hint and Adaptive, 202 ms to resume generation, zero reversals and zero fallbacks. Default settings gave 57.54 FPS and 160 ms. Each is a single run. Five-second steady tests with frame generation measured 59.33 FPS for DLSS and 59.86 FPS for FSR 1. These observations cannot establish a speed advantage for any preset.

To repeat the combined playback check after building and registering the current helper, use a fresh test profile and the same fixture as the loop test below.

```powershell
$env:DLSS_TEST_BACKEND = "dlss"
$env:DLSS_TEST_MODEL = "4.5"
$env:DLSS_TEST_DETAIL = "3"
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?site' generation-loop
```

## Version 0.18.0 — FSR 1 in Chrome

On the RTX 4060 Laptop GPU, a five-second muted 1080p23.976 fixture produced 120 FSR frames at 1440p (23.99 FPS). At 4K with frame generation it presented 119 base frames and 178 generated frames (59.28 FPS), with one stale drop and 76.1 ms median picture lag. Both FSR runs used zero native helper starts. These samples cover one NVIDIA GPU.

`node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?site' fsr-ui` checks the two-pass shader against a known grayscale edge, playback through the popup, resizing, comparison, paused stills, and passthrough on a simulated unavailable GPU. Set `DLSS_TEST_GENERATION_UI=1` to also test live switching from FSR to the registered DLSS helper and back.

## Camera pans and frame pacing

On the RTX 4060 Laptop GPU, the WebGPU pixel test translated the same textured image horizontally by −11, −6, 4, 7, and 12 pixels. Average absolute midpoint error fell from 24.85 to 0.15 on a 0–255 grayscale scale. That fixture renders at 256×144, so it does not exercise the flow image at output resolution; see the 4K pan regression below. The hard cut and appearing/disappearing title checks passed. The initial timing replay allowed picture steps between 13 and 22 ms. That range hid uneven motion at a reported 60 FPS.

In five-second headless Chrome samples using the local 1080p23.976 fixture and the comparison divider, standalone generation presented 60.17 FPS with 56.7 ms median picture lag. Combined 4K DLSS and generation presented 59.13 FPS with 136 ms median lag. Both steady samples recorded zero presentation-order drops and zero fallbacks. A separate combined sample crossing the fixture loop averaged 43.31 FPS with one fallback and recovery.

For native temporal DLSS plus NVENC, three 60-frame runs per build on the compressed camera-pan fixture at 1080p → 4K measured 12.60, 13.46, and 12.26 ms/frame before the motion-search change and 12.21, 12.35, and 12.13 after it. The final H.264 outputs had identical SHA-256 hashes. These timings exclude initialization and file I/O.

## Flow resolution and the 4K pan regression

The WebGPU frame generator originally estimated motion on a fixed 256×144 luma image with a 32×18 field and an integer search. At 3840×2160, one flow unit was **15 output pixels** and one motion sample was **120 pixels** apart.

`node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html' generation-proof-4k` renders 3840×2160 endpoints from a texture with three incommensurate periods plus a large diagonal edge, shifts them by integer and fractional pixel distances, and compares the midpoint against a bilinear reference. `scale` is the texture period divided by 6.25. `matched` uses a 135-pixel shift, a 9-texel displacement on the old grid. Errors are mean absolute difference on a 0–255 scale.

| Flow image / field | Realistic (period ≈ 100 px) | Matched 135 px | Stress (period ≈ 25 px) |
|---|---|---:|---:|
| 256×144 / 32×18 | 2 of 7 outside 2 (6.32, 15.07) | 0.11 | 0 of 7 inside |
| 512×288 / 64×36 | 0.15–0.42 | 0.25 | 3 of 7 inside; 4 at 18–40 |

The 512 grid keeps the old ±225-pixel pan reach by searching ±30 luma texels, uses a 5×5 one-texel match window, box-filters the source into the flow image, and refines each vector with a parabolic sub-pixel fit. A 3×3 medoid pass measures disagreement in luma texels and replaces a vector only when the neighbourhood is coherent and the medoid matches both endpoints better, so a small moving subject keeps its own vector. The disocclusion vote counts a thin translating stroke only when both warp directions fail, so a stroke that loses luma on one side and gains it on the other keeps one endpoint. The 35% temporal blend from 0.18.3 was removed after review because it could carry a cut into the next shot and had no regression test. Before full-resolution pan refinement, the 4K line-art benchmark reported up to 3.25 px of line-centroid error and 0.89 relative line-mass error for 2–6 px strokes. A 1024×576 guide trial reduced those to 1.54 px and 0.27 but raised the 135 px matched-pan error to 6.9. The original 256×144 fixture measured 0.43 after the disocclusion and medoid changes. With the registered helper, that revision’s combined 4K DLSS and generation sample held **59.9 FPS** with 180 generated frames, 112 ms median lag, and no drops or fallbacks.

### Full-resolution motion and frame pacing

For inputs at least 640 pixels wide, the GPU checks translations within ±40 pixels and an 11×11 region around the coarse motion estimate. It reduces the costs in parallel by row, refines promising matches at quarter-pixel spacing, and rejects ambiguous shifts. Independently moving regions still use local motion.

Run `generation-proof-720p` and `generation-proof-4k` with the Chrome harness. Each resolution covers 21 pan cases including fast diagonal motion, 45 stroke checks, erased strokes, and a title appearing and disappearing. The midpoint error limit is 2 on a 0–255 scale. Each stroke case must retain all lines, have mean centroid error below one pixel and relative line-mass error below 0.35.

`node tools/pacing-test.mjs` replays 23.976 FPS input at 60 Hz. Previously, picture time advanced by alternating steps of 13.90 and 20.85 ms. The scheduler now samples a continuous timeline and can advance to the next pair during a refresh when both frames are ready. If the next picture is missing it can still show the available endpoint. In the 175-refresh replay, steps ranged from 16.35 to 17.07 ms with no repeats or reversals. The test checks interpolation weights, a stalled clock, and a seek into 60 FPS material.

For an 11-second playback test, use a looping 1080p23.976 fixture in `.test/local-24fps.mp4` lasting at least 12 seconds. The DLSS case requires the registered helper. Run each backend separately.

```powershell
$env:DLSS_TEST_BACKEND = "dlss"  # source, fsr, or dlss
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?site' generation-loop
```

The observer counts distinct processed timestamps across a seek and a loop. Time showing the original video during recovery counts against processed FPS. It checks for at least 50 FPS, no backward steps outside the loop, median step error at most 1 ms, and generation resuming within 500 ms of the loop. This measures submitted pictures in headless Chrome. It cannot confirm physical display timing.

On the RTX 4060 Laptop GPU, the 1080p23.976 test pattern gave the following results. Each row is one 11-second sample. The baseline was commit `1fa312e`. GPU and transport load varied between runs.

| Frame generation mode | Processed FPS | Loop to first generated frame | Gaps over 25 ms | Fallbacks |
|---|---:|---:|---:|---:|
| 1080p standalone | 57.79 | 139 ms | 2 | 0 |
| 4K FSR | 57.78 | 146 ms | 1 | 0 |
| 4K DLSS baseline | 40.63 | 1,944 ms | 13 | 2 |
| 4K DLSS run 1 | 53.99 | 167 ms | 4 | 1 |
| 4K DLSS run 2 | 56.97 | 209 ms | 12 | 0 |
| 4K DLSS run 3 | 53.35 | 215 ms | 11 | 1 |

All updated runs kept forward order. Both DLSS fallbacks recovered. Median DLSS picture lag across the three runs ranged from 122 to 127 ms. The 95th percentile of absolute error from a 16.67 ms media-time step was 0.40 ms in each DLSS run, down from 6.24 ms in the baseline. This metric describes motion between submitted images and excludes the loop boundary.

In a separate controlled quality test, three still images were each panned at 720p and 4K, then encoded as 11-frame H.264 clips at CRF 18. Each frame moved 13 pixels horizontally and 3 vertically. Chrome decoded the clips and the GPU interpolated frames 1, 3, 5, 7 and 9 from their immediate neighbours. Mean absolute RGB error against the 30 withheld frames in a central 640×288 crop fell from 4.67 to 0.53 on a 0–255 scale. This tests coherent camera motion. It does not measure upscaling fidelity or predict performance on independently moving subjects.

`restore()` drains queued pictures without resetting the learned delay. `attach()` tolerates a detached video, and a completed handoff resets the recovery backoff. The standalone Chrome test simulates a transient WebGPU initialization failure and checks that generation resumes after the retry delay. It also checks overlay and debug HUD alignment inside a translated, scaled player.

## Version 0.17.0 — DLSS Video Enhancer across websites

Muted Chrome runs verified a plain HTML5 page, the same player in a cross-origin iframe on another loopback port, and the public YouTube anime clip. Each test detected a 1920×1080 SDR source without relying on a YouTube player on the two fixtures. Standalone WebGPU averaged **60.08**, **60.06**, and **59.87 FPS**, respectively, over five seconds with zero helper starts. Each test then activated the registered native 4K DLSS hardware stream and switched back to source-resolution WebGPU by turning DLSS off. The popup reported the embedded player’s status. Container fullscreen, seeking, pause/resume, and passthrough in native video-only fullscreen passed. The local high-FPS fixture bypassed interpolation. [YouTube clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=60)

A separate 1440p reference-stream replay verified the loopback bridge and Chrome decode, presenting 57 packets over two seconds. A longer run through the short fixture’s loop missed its capture-rate threshold.

```powershell
$env:DLSS_TEST_GENERATION_UI = '1'
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?site' generation-source
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?site-embed' generation-source
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=60' generation-source
```

## Version 0.16.0 — Standalone frame generation

With DLSS off, WebGPU presented **60.11 FPS** on the 1080p23.976 YouTube anime edit and **59.99 FPS** on a local 1080p23.976 clip. Both five-second samples kept 1920×1080 output and measured **58.4 ms** median picture lag against the original media clock. The muted Chrome tests recorded zero helper starts and zero frame submissions. Seeking in fullscreen, the comparison divider, pause and resume, and switching off frame generation passed. The local test also passed through a 60 FPS source without generating frames. [YouTube test clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=60)

A second local run switched from standalone mode to combined 4K DLSS and frame generation, then switched DLSS off while playback continued. The helper session closed, and standalone frame generation resumed at the source resolution without another helper start.

```powershell
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?24' generation-source
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=60' generation-source
```

Set `DLSS_TEST_GENERATION_UI=1` before the local command to also test switching from an active DLSS session. That check requires the installed RTX helper.

## 4K60 on the YouTube anime edit

Each backend ran the same 15-second section (1:15–1:30) fullscreen on the external 3840×2160 monitor. The RTX 4060 Laptop GPU used driver 621.24. Chrome played muted in a separate profile. The source was 1920×1080 at 23.976 FPS. NVIDIA DLSS Super Resolution produced the 4K base frames live with Strong Detail enabled and the original/DLSS divider off. [YouTube test section](https://www.youtube.com/watch?v=sPyd8I220GI&t=75)

| Interpolator | Displayed FPS | Draw gap p95 | Gaps over 25 ms | Picture lag median / p95 |
|---|---:|---:|---:|---:|
| WebGPU optical flow | 59.95 | 21.0 ms | 2 | 146.6 / 159.9 ms |
| FFmpeg NVIDIA optical flow (`fruc_vulkan`) | 58.29 | 27.8 ms | 70 | 229.8 / 275.3 ms |

Both timed runs had zero source drops, DLSS fallbacks, timestamp reversals, and draw gaps over 50.5 ms. The FFmpeg path discarded 32 queued frames during the sample. Its round trip included Vulkan decode, optical flow, H.264 encode, local transfer and browser decode. Picture lag is relative to the original media clock. Both runs were muted, so audible sync was outside the test.

After the timed FFmpeg run, the harness matched generated frames from both backends at the same fraction between the same DLSS base frames. At 1:30.906, WebGPU held the incoming shot while FFmpeg produced a noisy composite across the cut. At 1:31.365 and 1:32.541, WebGPU visibly bent newly appearing or disappearing lettering, while FFmpeg visibly broke up and ghosted the lettering. These are three selected artifact examples, with no ground-truth intermediate frames. WebGPU remains the playback backend.

The overlay protection follow-up uses the original pixel positions from the nearer DLSS frame where bidirectional optical flow cannot match newly uncovered or covered detail. It kept the lettering straight in a repeat of the 1:31.365 frame, sampled at the same point between the same two source pictures. The synthetic shader check also passed for appearing and disappearing text, translating scenery, and hard cuts. To save the WebGPU-only reference sheets, set `DLSS_BENCH_VISUAL_SECONDS=4` on the WebGPU run below. The sheets go to `.test/fg-ab-tools/anime-webgpu-guard/`.

With the shorter generation playout delay and the full expiry margin, the repeat at 1:15–1:30 displayed **59.90 FPS**. Median / p95 picture lag was **117.4 / 130.4 ms**, versus 146.6 / 159.9 ms in the earlier WebGPU run. Draw gap p95 stayed at 21.0 ms. Gaps over 25 ms rose from 2 to 6, with zero over 50.5 ms and zero fallbacks or timestamp reversals in either run. A more aggressive delay reduction had one fallback and averaged 57.42 FPS. These figures cover one timed run per setting on the same clip segment.

To reproduce, set `DLSS_BENCH_FFMPEG` to a Windows FFmpeg build with `fruc_vulkan` and `h264_vulkan`. The sample sheets are written to `.test/fg-ab-tools/anime-visual/`.

```powershell
$env:DLSS_TEST_POSITION = '-1800,80'
$env:DLSS_TEST_MONITOR_PHASE = 'fullscreen'
$env:DLSS_TEST_DETAIL = '2'
$env:DLSS_TEST_COMPARE = '0'
$env:DLSS_BENCH_START_AT = '75'
$env:DLSS_TEST_FRAME_GENERATION = '1'
$clip = 'https://www.youtube.com/watch?v=sPyd8I220GI&t=60'
Remove-Item Env:DLSS_TEST_INTERPOLATOR -ErrorAction SilentlyContinue
node tools/chrome-test.mjs $clip monitor 15
$env:DLSS_TEST_INTERPOLATOR = 'ffmpeg'
$env:DLSS_BENCH_VISUAL_SECONDS = '7'
node tools/chrome-test.mjs $clip monitor 15
```

## 4K60 interpolation backend comparison

I compared all three paths on the RTX 4060 Laptop GPU with driver 621.24. Each 12-second sample began at the 42-second mark of the same local 1080p23.976 motion clip. A separate muted Chrome profile displayed the output fullscreen on the external 3840×2160 monitor. NVIDIA DLSS Super Resolution produced the 4K base frames live with Strong Detail enabled. The comparison divider was off for all three runs. FPS and gaps count distinct presentation timestamps observed in Chrome. Picture lag is relative to the source media clock. [FFmpeg NVIDIA optical flow source](https://github.com/FFmpeg/FFmpeg/blob/master/libavfilter/vf_fruc_vulkan.c) · [RIFE Vulkan implementation](https://github.com/styler00dollar/VapourSynth-RIFE-ncnn-Vulkan)

| Interpolator | Visible output FPS | Draw gap p95 | Gaps over 25 / 50.5 ms | Picture lag median / p95 |
|---|---:|---:|---:|---:|
| WebGPU optical flow | 59.80 | 21.0 ms | 3 / 0 | 117 / 129 ms |
| FFmpeg `fruc_vulkan` | 60.08 | 21.0 ms | 26 / 0 | 167 / 178 ms |
| RIFE 4.22 Lite, ncnn Vulkan | 2.16 | 527.8 ms | 25 / 25 | 12.7 / 17.7 s |

All three runs kept the underlying DLSS stream near its full source cadence, with no source drops or DLSS fallbacks. FFmpeg used build `05c674c913`, the hardware optical-flow engine on the RTX 4060, a 4×4 flow grid and the fast preset. The live candidate decoded the existing 4K DLSS H.264 stream on Vulkan, interpolated it, encoded it with `h264_vulkan`, and decoded the result in Chrome. Its standalone decode/interpolate/encode path reached 174 FPS on the same DLSS-rendered clip when fed as fast as possible. The live prototype adds a codec and transport pass compared with the existing browser path. [FFmpeg filter documentation](https://ffmpeg.org/ffmpeg-filters.html#fruc_005fvulkan)

Full-resolution RIFE Lite reached 2.96 FPS in a separate 4K inference test using one request at a time. The live run filled the bounded input queue and its displayed frames became too old to follow the original audio. The timing table shows how far behind that experiment got. The benchmark player now discards results over 350 ms behind the source clock. TensorRT and lower-resolution RIFE inference were outside this comparison.

**WebGPU remains the playback backend.** It had 23 fewer gaps over 25 ms and approximately 51 ms lower median picture lag than the FFmpeg prototype in the matched sample. This comparison establishes playback timing under this workload. It did not score visual interpolation artifacts or test either native candidate on a public YouTube stream.

To reproduce the matched monitor runs, create the 60-second fixture from `.test/local-24fps.mp4`. Set `DLSS_BENCH_FFMPEG` to a Windows FFmpeg build with `fruc_vulkan` and `h264_vulkan`. For RIFE, put VapourSynth R82 on `PYTHONPATH` and point `DLSS_BENCH_RIFE_PLUGIN` and `DLSS_BENCH_RIFE_MODEL` to the ncnn plugin and its `rife-v4.22_lite_ensembleFalse` model directory. The equivalent portable FFmpeg and VapourSynth assets are available upstream. [FFmpeg build used](https://www.gyan.dev/ffmpeg/builds/) · [VapourSynth R82](https://github.com/vapoursynth/vapoursynth/releases/tag/R82)

```powershell
New-Item -ItemType Directory -Force .test/fg-ab-tools | Out-Null
ffmpeg -stream_loop 2 -i .test/local-24fps.mp4 -c copy .test/fg-ab-tools/fixture.mp4
$env:DLSS_TEST_POSITION = '-1800,80'
$env:DLSS_TEST_MONITOR_PHASE = 'fullscreen'
$env:DLSS_TEST_COMPARE = '0'
$env:DLSS_TEST_DETAIL = '2'
$env:DLSS_BENCH_START_AT = '42'
$env:DLSS_TEST_FRAME_GENERATION = '1'
$fixture = 'http://127.0.0.1:18765/tools/local.html?24bench'
Remove-Item Env:DLSS_TEST_INTERPOLATOR -ErrorAction SilentlyContinue
node tools/chrome-test.mjs $fixture monitor 12
$env:DLSS_TEST_INTERPOLATOR = 'ffmpeg'
node tools/chrome-test.mjs $fixture monitor 12
$env:DLSS_TEST_INTERPOLATOR = 'rife'
node tools/chrome-test.mjs $fixture monitor 12
```

## Version 0.15.0 — 60 FPS frame generation

The optional browser pass estimates forward and backward motion on luminance samples, then warps the two adjoining DLSS pictures at a 60 Hz output cadence. A hard-cut check selects an endpoint. This WebGPU pass uses decoded video, while the helper continues to run NVIDIA DLSS Super Resolution. NVIDIA's game Frame Generation integration expects scene buffers and a swap chain. [NVIDIA Streamline integration guide](https://github.com/NVIDIA-RTX/Streamline/blob/main/docs/ProgrammingGuideDLSS_G.md) · [WebGPU video textures](https://www.w3.org/TR/webgpu/#gpuexternaltexture)

On the 4K monitor, an eight-second local 1080p23.976 clip drew 478 pictures at **59.68 FPS**, including 287 generated draws, with the divider and Strong Detail enabled. There were no fallbacks or timestamp reversals. The median / p95 output picture lag was 151 / 165 ms against the source clock. Audio was muted during verification.

A 24-second YouTube run on the 1080p23.976 anime edit drew **59.68 FPS** at 4K with the divider and Strong Detail enabled and counted 858 generated draws. Output picture lag was 146 / 157 ms median / p95. There were zero fallbacks and timestamp reversals. Playback resumed after a seek, and disabling generation in the popup restored ordinary DLSS in fullscreen. To reproduce, use the monitor commands below with `DLSS_TEST_FRAME_GENERATION=1`, `DLSS_TEST_GENERATION_UI=1` and the anime timestamp set to `t=8`. [YouTube test clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=8)

With the toggle enabled on the 60 FPS YouTube clip, both bypass checks produced zero generated draws. The first ordinary DLSS run lost its helper connection. The repeat averaged 55.67 FPS over 20 seconds and recovered from one timing fallback. The cadence replay also verifies that 29.97 FPS qualifies and 30 FPS bypasses generation. [60 FPS test clip](https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=30)

`node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html' generation-proof` checks rendered pixels from a synthetic translation and a hard cut. On a grayscale scale from 0 to 255, mean absolute error against the known intermediate picture was 0.56 for motion interpolation and 17.32 for a cross-fade. Samples at one-third and two-thirds were distinct. The hard-cut outputs held black and white endpoints.

## Version 0.14.9 — 4K film playback under browser jitter

The v0.14.8 report showed 12.2 recent processed FPS on a 24 FPS source. The helper reported zero drops and no queue delay. Capture took 58 ms at p95, reply IPC took 40 ms, and decoding took 34 ms. The player counted 48 stale frames and three timing fallbacks in 14.5 seconds.

The 4K film scheduler adapts its playout delay from 75 to 135 ms and admits new pictures up to 200 ms late under sustained jitter. It retains the current picture through short delivery gaps and returns to the original when the picture gets too old. Film uploads stay in capture order when concurrent frame copies finish out of order. The decoder allows 70 ms for a delayed film reference and restarts that timer as the chain makes progress. The stats panel reports deadline, dependency and ordering drops. Higher picture lag is the trade-off during sustained jitter because YouTube still supplies the original audio.

In the 240-frame deterministic burst replay, the previous scheduler displayed 186 frames and dropped 54. The new scheduler displayed 231 and dropped nine. Neither replay reversed playback order. Median / p95 picture lag increased from 109 / 130 ms to 146 / 184 ms. Run `node tools/pacing-test.mjs` to repeat it.

The live stress test injected repeatable delays into browser capture, reply delivery and decode on the reported anime clip. Both 24-second samples ran muted and fullscreen on the external 4K monitor with the stats panel, comparison and Strong Detail enabled. [YouTube test clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=8)

| 1080p23.976 → 4K stress run | Processed FPS | Stale frames | Superseded in helper | Timing fallbacks | Median / p95 picture lag |
|---|---:|---:|---:|---:|---:|
| Early buffer trial | 15.07 | 60 | 30 | 5 | 142 / 185 ms |
| v0.14.9 | 22.32 | 22 | 6 | 1 | 139 / 173 ms |

The final run recovered from its fallback and recorded zero processed-frame rewinds. It still recorded 52 draw gaps over 50.5 ms. To reproduce, use the monitor test commands below with `DLSS_TEST_BROWSER_JITTER=1` and change the anime timestamp to `t=8`.

The ordinary 60 FPS regression check reached 59.50 processed FPS from 1080p to 4K over 24 seconds, with comparison and Strong Detail on. Chrome dropped eight source frames, the extension counted four stale frames, and the player recorded zero fallbacks. Median / p95 picture lag was 79 / 91 ms. [60 FPS test clip](https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=30)

## Version 0.14.8 — recovery from 4K frame drops

The v0.14.7 field report showed 7.0 processed FPS on a 23.976 FPS video. Five timing fallbacks left only 130 of 244 timely results visible. The retry delay used to double on every timing fallback. The new player checks again after 250 ms and still requires a steady stream before switching back. The switch waits for a processed frame at or after the timestamp of the held original picture.

Fast 4K playback can hold up to two extra jobs after their HTTP response reaches the decoder. Capture continues to respect the helper's six-request limit. If an established streaming request loses its response, the player drops that frame and requests an H.264 keyframe. Three consecutive failures restart the helper while the original picture plays.

Muted fullscreen tests used a separate Chrome profile on the external 3840×2160 monitor. Both clips were decoded at 1920×1080 and upscaled to fixed 4K with the divider and Strong detail on. FPS counts distinct DLSS pictures drawn. Lag measures picture timestamps against the source media clock. [Anime clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=62) · [60 FPS clip](https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=30)

| Run | Seconds | Source / processed frames | Processed FPS | Fallbacks / recoveries | Median / p95 picture lag |
|---|---:|---:|---:|---:|---:|
| Anime, steady playback | 25 | 600 / 600 | 23.98 | 0 / 0 | 77.9 / 88.6 ms |
| Anime, three forced 280 ms display stalls | 19 | 456 / 401 | 21.09 | 3 / 3 | 78.0 / 86.5 ms |
| 60 FPS clip, steady playback | 24 | 1,441 / 1,430 | 59.56 | 0 / 0 | 91.6 / 98.1 ms |
| 60 FPS clip, three forced HTTP response losses | 22 | 1,321 / 1,231 | 55.91 | 1 / 1 | 87.6 / 94.4 ms |

The final ordinary 60 FPS sample had nine browser source drops and one stale processed frame. The transfer p95 was 22.3 ms, including a 20.6 ms HTTP loopback p95. The anime returned to 23.8 FPS after the forced stalls. The 60 FPS clip returned to 58.4 FPS after the forced response losses. All three transport drops were counted, the hardware stream stayed initialized, and both tests recorded zero processed-frame rewinds. A 32-second development run reached 57.40 FPS and exposed the single failed HTTP request that previously ended the session. The alternate ArrayBuffer upload trial was interrupted by YouTube playback and yielded no valid comparison.

Use the monitor test commands below with `DLSS_TEST_MONITOR_PHASE=fullscreen`. Set `DLSS_TEST_TIMING_STALLS=1` for the anime disruption test or `DLSS_TEST_TRANSFER_FAILURES=1` for the 60 FPS transport test. Run `node tools/pacing-test.mjs` for the scheduler and bounded-queue checks.

## Version 0.14.7 — fixed 4K frame pacing

MPCVR-Plus measures presentation timing against individual refreshes and prepares frames ahead of presentation. MPV can tune its own audio clock to the display cadence. Moonlight Web reports repeat and skip judder when decoded frames are drawn as soon as they arrive. This extension adapts its 4K buffer within 75–95 ms. At faster cadences it uses Chrome’s expected presentation timestamp and bounds it against YouTube’s media clock. Film playback keeps a steady cadence against that media clock. The fallback watchdog checks whether the source has produced a newer picture. [MPCVR-Plus pacing notes](https://github.com/HumbleUser33/MPCVR-Plus/blob/dlss5/README-DLSS5.md) · [mpv timing options](https://github.com/mpv-player/mpv/blob/master/DOCS/man/options.rst) · [Moonlight Web transport notes](https://github.com/linckosz/moonlight-web/blob/main/docs/wiki/05-Streaming-and-Transports.md) · [Video frame callback specification](https://wicg.github.io/video-rvfc/)

In a deterministic replay of 240 film frames with simulated transfer and decode jitter, draws rose from 238 to 240 and draw gaps over 50.5 ms fell from 29 to 4. Media-clock lag rose from 99.8 ms to 105.8 ms at the median and from 121.6 ms to 122.2 ms at p95. Run `node tools/pacing-test.mjs` to replay the new scheduler and check the source-stall watchdog.

On the physical 3840×2160 external monitor, a separate muted Chrome profile tested 1080p SDR input, fixed 4K output, Strong detail, and the comparison divider. Both 24-second samples used the same anime edit, starting at about 71 and 74 seconds respectively. Both used async NVENC on the RTX 4060 Laptop GPU. [YouTube test clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=62)

| Build | Source / processed frames | Processed FPS | Gaps over 50.5 ms | Fallbacks | Median / p95 picture lag |
|---|---:|---:|---:|---:|---:|
| v0.14.6 | 575 / 574 | 23.90 | 20 | 0 | 83.2 / 93.7 ms |
| v0.14.7 | 576 / 574 | 23.91 | 7 | 0 | 88.6 / 118.1 ms |

Earlier 4K pacing trials fell back one or two times over 24 seconds. The final settings preserved uninterrupted DLSS in the recorded film sample. These figures count distinct canvas frames and media-clock lag. The original audio clock and physical display refresh remain independent.

The 60 FPS YouTube test with the same 1080p input and fixed 4K output reached 53.87 FPS with the divider on and 52.64 FPS with it off. Chrome reported 52 and 73 source drops, respectively. Browser transfer p95 was 74.5 and 71.1 ms. Median picture lag was 107.4 and 96.0 ms, with one fallback in each test. With the divider on, the extension counted 36 capture-busy skips and one helper drop. These samples show that sustained 60 FPS remains unresolved in this configuration. [60 FPS test clip](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

## Version 0.14.6 — adaptive output

With Auto selected, the simulated player held 4K when it could keep up, switched to 1440p under sustained drops on a 1080p source, and used 1800p as the lower target for a 1440p source. The checks verified the source-size floor and the forward-only handoff when changing targets.

On the RTX 4060 Laptop GPU, each of the 4K, 1800p and 1440p native runs returned 239 of 240 H.264 frames at 60 FPS input cadence. FFprobe decoded all returned frames at the requested size. The p95 loopback round trips were 22.5 ms, 24.1 ms and 20.5 ms, respectively. No Chrome playback tests ran. These tests cover the native output paths and the adaptive decision logic.

## Version 0.14.5 — automatic recovery after fallback

A v0.14.4 user report showed 46 processed frames before a fallback prevented further DLSS playback. The new timing policy keeps a healthy helper running and waits for a stable series of results before attempting to recover. During recovery the switch waits for a DLSS frame at or after the timestamp of the held original picture. If a matching result fails to arrive within 150 ms, the player resumes the live original and backs off before retrying.

The simulated player checks verified automatic recovery, rejection of a frame older than the held picture, cancellation on seek and timeout backoff. YouTube playback was outside this check.

## Version 0.14.4 — streaming activation

The timing check presented the first queued streaming frame at 110 ms behind the media clock, held it across one missed film frame, and switched to the original on sustained delay. It also verified startup after a seek and rejection of reversed timestamps. The registered helper returned all 90 requested frames from a local 1080p → 4K run paced at 30 FPS. Native initialization and first-frame processing took 3.3 seconds in that run. These checks ran without a browser session.

## Version 0.14.3 — stable playback fallback

Timing checks ran against the production player code with a simulated video and no browser session. They verified that the player rejects older media timestamps even when their request IDs are newer, leaves a fresh picture visible after a single late result, stays on the original after a timing fallback, and clears the hold on a seek. The stream warms up before showing the processed picture. Fullscreen motion on YouTube was outside this check.

## Version 0.14.2 — film playback deadlines

A fullscreen v0.14.1 report confirmed async NVENC at 1080p → 4K and showed 21.8 recent FPS on a 24 FPS source. The run showed 65 startup skips, zero capture-busy skips, one capture deadline miss, 16 stale frames and zero helper drops. Median picture lag was 86.5 ms. Transfer and decode p95 were 51.2 ms and 35.1 ms.

The extension now chooses the 4K encoder's cadence setting before the first streaming frame. Already-due film frames can submit a canvas draw from the decode callback, with a minimum interval between draws and the existing 150 ms age limit. The helper creates the lossless readback shader and buffers only when needed. The Windows build and simulated deadline and frame ownership checks passed. Chrome held the native session during the planned startup benchmark. Startup time and YouTube playback on this revision remain unmeasured.

## Asynchronous 4K encoding

The native helper uses a four-slot GPU texture and bitstream pool for predicted H.264. It submits frames in order and collects completed packets on a separate thread. The synchronous path remains available when async initialization fails or the device does not advertise async support. [NVIDIA asynchronous encoding guide](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvenc-video-encoder-api-prog-guide/index.html#asynchronous-mode)

Two matched native A/B passes used the RTX 4060 Laptop GPU, the same moving 1080p60 fixture, 4K DLSS output, and Strong detail. Each run measured 600 requests over authenticated loopback after warmup. The saturated test allowed three requests in flight and sent the next request whenever a slot became free.

| Test | Before, completed FPS | Async, completed FPS | Before, p95 round trip | Async, p95 round trip |
|---|---:|---:|---:|---:|
| Paced at 60 FPS | 59.29–59.59 | 59.58–59.67 | 31.2–38.7 ms | 30.8–32.0 ms |
| Saturated | 84.44–88.87 | 126.12–126.62 | 40.7–40.9 ms | 29.8–31.2 ms |

All successful 4K responses from the updated helper used async NVENC. The paced async runs dropped 3–4 requests that arrived out of capture order. The benchmark checked the reference chain. FFprobe decoded all 597 frames from the final paced run and all 599 frames from the final saturated run at 3840×2160. Lossless loopback checks also passed across 1440p → 4K → 1440p, including response checksums and authentication. These runs measured native throughput and round-trip time. YouTube frame pacing and picture lag remain unmeasured for this change.

A separate 30-second async run completed 1,798 of 1,800 requests at 59.92 FPS with a 23.3 ms p95 round trip. The two dropped requests arrived out of capture order. FFprobe decoded all 1,798 returned frames at 3840×2160.

```powershell
cmd.exe /d /c tools\build.cmd build\async-nvenc
New-Item -ItemType Directory -Force .test | Out-Null
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=60 -t 1 -c:v libx264 -preset ultrafast -pix_fmt yuv420p -y .test/async-input.mp4
ffmpeg -i .test/async-input.mp4 -frames:v 60 -pix_fmt yuv420p -f rawvideo -y .test/async-1080p60.i420
$env:DLSS_TEST_HELPER = (Resolve-Path 'build/async-nvenc/dlss-host.exe').Path
node tools/bench-stream.mjs .test/async-1080p60.i420 .test/async-60.h264 600 60
node tools/bench-stream.mjs .test/async-1080p60.i420 .test/async-max.h264 600 0
ffprobe -v error -count_frames -show_entries stream=codec_name,width,height,nb_read_frames -of json .test/async-60.h264
```

## Version 0.14.0 — player badge and debug report

A muted Chrome profile on the RTX 4060 Laptop GPU processed a 1080p YouTube clip at 4K with comparison enabled. Mouse clicks opened the badge report during playback in the normal and fullscreen players. Both reported native helper timings and advancing frame counts. The local 24 FPS test also checked that the active indicator disappeared on fallback, the open report showed the original picture, and disabling the extension removed the badge. The popup export test intercepted the clipboard write and checked the JSON fields. [YouTube test clip](https://www.youtube.com/watch?v=sPyd8I220GI&t=30)

```powershell
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=30' debug-ui
```

## Version 0.13.0 — variable source resolution

On November 24, a muted Chrome profile on the RTX 4060 Laptop GPU switched quality tiers within the same public YouTube watch page. Chrome confirmed the decoded source dimensions, a source-sized comparison canvas and advancing hardware-streamed DLSS frames at each upscale target. A local HTML5 test repeated the sequence with moving FFmpeg patterns. [Public test video](https://www.youtube.com/watch?v=sPyd8I220GI)

| Decoded source | Verified upscale targets on YouTube and local video | Verified original playback |
|---|---|---|
| 256×144, 426×240, 640×360, 854×480, 1280×720 | 1920×1080 and 2560×1440 | |
| 1920×1080 | 2560×1440 | 1920×1080 |
| 2560×1440 | 3840×2160, Quality mode | 2560×1440 |

All 12 upscale cases passed on both sources. On the local patterns, corresponding source and processed pictures were sampled at 64×36 to check for blank output, gross color errors and layout corruption. Mean absolute RGB differences ranged from 0.43 to 3.41 on a 0–255 scale. These checks establish end-to-end operation. Sustained FPS and perceptual quality across this resolution matrix were outside this test. The muted local timing regression also passed.

## Version 0.12.1 — fullscreen on the external 4K monitor

On November 24, a visible, muted Chrome test profile played the supplied YouTube anime edit around 0:30. Windows reported 3840×2160 at 60 Hz on the external screen and 1920×1080 at 144 Hz on the laptop. Chrome verified the external screen, fullscreen player dimensions, RTX 4060 renderer and 1920×1080 NV12 SDR input. The extension used 3840×2160 hardware-streamed DLSS, Strong detail, QP 16 and temporal processing off. The source measured 23.976 FPS. [Test video](https://www.youtube.com/watch?v=sPyd8I220GI&t=30)

| Mode | Sample | Processed draws | Draws/s | p95 spacing between processed frames | Median picture lag |
|---|---:|---:|---:|---:|---:|
| Previous version, fullscreen with divider | 15 s | 355 | 23.66 | 48.6 ms | 70.9 ms |
| Updated, windowed with divider | 20 s | 479 | 23.95 | 48.7 ms | 85.2 ms |
| Updated, fullscreen with divider | 20 s | 480 | 23.99 | 41.9 ms | 72.5 ms |
| Updated, fullscreen without divider | 20 s | 476 | 23.78 | 41.8 ms | 63.2 ms |

Original fullscreen playback presented 479 source frames in 20.0 s, with zero reported source drops and p95 source callback spacing of 41.8 ms. With the divider on, the updated fullscreen run recorded zero stale frames, zero helper drops and a visible processed picture throughout. It still had four presentation gaps over 50.5 ms. With the divider off, the helper dropped two frames, the extension counted two stale drops and briefly showed the original. Stage counts can cross sample boundaries.

DLSS frame spacing is sampled in the browser. Picture lag is measured against YouTube’s media clock at draw time. The external panel’s scanout and physical speaker timing were unmeasured. A 23.976 FPS source frame lasts about 41.7 ms, or 2.5 refreshes on the external screen. Even perfect delivery can therefore show uneven motion at 60 Hz.

The updated scheduler follows source timestamp spacing for slow video and can resume from the first fresh, due streaming frame. Seeking retains the known encoder quality and clears the presentation deadline. The local Chrome regression passed seek, source-change, fallback and recovery checks. The [reproduction commands](#reproduce-the-checks) include the external monitor test.

## Version 0.12.0 — 4K playback and transport fidelity

Tested November 24 on the RTX 4060 Laptop GPU in a separate, muted Chrome profile. Both public videos exposed 1920×1080 NV12 SDR frames. Tests selected 3840×2160 output, Strong detail, and the split comparison, with experimental temporal processing off. Native proofs logged NGX D3D11 SuperSampling evaluation and NVENC encoding.

| Public YouTube source | Source FPS | First processed picture | Measured playback | Processed frames | Displayed FPS | Median / p95 picture lag |
|---|---:|---:|---:|---:|---:|---:|
| Maki / Beggin’ anime edit | 23.976 | 3.24 s | 15 s | 360 | 23.99 | 57 / 63 ms |
| Big Buck Bunny | 60 | 5.26 s | 30 s | 1,717 | 57.22 | 51 / 66 ms |
| Big Buck Bunny, repeat | 60 | 4.24 s | 30 s | 1,777 | 59.22 | 55 / 63 ms |

The first-picture timer starts after the test popup applies the settings. YouTube plays the original during startup. Each playback measurement starts two seconds after the first visible DLSS picture. FPS counts canvas draws, and lag compares their timestamps to the original media clock. Timing percentiles use the last 300 samples. The anime run recorded zero drops. In the Bunny run the browser submitted 1,740 frames, the helper rejected three, and the player recorded 25 stale drops, including capture work. Counts at each stage can include work crossing a sample boundary. Physical speaker timing was outside the test. [Anime source](https://www.youtube.com/watch?v=sPyd8I220GI&t=30) · [60 FPS source](https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=30)

For comparison, the extension from commit `c0def70` and its previous native helper ran the same 30-second Bunny benchmark in another muted profile, with the same 1080p source, 4K output, Strong detail, divider and warmup rule. It drew 1,529 frames (51.0 FPS) and measured 109 / 130 ms median / p95 picture lag. Its first processed picture took 6.88 seconds. Across these runs the new helper rejected 2–3 frames per 30 seconds, compared with 125 on the previous build. Playback offsets and system load can vary between YouTube sessions.

The old-release anime rerun encountered a sponsored video and yielded no comparable measurement. The benchmark now stops when the requested content fails to become ready within its ad wait.

The native proof compared each decoded 4K H.264 stream against a lossless 4K NV12 readback of the same Strong DLSS output. PSNR compares the aligned 8-bit BT.709 limited-range YUV samples. These measurements isolate the compression added between the GPU and the player.

| 4K reference | Frames | QP 19 PSNR | QP 16 PSNR | Encoded size increase |
|---|---:|---:|---:|---:|
| Pan with moving subject | 48 | 54.17 dB | 55.07 dB | 22% |
| Photo pan and cut | 60 | 49.26 dB | 50.96 dB | 56% |

The helper uses QP 16 for the slower 4K cadence and QP 19 for the faster one. The live responses on the two public videos confirmed both settings. A second 15-second anime sample drew all 360 frames at 62 ms median lag. The local 23.976 FPS fixture drew 216 frames in nine seconds. A separate local test verified the paused split, keyboard and pointer movement, 2× zoom, seek, fullscreen and disabling comparison.

The looped local 1080p30 HTML5 fixture averaged 29.44 displayed FPS at 4K over 15 seconds, with 67 ms median picture lag. The first DLSS picture appeared after 4.46 seconds.

One 60 FPS run missed the 4.5-second deadline for resuming inter-frame output after a fullscreen seek. The extension now ignores callbacks from a closed decoder and requests a fresh keyframe after a seek. The repeat run resumed in fullscreen and returned to the original picture on disable. The anime seek also resumed. An authenticated loopback check decoded lossless 1440p and 4K frames to the helper’s exact checksums. Each target completed eight of eight requests. Wrong origin, token and output were rejected with HTTP 403, 401 and 400, respectively.

## Source cadence, presentation lag, and Strong detail

The video from the screenshot exposed 1920×1080 SDR frames at **23.976 FPS** in the muted test browser. With Strong detail and the original 95 ms buffer, it displayed 230 processed 4K frames in ten seconds, with 103 ms median picture lag against the browser media clock. A trial allowing the buffer to grow to 110 ms displayed 237 frames in ten seconds and increased median picture lag to 116 ms. The release uses a lower buffer limit for streams around 30 FPS and below. [YouTube test video](https://www.youtube.com/watch?v=sPyd8I220GI&t=30)

Strong uses the same DLSS evaluation and luma edge threshold as Standard, with a larger sharpening amount. Each sharpened pixel still stays within its neighborhood’s existing luma range. An earlier adaptive-buffer run on the public 60 FPS test video displayed 55.3 FPS at 4K with Strong selected. It measured 79 ms median picture lag. [60 FPS test video](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

On the clean pan and independently moving subject references, Strong increased sampled edge gradients by 17.1% and 10.9% over base DLSS. Standard increased them by 12.1% and 7.9% on the same inputs. Strong changed reference PSNR by −0.50 dB and +0.30 dB versus base DLSS, respectively.

YouTube ads prevented a matched rerun on the exact video after the lower limit was added. A muted local 1080p23.976-to-4K A/B measured the release behavior with comparison and Strong enabled. The two nine-second runs used the same 24 FPS fixture. The paused 2× comparison showed the requested detail level, retained the crop across a seek, and returned to normal size on playback.

| Buffer | Displayed FPS | Median capture-to-display | Median picture lag |
|---|---:|---:|---:|
| Fixed 95 ms | 23.7 | 76.9 ms | 99.4 ms |
| Adaptive, 75 ms ceiling | 23.3 | 62.6 ms | 101.5 ms |

## Detail boost and comparison zoom

The processed picture remains an NGX DLSS Super Resolution output. Detail boost optionally increases local luma contrast after DLSS, with a noise threshold and a clamp to the original neighborhood’s luma range. The base DLSS and Detail boost variants were tested at 4K with the same decoded 1080p frames on the RTX 4060 Laptop GPU.

| Test | Gradient increase at strong luma edges | Change in reference YUV PSNR |
|---|---:|---:|
| Clean pan | 12.1% | −0.21 dB |
| Compressed pan | 12.4% | −0.06 dB |
| Grainy pan | 13.1% | −0.30 dB |
| Pan with independent subject | 7.9% | +0.22 dB |

We measured gradients at sampled pixels where the original DLSS luma changed by at least 10 levels to the right or down. The sampled flat regions showed zero luma RMS change. Detail boost is opt-in because the sharper appearance came with mixed reference fidelity.

In muted Chrome, 1080p60 YouTube playback with Detail boost and 4K comparison displayed 538 processed frames in ten seconds (53.8 FPS) and resumed processing after seeking and entering fullscreen. The paused 3840×2160 comparison was displayed in a 560-pixel-wide player in that test. The 2× zoom magnified both sides equally, preserved the divider and crop after a paused seek, and reset when playback resumed. Toggling Detail boost off updated the same paused frame. [YouTube test video](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

## 4K inter-frame transport

Sunshine uses low-delay H.264 with no B-frames and can explicitly request an IDR. Moonlight Web tracks missing frames and requests an IDR to recover from a broken decode chain. The helper now uses a short H.264 chain at 4K with explicit references, a bounded wait for reordered loopback replies, and independent-frame fallback if decoding stops. [Sunshine NVENC source](https://github.com/SunshineStream/Sunshine/blob/master/src/nvenc/nvenc_base.cpp) · [Moonlight Web transport notes](https://github.com/linckosz/moonlight-web/blob/main/docs/wiki/05-Streaming-and-Transports.md)

| 4K native proof input | Independent stream | Predicted stream | Bytes saved | Decoded frames |
|---|---:|---:|---:|---:|
| Photo pan and cut | 27.03 MiB | 6.36 MiB | 76.5% | 60 of 60 in each |
| Pan with independent subject | 3.49 MiB | 1.09 MiB | 68.7% | 48 of 48 in each |
| 60 FPS test pattern | 19.75 MiB | 14.74 MiB | 25.4% | 120 of 120 in each |

Against the uncompressed references, the decoded predicted stream differed from the independent stream’s PSNR by +0.05 dB on the photo pan and −0.01 dB on the moving-subject clip. Both streams used NVENC H.264 at QP 19. These results measure the change from one lossy transport to the other.

The muted Chrome A/B used the same 1080p60 public YouTube source, 4K output, and temporal comparison settings on the RTX 4060 Laptop GPU. These are ten-second snapshots. Both runs used H.264 on the GPU. The helper’s median includes DLSS and NVENC. [YouTube test video](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

| Transport | Displayed FPS | Median encoded frame | Median helper time | Median picture lag |
|---|---:|---:|---:|---:|
| Independent H.264 | 23.3 | 0.8 MiB | 17.8 ms | 114 ms |
| Inter-frame H.264 | 54.3 | 0.1 MiB | 14.0 ms | 104 ms |

Chrome showed 543 processed frames with the new stream, of which 542 used DLSS history. The default per-frame DLSS mode displayed 54.5 FPS at 4K on the same source and resumed inter-frame output after seeking and switching to fullscreen. The local 1080p30 clip displayed 29.3 FPS at 4K. Pausing and seeking produced a fresh lossless still. Packet-order, missing-reference recovery and decoder-stall fallback checks also passed against a simulated decoder.

MPCVR-Plus measured different costs for DLSS Super Resolution presets. On our clean 4K pan, J and K reduced native evaluation plus readback from 9.68 ms to 8.50 and 8.52 ms, with a PSNR loss of 1.29 and 1.28 dB. Preset M gave the same measured PSNR as automatic. The live helper keeps automatic preset selection. [MPCVR-Plus preset timings](https://github.com/HumbleUser33/MPCVR-Plus/blob/dlss5/README-DLSS5.md#dlss-super-resolution-experimental) · [NVIDIA preset definitions](https://github.com/NVIDIA/DLSS/blob/main/include/nvsdk_ngx_defs.h)

## GitHub-informed motion refinement

MPCVR-Plus reported better temporal DLSS results after refining global camera motion and keeping separate vectors for moving subjects. DLSS 5 Video Player found that per-frame DLSS beat temporal DLSS on five of six clips and documented why it avoids interpolating motion vectors at object boundaries. The helper now estimates a global translation at quarter-source-pixel precision, keeps a block’s local motion if it matches materially better, and expands the vectors without interpolation. The implementation uses our existing D3D11 compute path. [MPCVR-Plus measurements](https://github.com/HumbleUser33/MPCVR-Plus/blob/dlss5/README-DLSS5.md#dlss-super-resolution-experimental) · [DLSS 5 Video Player motion inputs](https://github.com/2600th/dlss5-video-player/blob/main/docs/ARCHITECTURE.md#temporal-guides) · [History benchmark](https://github.com/2600th/dlss5-video-player/blob/main/docs/measurements/sr-history-20260924/REPORT.md)

On the RTX 4060 Laptop GPU, the 1080p60 inputs were upscaled to 4K with NGX DLSS and scored against the uncompressed 4K references. The first 48 frames of each test were scored before H.264 output encoding. The compressed pan used H.264 CRF 27 and the grainy version used seeded temporal luma noise. The moving-subject test composited a moving patterned rectangle over a pan of Windows ThemeA `img20.jpg`.

| Test | Bicubic PSNR | Per-frame DLSS | Previous temporal | Refined temporal |
|---|---:|---:|---:|---:|
| Clean pan | 41.36 dB | 40.70 dB | 37.37 dB | 39.17 dB |
| Compressed pan | 32.68 dB | 32.61 dB | 31.98 dB | 32.32 dB |
| Grainy pan | 35.81 dB | 37.93 dB | 38.29 dB | 38.75 dB |
| Pan with independent subject | 45.14 dB | 45.75 dB | 45.09 dB | 45.09 dB |

The refined mode beat per-frame DLSS on the grainy pan by 0.82 dB and remained below it on the other three tests. It processed the four clips at 83.1–97.6 FPS in the native proof with NV12 readback and file I/O excluded. Per-frame output from the previous and current builds was byte-identical on the compressed pan. The temporal option remains experimental and off by default.

In an isolated Chrome run with browser audio muted, 1080p60 YouTube playback with 4K comparison displayed 185 frames in 8.03 seconds (23.0 FPS). Of those, 182 used frame history. The helper dropped 125 requests. Median helper time was 18.4 ms, median browser transfer and copy time was 55.5 ms, and median picture lag against the media clock was 126 ms. Pausing and seeking reset history correctly, fullscreen restored the in-player canvas, and disabling DLSS hid it. [YouTube test video](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

## Experimental temporal DLSS

Tested November 24, 2026, on the same RTX 4060 Laptop GPU. The native host evaluated real NGX DLSS Super Resolution and encoded with NVENC. On 120 different 1080p60 test-pattern frames it reused history 119 times. With file I/O excluded, throughput was 126.8 FPS at 1440p and 72.1 FPS at 4K. The same 4K proof with per-frame DLSS reached 73.5 FPS.

The public YouTube source was decoded at 1080p60, with comparison enabled and eight seconds of playback per output. Media-clock lag measures the processed picture against YouTube’s original playback clock. Physical audio latency was outside this test. [Big Buck Bunny 60 FPS](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

| Output | Displayed FPS | Displayed with history | Helper drops | Median helper time | Median picture lag |
|---|---:|---:|---:|---:|---:|
| 1440p | 56.1 | 448 / 449 | 29 | 8.4 ms | 101 ms |
| 4K | 46.5 | 372 / 373 | 31 | 16.8 ms | 112 ms |

At both outputs, a seek while paused produced a fresh lossless comparison with history cleared. The YouTube player remained active, and disabling DLSS hid the comparison. At 4K, fullscreen and a second seek briefly fell back to the original picture.

The final helper build also displayed 29.3 FPS at 4K from the local 1080p30 fixture, with 233 of 235 frames using history and a median picture lag of 103 ms. Direct loopback checks confirmed stale temporal requests are dropped and history resets after a timeline change, a gap over 100 ms, an output change, or a switch back from per-frame DLSS.

For image quality, a 4K crop of Windows ThemeB `img24.jpg` moved 8 pixels horizontally and 2 pixels vertically per frame. The reference was kept at 4K and area-downsampled to 1440p for the other output. Every method received the same 1080p 4:2:0 input. PSNR is averaged across the first 48 frames in YUV before H.264 transport. An abrupt cut in the remaining 12 frames triggered a second reset at both resolutions.

| Output | Bicubic | Per-frame DLSS | Temporal DLSS | Temporal change vs per-frame |
|---|---:|---:|---:|---:|
| 1440p | 45.48 dB | 42.69 dB | 37.97 dB | −4.71 dB |
| 4K | 41.36 dB | 40.70 dB | 37.37 dB | −3.33 dB |

Temporal remains off by default. This test measured a quality loss on one controlled camera pan. The helper supplies flat depth and estimated motion for video’s fixed sample grid. [NVIDIA DLSS input guide](https://github.com/NVIDIA-RTX/Streamline/blob/main/docs/ProgrammingGuideDLSS.md)

## Picture quality

On November 24, three stock 4K images were cropped to 3840×2160, reduced to 1080p, encoded at H.264 CRF 23 and decoded. Both the standard DLSS path and FFmpeg bicubic received the same decoded input. The uncompressed 4K originals were the references. The native proof excludes the live streaming encoder.

| Sample | Bicubic RGB PSNR | DLSS RGB PSNR | DLSS preset K RGB PSNR |
|---|---:|---:|---:|
| Windows ThemeA img20 | 42.49 dB | 42.61 dB | 42.48 dB |
| Windows ThemeB img24 | 31.65 dB | 31.69 dB | 31.37 dB |
| Windows ThemeC img28 | 34.88 dB | 34.78 dB | 34.62 dB |

DLSS and bicubic produced distinct pixels, with an RGB root-mean-square difference of 0.36–1.71 levels on an 8-bit scale. Standard DLSS changed PSNR versus bicubic by −0.09 to +0.13 dB and changed SSIM by less than 0.001. Preset K produced a lower SSIM than bicubic on all three samples. This small still-image test gives no evidence of a meaningful detail gain for decoded video. DLSS normally has access to game-rendered depth, motion vectors and jitter. The per-frame mode uses flat depth, zero motion and a reset on every evaluation. [NVIDIA DLSS integration guide](https://developer.nvidia.com/blog/how-to-integrate-nvidia-dlss-4-into-your-game-with-nvidia-streamline/) · [DLSS Video Player’s six-clip comparison](https://github.com/2600th/dlss5-video-player/blob/main/docs/measurements/sr-history-20260924/REPORT.md)

## Hardware streaming

Measured November 24, 2026, on the same RTX 4060 Laptop GPU and isolated Chrome installation.

The native proof evaluated DLSS and encoded 60 independent H.264 keyframes with NVENC. This stage averaged 112.4 FPS at 1440p and 68.5 FPS at 4K, excluding file I/O. FFprobe verified both dimensions and all 60 frames at each resolution.

The complete RTX-to-Chrome path was measured in an isolated Chrome session. The public YouTube runs used a 1080p source with comparison enabled. [Test video](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

| Source | DLSS output | Displayed frames | Displayed FPS |
|---|---|---:|---:|
| Local 60 FPS clip, 10 s | 1440p | 593 | 59.2 |
| YouTube 60 FPS clip, 12 s | 1440p | 719 | 59.9 |
| Local 30 FPS clip, 10 s | 4K | 293 | 29.3 |
| YouTube 60 FPS clip, 10 s | 4K | 460 | 45.9 |

The 1440p YouTube run displayed all 719 submitted frames. Median encoded payloads were 0.5 MiB at 1440p and 0.8 MiB at 4K. Median displayed video lag against Chrome’s original media clock was 103 ms at 1440p and 107 ms at 4K. Physical audio-output timing was outside this test. Both YouTube runs resumed DLSS after seeking and entering fullscreen. A separate public YouTube test also verified that lossless 4K paused comparison retained its divider position across seeking and fullscreen.

## Lossless 4K transfer

The RTX loopback test checked that a compressed reply decoded to the same checksum as the native frame before compression. With two frames in flight and 24 measured requests per format, the local test clip used 12,441,600 bytes per raw NV12 reply and a median of 895,447 bytes per compressed reply. Median round-trip time fell from 79.5 ms to 42.5 ms, including decoding in the benchmark client.

On public YouTube playback, the paused comparison displayed a real 3840×2160 DLSS frame. The divider moved by pointer and keyboard, a seek generated a new paired frame, and the comparison stayed inside the fullscreen player. [Test video](https://www.youtube.com/watch?v=aqz-KE-bpKQ)

For the live 4K comparison on the same video, the median payload was 5.9 MiB. Chrome showed zero processed frames over the eight-second sample and kept original playback visible. At 1440p, it displayed 43 processed frames over six seconds. Compression savings depend on the video, and neither live comparison sustained 30 FPS in these runs.

## Two-frame pipeline

An RTX loopback benchmark ran 55 requests at each depth, in the order one frame, two frames, then one frame again. All measured requests completed.

| DLSS output | One frame in flight | Two frames in flight |
|---|---:|---:|
| 2560×1440 | 30.7 and 35.7 FPS | 50.3 FPS |
| 3840×2160 | 19.9 and 21.5 FPS | 33.4 FPS |

These figures measure the helper and loopback transport with a preloaded source frame. The two-frame round-trip medians were 39.3 ms at 1440p and 58.0 ms at 4K. The Chrome fixture test exercised overlapping requests and out-of-order replies. The display never moved backward, and paused comparison still passed.

With the final timing changes, the isolated public YouTube test at 1440p submitted 225 frames and displayed 50 during an eight-second sample, or **6.2 displayed FPS**. The 30 FPS goal remains unmet in Chrome. A fresh candidate still has an 85 ms age limit. The previous displayed frame can bridge a missed result until its lag exceeds 150 ms.

## Playback fallback stability

An isolated Chrome timing test verified that a single late result leaves a fresh processed picture visible. Once that picture expires, playback returns to the original. The test also verified the cooldown, the requirement for a fresh run of timely frames, and reset on a playback change. The paused comparison, pointer and keyboard movement, seeking, and fullscreen also passed with fixture responses.

## Comparison divider

The isolated Chrome UI test used the local video and a fixture response while regular Chrome held the native helper. The popup toggle displayed the split view. A pointer drag moved the divider to 70%, and the Left Arrow moved it to 68% without changing the paused frame. Seeking refreshed both sides and kept the split position. The comparison survived fullscreen and disappeared when switched off.

## Selectable output presets

The native proof produced three frames at each of **2560×1440**, **3200×1800** and **3840×2160**. FFprobe confirmed the frame counts and dimensions. The authenticated loopback test then ran 1440p → 1800p → 2160p → 1440p in one native session and checked the NV12 response size after each switch. The two 1440p passes had median round trips of 59.8 and 33.0 ms. The 1800p and 2160p passes measured 73.8 and 76.6 ms respectively.

Chrome applied the same sequence from the popup on the public YouTube clip and persisted the selected resolution. Over the four eight-second measurements it drew 7, 1, 0 and 19 processed frames respectively. The original video remained available as processing fell behind. None of the presets sustained 30 FPS in this browser test.

## Earlier 1080p → 4K-only build

- Chrome exposed the public YouTube clip and the local fixture as decoded 1920×1080 NV12. The extension’s original-resolution RGBA probe read 8,294,400 bytes from each source. [Public test clip](https://www.youtube.com/watch?v=aqz-KE-bpKQ)
- The Windows helper initialized NVIDIA NGX D3D11 `SuperSampling` in Performance mode and evaluated 30 frames. FFprobe read 30 frames at 3840×2160. Native upload, DLSS and RGBA readback averaged **23.12 ms/frame**, excluding file I/O. [NVIDIA DLSS SDK](https://github.com/NVIDIA/DLSS)
- The packed NV12 loopback benchmark ran 120 requests. Median round trip was **51.5 ms** and p95 was **68.8 ms**, averaging **19.1 serial FPS**. Median native work took **15.2 ms**, and HTTP plus copying took **35.8 ms**. The wrong-origin and wrong-token tests returned 403 and 401.
- In the first end-to-end runs, the extension drew 15 of 90 submissions on YouTube over 15 seconds (**1.0 FPS**) and 62 of 107 submissions on the local fixture over 10 seconds (**6.2 FPS**). The YouTube run dropped 75 stale results and 283 busy slots. Median browser transport and copying outside the helper took **49.8 ms** among displayed YouTube frames. Median capture-to-draw latency was **75.4 ms** and the picture trailed the original media clock by **79.8 ms** median. Physical audio sync was outside this test.
- The 30 FPS target was missed. The final extension waits for four consecutive timely results before showing the 4K canvas and restores the original when frames arrive late. In the final YouTube run, the local transport timed out and the original video continued playing, seeking and entering fullscreen. The final local run drew 19 frames in 8 seconds and showed the original again when processing fell behind.

Build and register the helper using the [installation instructions](README.md#build-and-install).

## Reproduce the checks

Run these commands in PowerShell from the repository root. The local fixture commands use FFmpeg and the browser tests use Node.js 22 or newer. Disable DLSS in other tabs before tests that use the GPU helper.

```powershell
New-Item -ItemType Directory -Force .test | Out-Null
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=30 -t 5 -pix_fmt yuv420p -y .test/local-test.mp4
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=24000/1001 -t 20 -pix_fmt yuv420p -y .test/local-24fps.mp4
ffmpeg -i .test/local-test.mp4 -frames:v 30 -pix_fmt rgba -f rawvideo -y .test/input-1080p.rgba
.\build\dlss-host.exe --proof .test/input-1080p.rgba .test/output-4k.rgba 2160p
ffprobe -v error -f rawvideo -pixel_format rgba -video_size 3840x2160 -framerate 30 -count_frames -show_entries stream=width,height,nb_read_frames -of json .test/output-4k.rgba

ffmpeg -i .test/local-test.mp4 -frames:v 1 -pix_fmt yuv420p -f rawvideo -y .test/input-1080p.i420
node tools/bench.mjs .test/input-1080p.i420 35 '1440p,1800p,2160p,1440p'
node tools/bench.mjs .test/input-1080p.i420 55 '1440p,2160p' '1,2,1'
node tools/bench.mjs .test/input-1080p.i420 24 '2160p' '2' 'raw,lz4'

node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' probe
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' outputs 5
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' compare
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html' timing-ui
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html' pipeline-ui
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=PSRJfaAYkW4' popup 10
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html' live 15
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?foreign' live 5
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=60 -t 14 -c:v libx264 -preset ultrafast -pix_fmt yuv420p -y .test/local-60fps.mp4
.\build\dlss-host.exe --stream-proof .test/input-1080p.i420 .test/stream-1440p.h264 1440p 60
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html?60' stream-ui 5
ffmpeg -i .test/local-60fps.mp4 -t 2 -pix_fmt yuv420p -f rawvideo -y .test/motion.i420
.\build\dlss-host.exe --video-proof .test/motion.i420 .test/4k-frame.nv12 2160p 60 frame nv12
.\build\dlss-host.exe --video-proof .test/motion.i420 .test/4k-detail.nv12 2160p 60 frame-detail nv12
.\build\dlss-host.exe --video-proof .test/motion.i420 .test/4k-detail-strong.nv12 2160p 60 frame-detail-strong nv12
.\build\dlss-host.exe --video-proof .test/motion.i420 .test/4k-temporal.nv12 2160p 60 temporal nv12
.\build\dlss-host.exe --video-proof .test/motion.i420 .test/4k-independent.h264 2160p 60 frame avc
.\build\dlss-host.exe --video-proof .test/motion.i420 .test/4k-predicted.h264 2160p 60 frame avc-p
$env:DLSS_TEST_OUTPUT = '2160p'
$env:DLSS_REQUIRE_INTERFRAME = '1'
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' temporal 8

# Measure first-picture wait, then 4K playback with Strong detail and the divider.
$env:DLSS_TEST_STEADY = '1'
$env:DLSS_TEST_DETAIL = '2'
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=30' live-compare 30
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=30' live-compare 15

# Visible, muted test on the external 4K monitor to the left of this laptop.
# Adjust the window origin for another monitor layout.
$env:DLSS_TEST_POSITION = '-1800,80'
$env:DLSS_TEST_COMPARE = '1'
$env:DLSS_TEST_DETAIL = '2'
$env:DLSS_TEST_MONITOR_PHASE = 'fullscreen'
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=62' monitor 25
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=30' monitor 24

# Switch source resolutions in one muted YouTube tab, testing output changes and passthrough.
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=15' source-ladder

# Repeat with generated moving patterns and compare source and output pixels.
foreach ($size in '256x144','426x240','640x360','854x480','1280x720','1920x1080','2560x1440') {
  $h = $size.Split('x')[1]
  ffmpeg -loglevel error -y -f lavfi -i "testsrc2=size=${size}:rate=24" -t 9 -c:v libx264 -preset ultrafast -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709 ".test/source-$h.mp4"
}
node tools/chrome-test.mjs 'http://127.0.0.1:18765/tools/local.html' source-ladder
```

The Chrome harness uses a dedicated profile under `.test` and mutes its browser audio. Set `$env:DLSS_CHROME` to an alternate Chrome executable path when needed. Register the ID printed by the harness if Chrome reports a missing host. In an ordinary YouTube tab, select the extension’s isolated world in DevTools and evaluate `metrics()` for counters and timing percentiles or `clearStats()` to start a new measurement.
