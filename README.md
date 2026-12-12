# DLSS Video Enhancer

Upscale eligible Chrome videos with **NVIDIA DLSS Super Resolution** or **AMD FSR 1**, or add intermediate frames with **WebGPU**. It works inside the existing HTML5 player across websites, including YouTube and eligible embedded players. The site still handles audio, seeking, and its playback controls.

[Install](#install) · [Supported resolutions](#supported-video) · [Release notes](RELEASE_NOTES.md) · [Benchmarks](VERIFICATION.md)

| Mode | What it does | What you need |
|---|---|---|
| DLSS Super Resolution | Upscales the video to 1080p, 1440p, 1800p, or 4K | Chrome, Windows x64, an NVIDIA RTX GPU, and the local helper |
| AMD FidelityFX Super Resolution 1 | Upscales SDR video in the browser, optionally followed by frame generation | Hardware WebGPU available to the video page |
| Standalone frame generation | Targets 60 FPS for SDR sources below 30 FPS at their original resolution | Chrome with hardware WebGPU |
| DLSS + frame generation | Interpolates between DLSS-upscaled pictures | The RTX helper, H.264 hardware streaming, and hardware WebGPU |

With both switches enabled, DLSS or FSR 1 first upscales the decoded video frames to the selected output resolution. Frame generation then interpolates between those upscaled frames immediately before display. With upscaling off, frame generation uses the source resolution.

## Install

### Load the extension

1. Download and extract the **source ZIP** or clone the repository. For FSR or standalone frame generation, the smaller **Chrome ZIP** also works.
2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, and select **Load unpacked**. Choose the folder containing `manifest.json`. This is the extracted Chrome ZIP folder, or the `extension` subfolder in the source archive or checkout.
3. Pin **DLSS Video Enhancer** if you want quick access. Refresh any video pages you already have open. Allow site access for the pages you want to process. For local files, turn on **Allow access to file URLs** on the extension’s details page. [Chrome’s unpacked extension guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)

For browser-only upscaling, choose **AMD FSR 1** in the **Upscaler** menu below **Video upscaling**, enable **Video upscaling**, and choose an output above the source resolution. Enable **Frame generation** to interpolate eligible clips below 30 FPS. The in-player badge and popup show the active mode.

### Build and register the Windows helper for DLSS

Use the source ZIP or repository checkout. Install Git, a current NVIDIA RTX driver, and Visual Studio 2022 or later with the **Desktop development with C++** workload and a Windows SDK. Open PowerShell in the project directory and run:

```powershell
.\tools\fetch-deps.ps1
cmd.exe /d /c tools\build.cmd
```

Keep `build\dlss-host.exe` and `build\nvngx_dlss.dll` together. Copy the 32-character extension ID from `chrome://extensions` and register the helper for your Windows user:

```powershell
.\tools\install-native.ps1 -ExtensionId (Read-Host 'Chrome extension ID')
```

Play a video, select **NVIDIA DLSS** and enable **Video upscaling** in the popup, and select an output above the source resolution. For a first test, try **720p → 1440p**. Chrome starts the registered helper when an eligible video plays.

### Update an existing installation

Update the files in the same unpacked extension directory, select **Reload** on its card in `chrome://extensions`, and refresh your video tabs. The 0.17.0 rename uses the existing helper registration when the extension ID is the same. Reregister the helper if its executable moves or Chrome assigns a new extension ID.

## Supported video

DLSS uses standard 16:9 SDR video at normal playback speed. The extension accepts decoded NV12 or I420 frames in the **144p, 240p, 360p, 480p, 720p, 1080p, and 1440p** source tiers.

| Upscaled output | Dimensions | Eligible source tiers |
|---|---:|---|
| Full HD (1080p) | 1920 × 1080 | 144p through 720p |
| 2K (1440p) | 2560 × 1440 | 144p through 1080p |
| 1800p | 3200 × 1800 | 144p through 1440p |
| 4K (2160p, default) | 3840 × 2160 | 144p through 1440p |
| Auto (up to 4K) | Starts at 3840 × 2160 | 144p through 1440p |

**Auto** can reduce the output resolution if the pipeline consistently misses source frames. For 4K output, 1080p input uses DLSS **Performance** mode and 1440p input uses **Quality** mode. The helper processes one video at a time.

Protected content, HDR, and streams Chrome blocks from frame access keep playing normally. A source at or above the selected DLSS output plays at its original resolution. Container fullscreen can show the processed canvas. Chrome’s video-only fullscreen and Picture-in-Picture show the original picture. YouTube ads also play normally.

## Compare and troubleshoot

- **Compare with original** puts the source on the left and the processed picture on the right. Drag the divider or focus it and use the arrow keys. Pause a DLSS comparison and choose **2× zoom** to inspect detail.
- **DLSS settings** opens the model, detail and temporal controls when NVIDIA DLSS is selected. Use the back arrow or Escape to return to the main controls.
- **Prefer DLSS 4.5** requests NVIDIA preset M, or L when input height is at most 40% of output height. Debug stats show the requested preset. The driver can override this hint. Leave the switch off for the SDK default.
- **Detail boost** offers Standard and Strong sharpening after DLSS. Adaptive also softens weak compression seams before upscaling and limits sharpening on noisy or high-contrast areas. It uses larger H.264 packets on slow 4K video. Start with Off and compare against Adaptive on your own clips.
- **Temporal DLSS** estimates motion from decoded frames and resets its history after cuts. It remains experimental and defaults to off. If motion leaves trails, turn it off.
- **AMD FSR 1** uses WebGPU and reduces sharpening on isolated noise. The [AMD FSR SDK](https://gpuopen.com/amd-fsr-sdk/) requires a different native graphics backend for temporal upscaling. Decoded browser video lacks the renderer's depth and jitter data.
- **Playback stats** opens from the activity icon in the popup header. It shows the detected video size, displayed resolution, frame rates, picture lag, drops and fallbacks. Open **Technical report** for capture and transfer timings, or use **Copy JSON** when reporting a problem. The in-player badge also opens the full report.
- **Still showing the original?** Check Chrome’s site access, the source resolution, and playback speed. If 4K falls behind, try **Auto** or 1440p.
- **Helper missing?** Check the executable and DLL paths, then rerun the registration command for the extension ID in your current Chrome profile.

To remove the app, remove the extension in Chrome. If you registered the native helper for Chrome, remove its per-user registration:

```powershell
Remove-Item -LiteralPath 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.dlss_for_youtube.host'
```

## Measured performance

These are individual RTX 4060 Laptop GPU tests. Picture lag is measured against the source media clock with audio muted.

| Mode | Source → output | Displayed FPS | Median picture lag |
|---|---|---:|---:|
| Standalone WebGPU on a generic page, an iframe, and YouTube | 1080p23.976 → 1080p | 59.87–60.08 | ~58 ms |
| DLSS + WebGPU in fullscreen on the 4K monitor | 1080p23.976 → 4K | 59.90 | 117.4 ms |
| DLSS Super Resolution in fullscreen on the 4K monitor | 1080p60 → 4K | 59.56 | 91.6 ms |

The standalone sample was measured in 0.17.0. The fullscreen results come from earlier revisions. Performance depends on the source, GPU, driver, and browser load. [Full results and reproduction commands](VERIFICATION.md)

## Implementation and dependencies

DLSS runs NVIDIA NGX D3D11 `SuperSampling` on the local RTX GPU. Chrome Native Messaging starts the helper, and frame data travels through an authenticated connection to `127.0.0.1`. Standalone WebGPU reads decoded frames directly in Chrome and uses optical flow to interpolate them. The extension requests site access to detect video elements and draw processed frames inside the page. The release archives contain source and extension files. The build script fetches SDK dependencies separately. [Extension source](extension/) · [Windows helper](native/host.cpp) · [Release packaging](tools/package-release.ps1)

FSR 1.0 uses a WebGPU port of AMD's [v1.20210629 reference shaders](https://github.com/GPUOpen-Effects/FidelityFX-FSR/blob/master/ffx-fsr/ffx_fsr1.h) for EASU upscaling and RCAS sharpening of decoded SDR frames. Chrome must expose a hardware WebGPU adapter to the page. This release was tested on NVIDIA RTX hardware. The AMD MIT notice is included with the shader. [AMD reference implementation](https://github.com/GPUOpen-Effects/FidelityFX-FSR) · [WebGPU port](extension/fsr.js)

The native build pins NVIDIA DLSS SDK **310.9.16**, cpp-httplib, LZ4, and the NVENC headers. The per-frame input approach draws on the DLSS backend in `dlss5-video-player`. Project-wide licensing is pending. [Pinned dependencies](tools/fetch-deps.ps1) · [NVIDIA SDK license](https://github.com/NVIDIA/DLSS/blob/v310.9.16/LICENSE.txt) · [Reference implementation](https://github.com/2600th/dlss5-video-player/blob/c6bfdb3b2ecf8003b1d33b51b0da517459fafed0/src/DLSSBackend.cpp)

To generate the two release ZIPs and SHA-256 checksums from the current Git commit, run:

```powershell
.\tools\package-release.ps1
```

The assets are written to `build/release/v0.18.5/`. Pass `-Ref` with an existing tag or commit to package a specific revision. [GitHub release instructions](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
