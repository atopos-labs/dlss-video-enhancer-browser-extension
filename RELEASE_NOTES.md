# DLSS Video Enhancer 0.18.3

Reduces frame-generation shimmer. Motion vectors now pass through a 3×3 medoid outlier filter and blend 35% with the previous pair, reset on a hard cut. The mismatch weight uses a smoothstep instead of a hard switch at the midpoint. The 4K pan fixture and the stock cut/title checks still pass; combined 4K DLSS and generation held 60.0 FPS with 180 generated frames, 112 ms median lag, and no drops or fallbacks.

## Install or update

- **Chrome ZIP** (`DLSS-Video-Enhancer-0.18.3-chrome.zip`). Extract it and select the extracted folder using **Load unpacked** in Chrome developer mode. Standalone frame generation requires hardware WebGPU and SDR video below 30 FPS.
- **Source ZIP** (`DLSS-Video-Enhancer-0.18.3-source.zip`). Load its `extension` subfolder. For RTX upscaling, follow the Windows helper build and registration steps in the [README](README.md#build-and-register-the-windows-helper-for-dlss).
- **Existing installations**. Update the files in the same unpacked extension folder, reload the extension, and refresh open video tabs.
- **Checksums**. Compare the ZIP's SHA-256 hash with its entry in `SHA256SUMS.txt`.

## 0.18.2

Steadier frame generation on high-resolution video. The WebGPU optical flow estimates motion on a 512×288 luma image with a 64×36 field, area-filters the source, uses a 5×5 one-texel match window, and refines each vector to sub-pixel accuracy. The ±225-pixel pan reach at 4K is unchanged. In the 4K pan test, realistic pan error fell from 6.3–15.1 to 0.15–0.42 on a 0–255 scale. Near-Nyquist detail (about a 25-pixel period at 4K) remains a known limit. `restore()` releases queued 4K frames without resetting the adaptive playout delay, a detached video no longer breaks `attach()`, a completed handoff resets the recovery backoff, and a lost WebGPU device retries with backoff.

## 0.18.1

Choose **NVIDIA DLSS** or **AMD FSR 1** directly below the **Video upscaling** switch. Select **AMD FSR 1** and enable **Video upscaling** for browser-side spatial upscaling on hardware WebGPU. The Chrome ZIP includes both AMD-derived shader passes and the MIT notice. FSR works independently of the Windows RTX helper and can be combined with WebGPU frame generation on eligible sources. Existing installations continue to default to NVIDIA DLSS.
