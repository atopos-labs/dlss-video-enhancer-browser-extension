# DLSS for YouTube

A Chrome Manifest V3 extension and Windows x64 Native Messaging host. The host evaluates NVIDIA NGX DLSS Super Resolution on decoded SDR video at its source resolution and returns frames at the selected output resolution. The original YouTube player controls playback, audio and captions.

The helper serves one tab and one RTX GPU. It accepts standard 16:9 streams at 144p, 240p, 360p, 480p, 720p, 1080p and 1440p, in NV12 or I420 at normal playback speed. Select the desired output in the popup. YouTube can change source tiers automatically. The original plays while DLSS starts, when the source meets or exceeds the selected output, or when the stream is ineligible. Hardware streaming follows the source cadence up to 60 FPS. Lossless transport samples at up to 30 FPS.

| Popup option | Output pixels | Eligible source heights |
|---|---:|---|
| Full HD (1080p) | 1920×1080 | 144p through 720p |
| 2K (1440p) | 2560×1440 | 144p through 1080p |
| 1800p | 3200×1800 | 144p through 1440p |
| 4K (2160p) | 3840×2160 | 144p through 1440p |

For 4K output, 1080p input requests DLSS Performance mode and 1440p input requests Quality mode. The helper selects the mode from the actual input and target dimensions. A 256×144 source enlarged to 2560×1440 is a 10× enlargement on each axis and retains limited source detail.

The output setting persists and defaults to 4K. During startup and resolution changes the original picture stays visible while one frame initializes the GPU. In muted Chrome on an RTX 4060 Laptop GPU, the 4K comparison displayed 57.2 and 59.2 FPS in two 30-second runs of a 60 FPS YouTube video. See the verification report for startup and picture lag.

During playback, the popup reports displayed FPS against the estimated source cadence, along with picture lag and median transfer and helper times. Transfer includes browser copying and loopback I/O. The helper time includes native upload, DLSS and output preparation. A late frame is dropped while a recent processed picture remains valid. If delivery stays too slow, the player returns to the original and waits for timely frames before showing DLSS again.

When NVENC and WebCodecs are available, the helper hardware-encodes DLSS textures as H.264 without reading raw output pixels back to CPU memory. At 4K, the stream uses predicted frames with one reference and a keyframe at least every 30 encoded frames. Chrome accepts dependency packets in order and requests a fresh keyframe when a reference is missing. Independent H.264 frames remain available if inter-frame decoding stalls. Chrome keeps up to six requests in flight and adjusts its presentation buffer to recent frame arrival times. Paused comparison and the fallback transport use lossless NV12, with LZ4 compression when it saves enough bytes. Audio still uses YouTube’s own playback clock. [NVIDIA NVENC](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvenc-video-encoder-api-prog-guide/index.html) · [WebCodecs H.264](https://www.w3.org/TR/webcodecs-avc-codec-registration/) · [LZ4](https://github.com/lz4/lz4/tree/v1.10.0)

Enable **Compare original and DLSS** in the popup to put the original picture on the left and DLSS on the right. Drag the divider, or focus its handle and use the arrow keys. The two sides use the same decoded frame. Pause and select **2× zoom** in the player to magnify the same center crop on both sides. Playback resumes at the normal size.

For 4K video around 24–30 FPS, the helper uses lighter H.264 compression (QP 16) once Chrome measures the cadence. Faster sources use QP 19 to limit transfer time. Both settings encode the output of the same DLSS model.

**Detail boost** applies luma sharpening after DLSS. Choose **Standard** for a mild effect or **Strong** for more edge contrast. The processed side is labeled with the applied setting. The verification report shows the measured effect on fidelity.

**Temporal DLSS (experimental)** retains NVIDIA NGX history and estimates motion from consecutive decoded frames on the GPU. It clears history after seeking, changes to the video or output resolution, large timestamp gaps, and detected cuts. The popup reports how many displayed frames used history. If you pause with comparison enabled, it reports whether the still used history. This option defaults to off because our moving-reference test produced worse fidelity than per-frame DLSS.

## Build and install

Requires Windows x64, current NVIDIA RTX drivers, Chrome with WebCodecs, Visual Studio 2022 or newer with the x64 C++ build tools and Windows SDK, and Git. FFmpeg and Node.js 22+ are needed for the verification commands.

Run these commands from the workspace root in PowerShell.

```powershell
.\tools\fetch-deps.ps1
cmd.exe /d /c tools\build.cmd
```

1. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select the `extension` directory.
2. Copy its 32-character extension ID. Register the executable for that exact ID.

   ```powershell
   .\tools\install-native.ps1 -ExtensionId YOUR_EXTENSION_ID
   ```

3. Open or reload a YouTube watch page and tick **Enable DLSS Super Resolution** in the toolbar popup. Choose **2K (1440p)** to upscale an eligible source up through 1080p. Chrome starts the helper when an eligible video plays.

For an existing installation, turn off the checkbox before rebuilding the helper. Reload the unpacked extension on `chrome://extensions`, refresh the YouTube tab, and turn the checkbox back on. The registration still applies at the same workspace path.

Keep the executable and the staged `nvngx_dlss.dll` together in `build`. Run the registration script again after moving the directory or loading the extension from a new path. The script writes one per-user Chrome Native Messaging registration and requires no admin rights. Disabling the extension checkbox closes its current native session. To uninstall, remove the unpacked extension in Chrome and delete its registration with the command below.

```powershell
Remove-Item -LiteralPath 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.dlss_for_youtube.host'
```

## Reproduce the checks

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
node tools/chrome-test.mjs 'https://www.youtube.com/watch?v=sPyd8I220GI&t=30' monitor 15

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

## Implementation

- `requestVideoFrameCallback` supplies dimensions and media timestamps. The access probe checks an original-resolution canvas read. The live path uses WebCodecs `VideoFrame.copyTo()` to get tightly packed 4:2:0 planes.
- Native Messaging manages the process lifetime and delivers a per-process 256-bit bearer token. Frame bodies travel over HTTP on an ephemeral IPv4 loopback port. The host checks the extension origin, Host header, token, frame size and format. The extension’s cross-origin bridge iframe uses a transferable `MessagePort` to receive the private session details and binary frames. [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) · [WebCodecs](https://www.w3.org/TR/webcodecs/)
- The host uses NGX feature `SuperSampling` and recreates it when the requested output changes. Its per-frame input uses stationary motion vectors, uniform depth and zero jitter, with temporal history reset on each invocation. This adapts the reference player’s per-frame input policy to NVIDIA’s D3D11 interface. The GPU shaders convert and pack pixel formats. Video has no renderer motion/depth buffers, so output quality may vary with content. [NVIDIA DLSS SDK](https://github.com/NVIDIA/DLSS) · [Reference player’s MIT-licensed DLSS backend](https://github.com/2600th/dlss5-video-player/blob/c6bfdb3b2ecf8003b1d33b51b0da517459fafed0/src/DLSSBackend.cpp)
- The browser bounds requests and discards stale work. Seeks, video changes and resize events invalidate old results. The in-page canvas starts hidden and returns to hidden on interruptions or stale output. Windows builds use NVIDIA’s SDK under its own license and the MIT-licensed cpp-httplib header, both fetched by the pinned dependency script. [NVIDIA license](https://github.com/NVIDIA/DLSS/blob/9981c6350dc58c0ce21f024fd65e31e851c31689/LICENSE.txt) · [cpp-httplib license](https://github.com/yhirose/cpp-httplib/blob/v0.20.0/LICENSE)

See [VERIFICATION.md](VERIFICATION.md) for the measured result.
