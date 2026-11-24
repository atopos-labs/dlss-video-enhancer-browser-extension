# DLSS for YouTube

Upscale YouTube videos in the original Chrome player with **NVIDIA DLSS Super Resolution**. A Manifest V3 extension reads decoded frames and sends them to a local Windows helper running on an RTX GPU. YouTube keeps playing the audio and providing captions, seeking and fullscreen. A draggable divider lets you compare the same frame before and after upscaling.

## Build and install

You need Windows x64, an NVIDIA RTX GPU with an up-to-date driver, Google Chrome, Git, and Visual Studio 2022 or newer with the **Desktop development with C++** workload and a Windows SDK. Node.js and FFmpeg are optional tools for running the verification suite.

1. Clone or download this repository to a directory you plan to keep. Open PowerShell at the repository root and build the helper.

   ```powershell
   .\tools\fetch-deps.ps1
   cmd.exe /d /c tools\build.cmd
   ```

   The build places `dlss-host.exe` and `nvngx_dlss.dll` together in `build\`. Leave these files together.

2. In the Chrome profile you use for YouTube, open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**. Select the repository’s **`extension`** directory. Copy the 32-character ID shown on the **DLSS for YouTube** card.

3. Register the helper for that ID. Run this from the same PowerShell window and paste the ID when prompted.

   ```powershell
   .\tools\install-native.ps1 -ExtensionId (Read-Host 'Chrome extension ID')
   ```

   Registration applies to the current Windows user. Chrome starts the helper automatically when an eligible video plays.

4. Open a YouTube watch page, or refresh one that was already open. In the extension popup, check **Enable DLSS Super Resolution** and choose an **Output resolution**. To try it, select 720p in YouTube’s quality menu and **2K (1440p)** in the extension. When the popup reports **DLSS Super Resolution active**, turn on **Compare original and DLSS** and drag the divider.

## Supported video

The extension handles one active tab and one RTX GPU. Input must be standard 16:9 SDR video in NV12 or I420 at normal playback speed. Supported YouTube quality tiers are **144p, 240p, 360p, 480p, 720p, 1080p and 1440p**.

| Output setting | Output size | Eligible input tiers |
|---|---|---|
| Full HD (1080p) | 1920 × 1080 | 144p through 720p |
| 2K (1440p) | 2560 × 1440 | 144p through 1080p |
| 1800p | 3200 × 1800 | 144p through 1440p |
| 4K (2160p), default | 3840 × 2160 | 144p through 1440p |
| Auto (up to 4K) | Starts at 3840 × 2160 | 144p through 1440p |

Choose **Auto (up to 4K)** to prioritize steady playback. If DLSS displays fewer than 94% of source frames over about four seconds of playback, Auto tries 1440p for sources up to 1080p and 1800p for 1440p sources. It can go down to 1080p for lower-resolution sources. Auto keeps the lower target for the current video when the source size allows it. The debug report shows the current target and downshift count.

At 4K output, a 1080p source uses DLSS **Performance** mode and a 1440p source uses **Quality** mode. YouTube can switch source resolution during playback. If a video already meets the target, contains HDR or protected content, or Chrome blocks access to decoded frames, the player shows the original. Ads also play normally.

## Playback controls

- **Compare with original** puts the original on the left and the processed picture on the right. Drag the divider or focus it and use the arrow keys. For DLSS stills, pause and select **2× zoom** to inspect fine detail.
- **Detail boost** applies optional sharpening after DLSS. **Standard** and **Strong** increase edge contrast. Choose **Off** to compare the base reconstruction.
- **Temporal DLSS (experimental)** estimates motion between decoded frames and reuses frame history. It defaults to off because it reduced fidelity in the project’s moving-reference test.
- **Frame generation (60 FPS)** targets 60 FPS for SDR video below 30 FPS and is off by default. With DLSS disabled, it uses Chrome WebGPU to interpolate directly from decoded frames at the source resolution. This mode works without installing the RTX helper. With DLSS enabled, it interpolates between the upscaled frames from the H.264 hardware stream. Both modes require hardware WebGPU, keep the original side of the comparison at source cadence, and buffer adjacent pictures while YouTube plays its original audio.

## Debug stats

Click the green **DLSS** badge in the top-right corner of the video to open the live report, including in fullscreen. The badge appears when a processed frame is visible. If playback falls back to the original, the green indicator disappears and an open report switches to **Picture Original**. You can also open **Debug stats** in the extension popup while the original is playing.

When the processed picture expires, playback returns to the original. DLSS retries automatically once frames arrive consistently again. The player briefly holds one original picture during the switch and waits for a processed frame at the same timestamp or later. The **Recovering on original** field identifies this state.

| Report field | How to read it |
|---|---|
| FPS · source / recent / average | Compare the decoded source cadence with processed frames drawn over the last five seconds. Average FPS covers the full measurement window. |
| Browser frames / dropped | Chrome’s counters for the source video. The capture, stale and helper drop counters track where the extension skips work. |
| Capture / transfer / decode / helper queue / native helper | Compare the time spent capturing source frames, moving packets, decoding H.264, waiting for the helper and processing frames. Each row shows the median, 95th percentile and sample count. |
| Media clock lag | How far the processed frame’s timestamp trails YouTube’s playback clock when the extension draws it. |
| Output FPS / generated frames | When generation is enabled, the total draw rate and the number of intermediate pictures drawn. Hard cuts can hold an endpoint to avoid blending two scenes. |

Click the badge again to close the report, or press **Escape** while the badge or report has focus. To share a playback problem, reproduce it and select **Debug stats → Copy stats as JSON** in the extension popup. Include the snapshot, GPU model and whether the video was fullscreen in your issue.

For 4K hardware streaming, **NVENC mode** confirms whether the visible frame came from the asynchronous encoder. **Startup** skips count frames held back while initializing the helper. **Capture deadline** counts frames that were already too old to send after capture. **Transport drops** counts missed loopback responses. The timing report separates cross-process messaging, local HTTP and decoding.

## Measured performance

On an **RTX 4060 Laptop GPU**, version 0.13.0 passed 12 source-to-output combinations on a public YouTube video and on local moving test patterns. Earlier tests on the same GPU measured sustained 4K playback over 20–30 seconds.

| Source → output | Test conditions | Processed FPS | Median picture lag |
|---|---|---:|---:|
| 1080p23.976 → 4K | v0.12.1, fullscreen on a 4K 60 Hz monitor, divider on, 20 s | 23.99 | 72.5 ms |
| 1080p60 → 4K | v0.12.0, headless Chrome, divider on, two 30 s runs | 57.22 and 59.22 | 51 and 55 ms |
| 1080p23.976 → 4K | v0.14.8, fullscreen on external 4K monitor, divider on, 25 s | 23.98 | 77.9 ms |
| 1080p60 → 4K | v0.14.8, fullscreen on external 4K monitor, divider on, 24 s | 59.56 | 91.6 ms |
| 1080p23.976 → 4K with frame generation | v0.15.0, YouTube fullscreen on external 4K monitor, divider on, 24 s | 59.68 | 145.8 ms |

FPS counts pictures drawn by Chrome. Super Resolution follows the source frame rate. Frame generation adds intermediate pictures between those frames. The measurements cover individual clips and hardware configurations. [Full verification report and reproduction commands](VERIFICATION.md)

## How it works

The extension captures source frames with `requestVideoFrameCallback` and WebCodecs. Chrome Native Messaging starts the helper and establishes an authenticated connection. Binary frames travel over a loopback port on the same machine. The helper evaluates NVIDIA NGX D3D11 `SuperSampling` and can use NVENC to send the result back as H.264. Chrome decodes the result into an in-page canvas. Queue limits and timestamp checks let playback discard stale work after a seek or source change.

The build pins NVIDIA’s DLSS SDK **310.9.16** and fetches third-party dependencies at build time. The per-frame video input approach draws on the DLSS backend in `dlss5-video-player`. [Extension source](extension/) · [Native helper](native/host.cpp) · [Dependency versions](tools/fetch-deps.ps1) · [NVIDIA SDK and license](https://github.com/NVIDIA/DLSS/tree/v310.9.16) · [Reference implementation](https://github.com/2600th/dlss5-video-player/blob/c6bfdb3b2ecf8003b1d33b51b0da517459fafed0/src/DLSSBackend.cpp)

## Troubleshooting and removal

- **Chrome cannot find the native host.** Check that `build\dlss-host.exe` exists, then rerun the registration command with the ID shown in your Chrome profile. Repeat registration if you move the repository.
- **The popup keeps showing the original.** Check the source quality in YouTube, choose a higher output in the extension, and use normal playback speed. If another tab holds the helper, close that tab or stop its DLSS session. If frames arrive late at 4K, try 1440p and compare the displayed FPS and picture lag.
- **After updating the repository**, turn off DLSS before rebuilding, repeat the dependency and build commands, click **Reload** on the extension card, refresh the YouTube page and enable DLSS again.
- **To uninstall**, remove the extension from Chrome and delete the helper’s per-user registration in PowerShell.

  ```powershell
  Remove-Item -LiteralPath 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.dlss_for_youtube.host'
  ```
