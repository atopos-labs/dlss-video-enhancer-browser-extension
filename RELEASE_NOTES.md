# DLSS Video Enhancer 0.18.5

Thin-line and anime line-art improvements. The disocclusion vote now counts only failures in both warp directions when a stroke both gains and loses luma, so a translating line keeps a single endpoint instead of jumping. The medoid filter's spread no longer includes the centre, which had capped its replacement weight at 25% and left outliers in place. A line-art benchmark with 2, 4, and 6 px straight strokes at 4K is included and reports the remaining limit. A 1024×576 guide experiment reduced line centroid error from 3.25 to 1.54 px and line-mass error from 0.89 to 0.27, but regressed large smooth pans (6.9 mean error on the 135 px matched case), so it is not enabled in this build.

## Install or update

- **Chrome ZIP** (`DLSS-Video-Enhancer-0.18.5-chrome.zip`). Extract it and select the extracted folder using **Load unpacked** in Chrome developer mode. Standalone frame generation requires hardware WebGPU and SDR video below 30 FPS.
- **Source ZIP** (`DLSS-Video-Enhancer-0.18.5-source.zip`). Load its `extension` subfolder. For RTX upscaling, follow the Windows helper build and registration steps in the [README](README.md#build-and-register-the-windows-helper-for-dlss).
- **Existing installations**. Update the files in the same unpacked extension folder, reload the extension, and refresh open video tabs.
- **Checksums**. Compare the ZIP's SHA-256 hash with its entry in `SHA256SUMS.txt`.

## 0.18.4

Corrected the 0.18.3 shimmer pass after review. The 35% temporal blend was removed because it could carry motion from a cut into the next shot; the medoid filter now measures in luma texels and requires a coherent neighbourhood plus a better bidirectional luma match; flow, tile and pan sizes are defined once.

## 0.18.3

Reduced frame-generation shimmer with a medoid filter and a 35% temporal blend of the motion field, plus a smoothstep mismatch weight. The temporal blend was removed in 0.18.4.

## 0.18.2

Steadier frame generation on high-resolution video. The WebGPU optical flow estimates motion on a 512×288 luma image with a 64×36 field, area-filters the source, uses a 5×5 one-texel match window, and refines each vector to sub-pixel accuracy. The ±225-pixel pan reach at 4K is unchanged. In the 4K pan test, realistic pan error fell from 6.3–15.1 to 0.15–0.42 on a 0–255 scale. Near-Nyquist detail (about a 25-pixel period at 4K) remains a known limit. `restore()` releases queued 4K frames without resetting the adaptive playout delay, a detached video no longer breaks `attach()`, a completed handoff resets the recovery backoff, and a lost WebGPU device retries with backoff.

## 0.18.1

Choose **NVIDIA DLSS** or **AMD FSR 1** directly below the **Video upscaling** switch. Select **AMD FSR 1** and enable **Video upscaling** for browser-side spatial upscaling on hardware WebGPU. The Chrome ZIP includes both AMD-derived shader passes and the MIT notice. FSR works independently of the Windows RTX helper and can be combined with WebGPU frame generation on eligible sources. Existing installations continue to default to NVIDIA DLSS.
