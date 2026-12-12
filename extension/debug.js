// Shared by the toolbar popup and the in-player diagnostics panel.
function formatDebugReport(report) {
  const number = value => Number.isFinite(value) ? value.toFixed(1) : "—";
  const yesNo = value => value == null ? "—" : value ? "yes" : "no";
  const size = (width, height) => width && height ? width + " × " + height : "—";
  const detail = value => ["Off", "Standard", "Strong", "Adaptive"][value] ?? "—";
  const distribution = (label, data) => label.padEnd(16) + (data ?
    number(data.median).padStart(7) + number(data.p95).padStart(8) + String(data.samples).padStart(6) :
    "      —       —     0");
  return [
    report.status,
    "Source     " + size(report.videoWidth, report.videoHeight),
    "Target     " + size(report.outputWidth, report.outputHeight),
    ...(report.dlssEnabled && report.outputChoice === autoOutput ? ["Auto downshifts   " + report.autoDownshifts] : []),
    "Picture    " + (report.processedVisible ? report.fsrEnabled ? "FSR 1" : report.dlssEnabled ? "DLSS" : "Frame generation" : "Original"),
    ...(report.fsrEnabled ? ["FSR 1.0    WebGPU · AMD reference v" + fsrReferenceVersion] :
      report.dlssEnabled ? ["DLSS SDK   " + dlssSdkVersion] : []),
    "Extension  " + report.extensionVersion,
    "Transport  " + (report.helperReady ? report.streaming ? "H.264 hardware stream" : "Lossless NV12" : "—"),
    "NVENC mode " + (report.asyncNvenc == null ? "—" : report.asyncNvenc ? "Asynchronous" : "Synchronous"),
    "",
    "PLAYBACK",
    "FPS  source / recent / average   " + [report.sourceFps, report.recentFps, report.deliveredFps].map(number).join(" / "),
    ...(report.generationEnabled ? ["Frame generation   " + report.generationStatus,
      "Output FPS recent / average   " + [report.recentOutputFps, report.outputFps].map(number).join(" / "),
      "Generated frames   " + report.generatedFrames] : []),
    "Playing / comparison   " + yesNo(report.playing) + " / " + yesNo(report.compare),
    "Measurement window   " + number(report.seconds) + " s",
    "Browser frames / dropped   " + (report.browserFrames ?? "—") + " / " + (report.browserDrops ?? "—"),
    "Eligible / submitted   " + report.eligible + " / " + report.submitted,
    "Timely / displayed   " + report.timely + " / " + report.delivered,
    "Last frame ID / media time   " + (report.lastFrameId ?? "—") + " / " + number(report.lastFrameTime) + " s",
    "Skips  startup / capture busy   " + report.startupSkips + " / " + report.busyDrops,
    "Drops  capture deadline / stale   " + report.captureDeadlineDrops + " / " + report.staleDrops,
    "Helper drops   " + report.helperDrops + "  (GPU busy " + report.gpuBusyDrops + ", superseded " + report.supersededDrops + ")",
    "In flight / peak   " + report.inFlight + " / " + report.peakInFlight,
    "Upload limit   " + (report.inFlightLimit ?? "—"),
    "Queued for decode / display   " + report.waitingForDecode + " / " + report.queuedForDisplay,
    "Transport drops   " + report.transportDrops,
    "Stale drops deadline / dependency / order   " + report.displayDeadlineDrops + " / " + report.dependencyDrops + " / " + report.presentationOrderDrops,
    "Playout delay   " + number(report.streamDelayMs) + " ms",
    "",
    "TIMINGS (ms)     median     p95     n",
    distribution("Capture", report.captureMs),
    distribution("Transfer", report.transportMs),
    distribution("Upload IPC", report.uploadIpcMs),
    distribution("HTTP loopback", report.loopbackMs),
    distribution("Reply IPC", report.replyIpcMs),
    distribution("Decode", report.decodeMs),
    distribution("Helper queue", report.helperQueueMs),
    distribution("Native helper", report.nativeMs),
    distribution("Canvas draw", report.drawMs),
    distribution("Between draws", report.presentationGapMs),
    distribution("Capture to draw", report.latencyMs),
    distribution("Media clock lag", report.mediaClockLagMs),
    ...(report.generationEnabled ? [distribution("Output clock lag", report.outputLagMs)] : []),
    distribution("Payload (MiB)", report.wireMiB),
    "",
    "PROCESSING",
    "Inter-frame encoding / QP   " + yesNo(report.interframe) + " / " + (report.qp ?? "—"),
    "Detail  selected / shown   " + detail(report.detailBoost) + " / " + (report.processedVisible ? detail(report.shownDetail) : "—"),
    "Adaptive detail supported   " + yesNo(report.maxDetailLevel >= 3),
    "DLSS preset hint   " + (report.dlssEnabled ? report.presetHint || (report.dlss45 ? "Pending" : "Auto") : "—"),
    "Temporal  selected / supported   " + yesNo(report.temporal) + " / " + yesNo(report.temporalSupported),
    "Last frame history   " + (report.shownHistory ?? "—"),
    "History reused / reset   " + report.historyFrames + " / " + report.historyResets,
    "Waiting for timing   " + yesNo(report.waitingForTiming),
    "Recovering on original   " + yesNo(report.keepOriginal),
    "Fallbacks / recoveries / aborted handoffs   " + report.fallbacks + " / " + report.recoveries + " / " + report.abortedHandoffs,
    ...(report.lastFallbackReason ? ["Last fallback   " + report.lastFallbackReason] : []),
    ...(report.streamFailure ? ["Stream error   " + report.streamFailure] : [])
  ].join("\n");
}
