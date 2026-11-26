# DLSS Video Enhancer 0.17.1

Frame generation now estimates camera movement before matching individual regions. This reduces visible shaking during pans. The player spaces generated frames more evenly between source pictures, and the optional temporal DLSS mode skips motion searches when a block already matches the camera movement.

The Chrome popup groups upscaling and frame generation above picture settings. It supports light and dark themes, keyboard controls, and high-contrast mode. The toolbar and extension manager use the new frame icon.

## Install or update

- **Chrome ZIP** (`DLSS-Video-Enhancer-0.17.1-chrome.zip`). Extract it and select the extracted folder using **Load unpacked** in Chrome developer mode. Standalone frame generation requires hardware WebGPU and SDR video below 30 FPS.
- **Source ZIP** (`DLSS-Video-Enhancer-0.17.1-source.zip`). Load its `extension` subfolder. For RTX upscaling, follow the Windows helper build and registration steps in the [README](README.md#build-and-register-the-windows-helper-for-dlss).
- **Existing installations**. Update the files in the same unpacked extension folder, reload the extension, and refresh open video tabs. Rebuild the registered helper to pick up the temporal DLSS optimization.
- **Checksums**. Compare the ZIP's SHA-256 hash with its entry in `SHA256SUMS.txt`.

## Playback measurements

On an RTX 4060 Laptop GPU with a local 1080p23.976 source, five-second steady samples averaged 60.17 FPS with standalone generation and 59.13 FPS with combined 4K DLSS and generation. A combined sample spanning the clip's loop averaged 43.31 FPS with one fallback and recovery. [Test conditions and results](VERIFICATION.md#camera-pans-and-frame-pacing)
