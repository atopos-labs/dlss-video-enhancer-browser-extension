// Compare both interpolation algorithms on the exact 4K DLSS endpoints before taking stills.
// Run after the timing sample so readbacks and the additional renderer cannot affect it.
export async function inspectMatchedInterpolation(candidate, seconds) {
  const gpuCanvas = new OffscreenCanvas(3840, 2160);
  const renderer = await FrameInterpolator.create(gpuCanvas, () => {});
  const baseFrames = new Map();
  const activeDecoder = session.decoder;
  const deliver = activeDecoder.deliver;
  const matches = new Map();
  const thumb = new OffscreenCanvas(64, 36);
  const thumbContext = thumb.getContext("2d", {willReadFrequently:true});
  const start = video.currentTime;
  let considered = 0;
  let error;
  let preceding;
  const referenceTimes = [90.90624981, 91.36487448, 92.54112643];

  activeDecoder.deliver = result => {
    const job = pending.get(result.id);
    if (job?.generation === generation && result.decodedFrame) {
      const before = preceding;
      preceding = {id:job.id, media:job.mediaTime};
      baseFrames.set(job.id, result.decodedFrame.clone());
      if (baseFrames.size > 10) {
        const oldest = baseFrames.keys().next().value;
        baseFrames.get(oldest).close();
        baseFrames.delete(oldest);
      }
      if (!candidate && before && job.mediaTime - before.media < 0.06) {
        const pts = referenceTimes.find(time => time > before.media && time < job.mediaTime);
        if (pts !== undefined) {
          inspect(undefined, pts, (pts - before.media) / (job.mediaTime - before.media), before.id, job.id);
        }
      }
    }
    deliver(result);
  };

  function thumbnail(frame) {
    thumbContext.drawImage(frame, 0, 0, 64, 36);
    return thumbContext.getImageData(0, 0, 64, 36).data;
  }

  function colorDistance(a, b) {
    let total = 0;
    for (let i = 0; i < a.length; i += 4) {
      total += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    }
    return total / (64 * 36 * 765);
  }

  function motionRegion(previous, next) {
    const a = thumbnail(previous), b = thumbnail(next);
    const blocks = new Float32Array(8 * 6);
    let total = 0, changed = 0;
    for (let y = 0; y < 36; y++) {
      for (let x = 0; x < 64; x++) {
        const i = 4 * (y * 64 + x);
        const delta = (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 765;
        blocks[Math.floor(y / 6) * 8 + Math.floor(x / 8)] += delta;
        total += delta;
        if (delta > 0.16) changed++;
      }
    }
    let peak = 0;
    for (let i = 1; i < blocks.length; i++) if (blocks[i] > blocks[peak]) peak = i;
    return {total:total / (64 * 36), changed:changed / (64 * 36), peak:blocks[peak] / 48,
      x:Math.min(3360, Math.max(0, (peak % 8) * 480)), y:Math.min(1890, Math.max(0, Math.floor(peak / 8) * 360 + 30))};
  }

  function still(previous, generated, next, region, pts, alpha) {
    const sheet = document.createElement("canvas");
    sheet.width = generated ? 1920 : 1440;
    sheet.height = 598;
    const view = sheet.getContext("2d", {alpha:false});
    view.fillStyle = "#0d0f14";
    view.fillRect(0, 0, sheet.width, sheet.height);
    const sources = generated ? [previous, gpuCanvas, generated, next] : [previous, gpuCanvas, next];
    const labels = generated ? ["Previous DLSS frame", "WebGPU", "FFmpeg optical flow", "Next DLSS frame"] :
      ["Previous DLSS frame", "WebGPU with overlay protection", "Next DLSS frame"];
    view.font = "18px sans-serif";
    view.fillStyle = "#fff";
    sources.forEach((source, i) => {
      const left = 480 * i;
      view.fillText(labels[i], left + 10, 23);
      view.drawImage(source, left, 32, 480, 270);
      view.drawImage(source, region.x, region.y, 480, 270, left, 312, 480, 270);
    });
    view.font = "12px sans-serif";
    view.fillText(`${pts.toFixed(3)} s · ${(100 * alpha).toFixed(0)}% between the two source frames · lower row at native output scale`, 10, 594);
    return sheet.toDataURL("image/png");
  }

  function inspect(frame, pts, alpha, fromId, toId) {
    if (error || alpha < 0.24 || alpha > 0.76 || pts < start || pts > start + seconds) return;
    const previous = baseFrames.get(fromId), next = baseFrames.get(toId);
    if (!previous || !next) return;
    try {
      const region = motionRegion(previous, next);
      considered++;
      const largeChange = region.total > 0.13 && region.changed > 0.35;
      const bucket = candidate ? (largeChange ? "cut" : `motion-${Math.floor((pts - start) / 1.5)}`) : String(pts);
      const score = largeChange ? region.total : region.peak;
      if (score <= (matches.get(bucket)?.score ?? 0.025)) return;
      renderer.remember(previous, fromId);
      if (!renderer.draw(next, fromId, toId, alpha)) return;
      const a = thumbnail(previous), b = thumbnail(next), webgpu = thumbnail(gpuCanvas);
      const ffmpeg = frame && thumbnail(frame);
      matches.set(bucket, {bucket, pts, alpha, score, ...region,
        webgpuEndpointDistance:Math.min(colorDistance(webgpu, a), colorDistance(webgpu, b)),
        ffmpegEndpointDistance:ffmpeg ? Math.min(colorDistance(ffmpeg, a), colorDistance(ffmpeg, b)) : undefined,
        image:still(previous, frame, next, region, pts, alpha)});
    } catch (failure) { error = failure.message; }
  }
  candidate?.setInspector(inspect);
  await new Promise(resolve => setTimeout(resolve, (seconds + 1) * 1000));
  candidate?.setInspector(undefined);
  activeDecoder.deliver = deliver;
  for (const frame of baseFrames.values()) frame.close();
  renderer.destroy();
  return {considered, error, samples:[...matches.values()].sort((a,b) => a.pts - b.pts)};
}
