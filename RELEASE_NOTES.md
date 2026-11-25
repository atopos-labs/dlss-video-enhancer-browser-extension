# DLSS Video Enhancer 0.17.0

DLSS Video Enhancer brings NVIDIA DLSS Super Resolution and optional WebGPU frame generation to eligible Chrome HTML5 players across websites, including embedded video. The extension now appears as **DLSS Video Enhancer** in Chrome.

## Highlights

- **Across websites.** The extension detects visible video, prioritizes fullscreen and playing video, and reports embedded-player status in the popup. The player keeps control of audio, seeking, and its controls.
- **Two independent switches.** Turn on WebGPU frame generation by itself to target 60 FPS on SDR video below 30 FPS at the source resolution. Enable DLSS for resolution upscaling on an RTX GPU. Both can run together when the hardware video stream is available.
- **Local transport.** The extension worker authorizes each native bridge connection with a one-time ticket. The helper stays on authenticated loopback.

## Choose an archive

| Asset | Use it for |
|---|---|
| `DLSS-Video-Enhancer-0.17.0-chrome.zip` | Load the unpacked extension in Chrome and try standalone frame generation |
| `DLSS-Video-Enhancer-0.17.0-source.zip` | Load the extension and build the Windows RTX helper from source |
| `SHA256SUMS.txt` | Verify the two ZIPs |

Extract the archive and load the `extension` folder in `chrome://extensions`. For DLSS, follow the Windows helper instructions in `README.md` in the source ZIP. Existing users can update their unpacked folder in place, reload it in Chrome, and refresh open video pages. The current helper registration applies when the extension ID and helper path stay the same.

## Verified on RTX 4060 Laptop GPU

Native 4K DLSS and standalone WebGPU passed on a plain HTML5 page, a cross-origin embed, and YouTube. Standalone frame generation displayed **59.87–60.08 FPS** from 1080p23.976 in five-second muted samples with zero native helper starts. Container fullscreen, seeking, pause and resume, and switching from combined DLSS to standalone generation passed. The release build also initialized NVIDIA NGX and produced three 3840×2160 frames from 1080p input. See `VERIFICATION.md` in the source ZIP for the playback measurements.

Protected content, HDR, and videos Chrome blocks from frame access continue to play normally. Video-only fullscreen and Picture-in-Picture show the original. DLSS processes one video at a time and needs a supported SDR source tier.
