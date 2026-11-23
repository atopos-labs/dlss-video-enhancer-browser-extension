async function proveFrame(video) {
  const metadata = await new Promise((resolve, reject) => {
    const callback = video.requestVideoFrameCallback((_, frame) => {
      clearTimeout(timer);
      resolve(frame);
    });
    const timer = setTimeout(() => {
      video.cancelVideoFrameCallback(callback);
      reject(new Error("No decoded frame in five seconds"));
    }, 5000);
  });
  const { width, height, mediaTime } = metadata;
  // Read inside a frame callback's microtask before returning to the event loop.
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(video, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height).data;
  let checksum = 2166136261;
  for (const byte of pixels) checksum = Math.imul(checksum ^ byte, 16777619);
  return { width, height, mediaTime, bytes: pixels.length, checksum: checksum >>> 0 };
}
