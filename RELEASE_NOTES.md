# DLSS Video Enhancer 0.18.1

Choose **NVIDIA DLSS** or **AMD FSR 1** directly below the **Video upscaling** switch. Select **AMD FSR 1** and enable **Video upscaling** for browser-side spatial upscaling on hardware WebGPU. The Chrome ZIP includes both AMD-derived shader passes and the MIT notice. FSR works independently of the Windows RTX helper and can be combined with WebGPU frame generation on eligible sources. Existing installations continue to default to NVIDIA DLSS.

## Install or update

- **Chrome ZIP** (`DLSS-Video-Enhancer-0.18.1-chrome.zip`). Extract it and select the extracted folder using **Load unpacked** in Chrome developer mode. Standalone frame generation requires hardware WebGPU and SDR video below 30 FPS.
- **Source ZIP** (`DLSS-Video-Enhancer-0.18.1-source.zip`). Load its `extension` subfolder. For RTX upscaling, follow the Windows helper build and registration steps in the [README](README.md#build-and-register-the-windows-helper-for-dlss).
- **Existing installations**. Update the files in the same unpacked extension folder, reload the extension, and refresh open video tabs.
- **Checksums**. Compare the ZIP's SHA-256 hash with its entry in `SHA256SUMS.txt`.
