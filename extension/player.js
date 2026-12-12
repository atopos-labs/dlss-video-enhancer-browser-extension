
const maxFrameAge = 85;
const maxRawCaptureTime = 42;
const streamingCaptureHeadroom = 65;
const filmCaptureHeadroom = 48;
const maxPictureGap = 150;
const maxWarmupGap = 110;
const minWarmupFrames = 6;
const minWarmupTime = 250;
const filmRecoveryTime = 125;
const rateWindow = 5000;
const initialStreamDelay = 95;
const minStreamDelay = 42;
const slowStreamDelayLimit = 75;
const min4kStreamDelay = 75;
const max4kStreamDelay = 95;
const max4kFilmStreamDelay = 135;
const filmLateArrivalAllowance = 65;
const max4kFilmHoldAge = 265;
const presentationSlack = 17;
const streamQueueLimit = 8;
const fast4kDecodeAllowance = 2;
const transportFailureLimit = 3;
const generationTarget = 60;
const generationPeriod = 1000 / generationTarget;
const generationActiveStatus = "WebGPU frame generation active";
const fsrActiveStatus = "AMD FSR 1 upscaling active";
const dlssActiveStatus = "DLSS Super Resolution active";
const timingFallbackStatus = "Showing the original while DLSS catches up.";
const originalPlaybackStatus = "Showing the original while DLSS recovers.";
const initialRecoveryDelay = 650;
const maxRecoveryDelay = 10000;
const youtubeSite = ["www.youtube.com", "m.youtube.com", "www.youtube-nocookie.com"].includes(location.hostname);
let inputWidth = 0, inputHeight = 0;
let planeLayouts;
const waitingForSource = "Waiting for 144p–1440p widescreen SDR at normal speed.";
let output = defaultOutput;
let outputChoice = defaultOutput;
const autoOutputTiers = ["2160p", "1440p", "1080p"];
const autoOutputTiersFor1440p = ["2160p", "1800p"];
const autoSampleSeconds = 4;
const autoMinDelivery = 0.94;
let autoSample;
let autoDownshifts = 0;
const overlay = document.createElement("div");
overlay.className = "dlss-overlay";
overlay.hidden = true;
const original = document.createElement("canvas");
original.hidden = true;
const originalDisplay = original.getContext("2d", { alpha: false });
const canvas = document.createElement("canvas");
canvas.width = outputProfiles.get(output).width;
canvas.height = outputProfiles.get(output).height;
const display = canvas.getContext("2d", { alpha: false });
const fsrCanvas = document.createElement("canvas");
fsrCanvas.hidden = true;
const generatedCanvas = document.createElement("canvas");
generatedCanvas.hidden = true;
const processedLayer = document.createElement("div");
processedLayer.className = "dlss-processed";
processedLayer.append(canvas, fsrCanvas, generatedCanvas);
const comparison = document.createElement("div");
comparison.className = "dlss-compare";
comparison.hidden = true;
const handle = document.createElement("div");
handle.className = "dlss-compare-handle";
handle.tabIndex = 0;
handle.setAttribute("role", "slider");
handle.setAttribute("aria-label", "Original and generated comparison divider");
handle.setAttribute("aria-valuemin", "0");
handle.setAttribute("aria-valuemax", "100");
handle.textContent = "‹ ›";
for (const text of ["Original", "DLSS"]) {
  const label = document.createElement("span");
  label.className = "dlss-compare-label";
  label.textContent = text;
  comparison.append(label);
}
const processedLabel = comparison.lastElementChild;
comparison.append(handle);
const zoom = document.createElement("button");
zoom.type = "button";
zoom.className = "dlss-compare-zoom";
zoom.hidden = true;
zoom.textContent = "2× zoom";
zoom.setAttribute("aria-pressed", "false");
comparison.append(zoom);
const debugHud = document.createElement("div");
debugHud.className = "dlss-debug-hud";
const badge = document.createElement("button");
badge.hidden = true;
badge.type = "button";
badge.className = "dlss-active-badge";
badge.textContent = "DLSS";
badge.title = "DLSS active · Debug stats";
badge.setAttribute("aria-label", "DLSS active, debug stats");
badge.setAttribute("aria-expanded", "false");
const debugPanel = document.createElement("pre");
debugPanel.className = "dlss-debug-panel";
debugPanel.id = "dlss-playback-stats";
debugPanel.tabIndex = 0;
debugPanel.hidden = true;
debugPanel.setAttribute("aria-label", "DLSS debug stats");
badge.setAttribute("aria-controls", debugPanel.id);
overlay.append(original, processedLayer, comparison);
debugHud.append(badge, debugPanel);

let debugTimer;
function updateBadge(active) {
  if (debugHud.hasAttribute("data-active") !== active) {
    debugHud.toggleAttribute("data-active", active);
    badge.textContent = active ? enabled ? upscalerName() : "Frame gen" : "Close stats";
    badge.title = active ? activeStatus() + " · Debug stats" : "Close debug stats";
    badge.setAttribute("aria-label", badge.title);
  }
  badge.hidden = !active && debugPanel.hidden;
}
function setDebugOpen(open) {
  clearInterval(debugTimer);
  debugPanel.hidden = !open;
  badge.setAttribute("aria-expanded", String(open));
  updateBadge(!!lastShown && !overlay.hidden);
  if (open) {
    const refresh = () => { debugPanel.textContent = formatDebugReport(debugSnapshot()); };
    refresh();
    debugTimer = setInterval(refresh, 1000);
  }
}
badge.addEventListener("click", event => {
  event.stopPropagation();
  setDebugOpen(debugPanel.hidden);
});
for (const control of [badge, debugPanel]) {
  for (const event of ["pointerdown", "mousedown", "dblclick", "keyup"]) {
    control.addEventListener(event, e => e.stopPropagation());
  }
  control.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Escape" && !debugPanel.hidden) {
      event.preventDefault();
      setDebugOpen(false);
      badge.focus({preventScroll:true});
    }
  });
}
debugPanel.addEventListener("click", event => event.stopPropagation());

function setZoom(value) {
  overlay.classList.toggle("dlss-zoom", value);
  zoom.setAttribute("aria-pressed", String(value));
}

zoom.addEventListener("click", event => {
  event.stopPropagation();
  setZoom(!overlay.classList.contains("dlss-zoom"));
});
zoom.addEventListener("dblclick", event => event.stopPropagation());

let split = 50;
function setSplit(value) {
  split = Math.round(Math.max(0, Math.min(100, value)));
  overlay.style.setProperty("--dlss-split", split + "%");
  handle.setAttribute("aria-valuenow", split);
  handle.setAttribute("aria-valuetext", split + "% original, " + (100 - split) + "% " + (enabled ? upscalerName() : "frame generation"));
}

function dragSplit(event) {
  const rect = overlay.getBoundingClientRect();
  if (rect.width) setSplit((event.clientX - rect.left) / rect.width * 100);
}

handle.addEventListener("pointerdown", event => {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  handle.focus({ preventScroll: true });
  handle.setPointerCapture(event.pointerId);
  dragSplit(event);
});
handle.addEventListener("pointermove", event => {
  if (handle.hasPointerCapture(event.pointerId)) dragSplit(event);
});
handle.addEventListener("click", event => event.stopPropagation());
handle.addEventListener("dblclick", event => event.stopPropagation());
handle.addEventListener("keydown", event => {
  const positions = { ArrowLeft: split - 2, ArrowRight: split + 2, Home: 0, End: 100 };
  if (!Object.hasOwn(positions, event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  setSplit(positions[event.key]);
});

let enabled = false;
let upscaler = "dlss";
let fsrRenderer, fsrInit, fsrError;
function fsrEnabled() { return enabled && upscaler === "fsr"; }
function upscalerName() { return upscaler === "fsr" ? "FSR 1" : "DLSS"; }
function activeStatus() { return !enabled ? generationActiveStatus : fsrEnabled() ? fsrActiveStatus : dlssActiveStatus; }
let compare = false;
let temporal = false;
let dlss45 = false;
let generationEnabled = false;
let generationRenderer;
let generationInit;
let generationError;
let generationRetryAt = 0;
let generationRetryDelay = 2000;
let generationFailures = 0;
let generationInterval;
let nextGenerationTick;
let generatedMedia;
let generatedClock;
let detailBoost = 0;
let video;
let key;
let callback;
let watcher;
let playerPort;
let playerPortRetryAt = 0;
let nextVideoScan = 0;
let session;
const pending = new Map();
const presentationQueue = [];
let presentationTick;
let filmDeadline;
let streamDelay = initialStreamDelay;
const arrivalLags = [];
let delaySamples = 0;
let slowSource;
const sourceIntervals = [];
let previousSourceFrame;
let nextFrameId = 0;
let copying = 0;
let generation = 0;
let historyGeneration = 0;
let lastCaptureTime = -Infinity;
let lastShown;
let lastTimelyFrame = 0;
let warmupStarted = 0;
let timelyStreak = 0;
let keepOriginal = false;
let recoveryAfter = 0;
let recoveryDelay = initialRecoveryDelay;
let recoveryReadyAt;
let recoveryHold;
let lastFallbackReason;
let blocked = false;
let retryAfter = 0;
let status = "Disabled";
let streamFailure;
let stats;
const mediaEvents = ["seeking", "seeked", "loadstart", "emptied", "resize", "encrypted", "pause", "play", "ratechange"];
setSplit(split);

function clearStats() {
  autoSample = undefined;
  lastFallbackReason = undefined;
  stats = { since: performance.now(), eligible: 0, submitted: 0, busyDrops: 0, staleDrops: 0,
    dependencyDrops: 0, displayDeadlineDrops: 0, presentationOrderDrops: 0,
    startupSkips: 0, captureDeadlineDrops: 0, fallbacks: 0, recoveries: 0, abortedHandoffs: 0,
    helperDrops: 0, gpuBusyDrops: 0, supersededDrops: 0, transportDrops: 0, peakInFlight: 0, timely: 0, delivered: 0, presentationTimes: [], historyFrames: 0, historyResets: 0,
    latency: [], sync: [], native: [], capture: [], transport: [], decode: [], helperQueue: [], draw: [], wireMiB: [],
    uploadIpc: [], loopback: [], replyIpc: [],
    presentationGaps: [], lastPresentation: undefined, generated: 0, outputTimes: [], outputLag: [] };
}
clearStats();

function summary(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

function record(values, value) {
  if (!Number.isFinite(value)) return;
  if (values.length === 300) values.shift();
  values.push(Math.round(value * 10) / 10);
}

function trimPresentationTimes(now) {
  while (stats.presentationTimes.length && now - stats.presentationTimes[0] > rateWindow) {
    stats.presentationTimes.shift();
  }
  while (stats.outputTimes.length && now - stats.outputTimes[0] > rateWindow) stats.outputTimes.shift();
}

function metrics() {
  const now = performance.now();
  trimPresentationTimes(now);
  const seconds = (now - stats.since) / 1000;
  const recentWindow = Math.min(rateWindow / 1000, Math.max(seconds, 1));
  const sourceFps = sourceIntervals.length >= 6 ? 1000 / summary(sourceIntervals).median : null;
  return {
    status, hasVideo:!!video, processedVisible:!!lastShown && overlay.isConnected && !overlay.hidden,
    dlssEnabled: enabled && !fsrEnabled(), fsrEnabled: fsrEnabled(), output, outputChoice, autoDownshifts, inputWidth, inputHeight, compare, seconds, eligible: stats.eligible,
    submitted: stats.submitted, busyDrops: stats.busyDrops,
    staleDrops: stats.staleDrops, dependencyDrops: stats.dependencyDrops, displayDeadlineDrops: stats.displayDeadlineDrops,
    presentationOrderDrops: stats.presentationOrderDrops, timely: stats.timely, delivered: stats.delivered,
    startupSkips: stats.startupSkips, captureDeadlineDrops: stats.captureDeadlineDrops,
    fallbacks: stats.fallbacks, recoveries: stats.recoveries, abortedHandoffs: stats.abortedHandoffs, lastFallbackReason,
    waitingForTiming: status === timingFallbackStatus || keepOriginal, keepOriginal, streaming: session?.streaming === true,
    interframe: lastShown?.interframe === true, streamFailure,
    temporal, temporalSupported: session?.temporal, shownHistory: lastShown?.history,
    dlss45, dlss45Supported: session?.dlss45, presetHint: lastShown?.presetHint,
    detailBoost, maxDetailLevel: session?.maxDetailLevel, shownDetail: lastShown?.detail || 0,
    historyFrames: stats.historyFrames, historyResets: stats.historyResets,
    helperDrops: stats.helperDrops, gpuBusyDrops: stats.gpuBusyDrops, supersededDrops: stats.supersededDrops,
    transportDrops: stats.transportDrops,
    qp: lastShown?.qp, asyncNvenc: lastShown?.asyncNvenc, peakInFlight: stats.peakInFlight,
    deliveredFps: stats.delivered / seconds,
    recentFps: stats.presentationTimes.length / recentWindow,
    sourceFps, streamDelayMs: session?.streaming || generationLookahead() ? Math.round(playoutDelay()) : null,
    generationEnabled, generationStatus: generationStatus(), generatedFrames: stats.generated,
    outputFps: (stats.generated + stats.delivered) / seconds,
    recentOutputFps: (generationEnabled ? stats.outputTimes.length : stats.presentationTimes.length) / recentWindow,
    outputLagMs: summary(stats.outputLag),
    playing: Boolean(video && !video.paused && !video.seeking && !document.hidden),
    latencyMs: summary(stats.latency), mediaClockLagMs: summary(stats.sync),
    nativeMs: summary(stats.native), captureMs: summary(stats.capture),
    transportMs: summary(stats.transport), decodeMs: summary(stats.decode), helperQueueMs: summary(stats.helperQueue),
    uploadIpcMs: summary(stats.uploadIpc), loopbackMs: summary(stats.loopback), replyIpcMs: summary(stats.replyIpc),
    drawMs: summary(stats.draw), wireMiB: summary(stats.wireMiB), presentationGapMs: summary(stats.presentationGaps)
  };
}

function resetWarmup() {
  lastTimelyFrame = 0;
  warmupStarted = 0;
  timelyStreak = 0;
}

function debugSnapshot() {
  const source = video ?? document.querySelector("video");
  const quality = source?.getVideoPlaybackQuality();
  let waitingForDecode = 0;
  for (const job of pending.values()) if (job.packetReceived !== undefined) waitingForDecode++;
  return { ...metrics(),
    extensionVersion:chrome.runtime.getManifest().version, lastFrameId:lastShown?.id, lastFrameTime:lastShown?.media,
    playing:!!source && !source.paused && !source.seeking && !document.hidden,
    videoWidth:source?.videoWidth, videoHeight:source?.videoHeight,
    outputWidth:enabled ? canvas.width : generationEnabled ? inputWidth : undefined,
    outputHeight:enabled ? canvas.height : generationEnabled ? inputHeight : undefined,
    browserFrames:quality?.totalVideoFrames, browserDrops:quality?.droppedVideoFrames, helperReady:session?.ready === true,
    inFlight:pending.size, inFlightLimit:session?.inFlightLimit, waitingForDecode, queuedForDisplay:presentationQueue.length };
}

function finishRecoveryHold() {
  if (!recoveryHold) return;
  clearTimeout(recoveryHold.timer);
  recoveryHold = undefined;
  overlay.classList.toggle("dlss-recovery-hold", false);
  original.hidden = !compare;
}

function restore() {
  if (!overlay.hidden) updateBadge(false);
  overlay.hidden = true;
  finishRecoveryHold();
  drainPresentationQueue();
  recoveryReadyAt = undefined;
  lastShown = undefined;
  resetInterpolation();
  filmDeadline = undefined;
  resetWarmup();
  if ([dlssActiveStatus, fsrActiveStatus, generationActiveStatus].includes(status)) status = "Showing the original.";
}

function displayedFrameExpired(now, grace = 0) {
  // A frame that arrived late may still bridge one missed source frame.
  // New frames keep their normal admission deadline.
  const holdLag = streamFrameAgeLimit() + (slowSource ? 42 : 17) + grace;
  const holdLimit = film4k() ? Math.min(holdLag, max4kFilmHoldAge + generationLookahead()) : holdLag;
  const visibleMedia = generatedMedia ?? lastShown?.media;
  if (lastShown && !lastShown.still && previousSourceFrame) {
    // During a source stall the wall clock advances even though YouTube has no
    // newer picture to reveal. Expire the canvas against actual source frames.
    return (previousSourceFrame.mediaTime - visibleMedia) * 1000 > holdLimit;
  }
  return lastShown && ((!lastShown.still && now - lastShown.wall > maxPictureGap + grace) ||
    (video.currentTime - visibleMedia) * 1000 > holdLimit);
}

function hasFreshWork(now) {
  for (const job of pending.values()) {
    if (job.generation === generation && now - job.started < maxPictureGap) return true;
  }
  return false;
}

function fallBackForPlayback(message = originalPlaybackStatus, reason = "Timing") {
  if (!keepOriginal) stats.fallbacks++;
  lastFallbackReason = reason;
  keepOriginal = true;
  restore();
  if (reason === "Timing") {
    // A healthy stream may resume immediately after one slow frame. Only
    // back off on a failed handoff or a helper error.
    recoveryAfter = performance.now() + (film4k() ? filmRecoveryTime : minWarmupTime);
  } else {
    recoveryAfter = performance.now() + recoveryDelay;
    recoveryDelay = Math.min(maxRecoveryDelay, recoveryDelay * 2);
  }
  status = message;
}

function readyToPresent(now, frames = minWarmupFrames, elapsed = minWarmupTime) {
  if (lastShown) return true;
  if (!timelyStreak || now - lastTimelyFrame > maxWarmupGap) {
    warmupStarted = now;
    timelyStreak = 0;
  }
  lastTimelyFrame = now;
  timelyStreak++;
  if (timelyStreak >= frames && now - warmupStarted >= elapsed) return true;
  status = timingFallbackStatus;
  return false;
}

function readyToRecover(job, now) {
  if (recoveryHold) return job.mediaTime >= recoveryHold.media;
  if (now >= recoveryAfter && (film4k() ? readyToPresent(now, 4, filmRecoveryTime) : readyToPresent(now))) {
    recoveryReadyAt = now;
  }
  status = originalPlaybackStatus;
  return false;
}

function holdOriginalForRecovery(meta, now) {
  if (!keepOriginal || recoveryHold || recoveryReadyAt === undefined ||
      now - recoveryReadyAt > maxWarmupGap || meta.width !== inputWidth || meta.height !== inputHeight) return;
  try {
    originalDisplay.drawImage(video, 0, 0, inputWidth, inputHeight);
  } catch {
    fallBackForPlayback(undefined, "Capture");
    return;
  }
  recoveryHold = {media:meta.mediaTime, timer:setTimeout(() => {
    stats.abortedHandoffs++;
    fallBackForPlayback(undefined, "Handoff deadline");
  }, streamFrameAgeLimit())};
  recoveryReadyAt = undefined;
  original.hidden = false;
  overlay.classList.toggle("dlss-recovery-hold", true);
  overlay.hidden = false;
  if (!place()) fallBackForPlayback(undefined, "Player layout");
}

function stopSession() {
  const previous = session;
  session = undefined;
  clearPresentationQueue();
  for (const job of pending.values()) job.original?.close();
  pending.clear();
  if (!previous) return;
  clearTimeout(previous.timeout);
  previous.decoder?.close();
  previous.channel?.close();
  previous.frame?.remove();
  previous.control.disconnect();
}

function reset(event) {
  autoSample = undefined;
  if (!event || ["seeking", "seeked", "loadstart", "emptied", "pause", "play"].includes(event.type)) {
    keepOriginal = false;
    recoveryAfter = 0;
    recoveryDelay = initialRecoveryDelay;
  }
  restore();
  if (event?.type === "play") setZoom(false);
  clearPresentationQueue();
  sourceIntervals.length = 0;
  // Reuse only the cadence estimate across a seek. The new position still
  // needs two fresh pictures, and six new samples confirm or replace the rate.
  if (event?.type !== "seeking" && event?.type !== "seeked") generationInterval = undefined;
  previousSourceFrame = undefined;
  if (session?.decoder) {
    for (const id of session.decoder.close()) {
      pending.get(id)?.original?.close();
      pending.delete(id);
    }
    session.decoder = undefined;
    session.forceKey = false;
  }
  if (event?.type === "seeked" && session?.streaming && session.supportsInterframe) {
    session.interframe = true;
    session.forceKey = true;
  }
  for (const job of pending.values()) {
    job.original?.close();
    job.original = undefined;
    if (job.orderedUpload && job.sent === undefined) pending.delete(job.id);
  }
  generation++;
  if (event?.type !== "pause" && event?.type !== "play") historyGeneration++;
  lastCaptureTime = -Infinity;
  if (["loadstart", "emptied", "resize"].includes(event?.type)) {
    slowSource = undefined;
    blocked = false;
    retryAfter = 0;
  }
  if (event?.type === "encrypted") {
    blocked = true;
    status = "Protected video. Showing the original.";
    stopSession();
  }
}

function fail(message) {
  if (keepOriginal || (lastShown && !lastShown.still)) fallBackForPlayback(message, "Helper error");
  else restore();
  stopSession();
  status = message;
  retryAfter = performance.now() + 5000;
}

function startSession() {
  const control = chrome.runtime.connect({ name: "dlss-player" });
  const current = { control, captureBuffers: [], transportFailures: 0 };
  session = current;
  status = "Starting the DLSS helper…";
  current.timeout = setTimeout(() => fail("Local transport did not start. Showing the original."), 5000);
  control.onDisconnect.addListener(() => {
    if (session === current) fail("Helper connection closed. Showing the original.");
  });
  control.onMessage.addListener(({ ticket, error, inFlightLimit, streamingInFlightLimit, avc, avcInter,
      temporal, detail, strongDetail, adaptiveDetail, dlss45: supports45, variableInput }) => {
    if (session !== current) return;
    if (error) { fail(error); return; }
    if (current.frame || typeof ticket !== "string") return;
    current.streaming = avc === true && typeof VideoDecoder !== "undefined";
    current.variableInput = variableInput === true;
    current.interframe = avcInter === true;
    current.supportsInterframe = current.interframe;
    current.temporal = temporal === true;
    current.dlss45 = supports45 === true;
    current.maxDetailLevel = adaptiveDetail === true ? 3 : strongDetail === true ? 2 : detail === true ? 1 : 0;
    const limit = current.streaming ? streamingInFlightLimit ?? inFlightLimit : inFlightLimit;
    current.inFlightLimit = Math.max(1, Math.min(6, Number(limit) || 1));
    const frame = document.createElement("iframe");
    const origin = chrome.runtime.getURL("").slice(0, -1);
    current.frame = frame;
    frame.hidden = true;
    frame.src = chrome.runtime.getURL("bridge.html");
    frame.addEventListener("load", () => {
      if (session !== current) return;
      const channel = new MessageChannel();
      current.channel = channel.port1;
      current.channel.onmessage = ({ data }) => {
        if (session !== current) return;
        if (data.ready) {
          clearTimeout(current.timeout);
          current.ready = true;
          current.blobUpload = data.blobUpload === true;
          status = "Waiting for a processed frame…";
        } else {
          receive(data);
        }
      };
      frame.contentWindow.postMessage({type:"dlss-connect", ticket, avc:current.streaming}, origin, [channel.port2]);
    }, { once: true });
    document.documentElement.append(frame);
  });
}

function place() {
  if (!video?.isConnected) return false;
  if (document.fullscreenElement && !document.fullscreenElement.contains(overlay)) return false;
  const rect = video.getBoundingClientRect();
  const style = getComputedStyle(video);
  if (!rect.width || !rect.height || style.visibility !== "visible") return false;
  const offset = overlay.offsetParent;
  if (!offset) return false;
  const parent = offset.getBoundingClientRect();
  // Convert viewport pixels to the containing block's CSS coordinates before positioning.
  const {offsetWidth, offsetHeight} = offset;
  const scaleX = parent.width && offsetWidth ? parent.width / offsetWidth : 1;
  const scaleY = parent.height && offsetHeight ? parent.height / offsetHeight : 1;
  overlay.style.left = ((rect.left - parent.left) / scaleX - offset.clientLeft + offset.scrollLeft) + "px";
  overlay.style.top = ((rect.top - parent.top) / scaleY - offset.clientTop + offset.scrollTop) + "px";
  overlay.style.width = (rect.width / scaleX) + "px";
  overlay.style.height = (rect.height / scaleY) + "px";
  if (debugHud.classList.contains("dlss-generic-hud")) {
    for (const prop of ["left", "top", "width", "height"]) debugHud.style[prop] = overlay.style[prop];
  }
  if (overlay.classList.contains("dlss-generic")) {
    overlay.toggleAttribute("data-native-cues", [...video.textTracks].some(track =>
      track.mode === "showing" && track.activeCues?.length));
    overlay.toggleAttribute("data-native-controls", video.controls && video.matches(":hover, :focus-within"));
  }
  canvas.style.objectFit = original.style.objectFit = style.objectFit;
  canvas.style.objectPosition = original.style.objectPosition = style.objectPosition;
  generatedCanvas.style.objectFit = style.objectFit;
  generatedCanvas.style.objectPosition = style.objectPosition;
  fsrCanvas.style.objectFit = style.objectFit;
  fsrCanvas.style.objectPosition = style.objectPosition;
  return true;
}

function receive(result) {
  const job = pending.get(result.id);
  if (!job) { result.decodedFrame?.close(); return; }
  if (result.avcPacket) {
    const interframe = result.reference !== undefined;
    if (job.generation !== generation || !session?.streaming || (interframe && !session.interframe)) {
      pending.delete(job.id);
      job.original?.close();
      return;
    }
    const current = session;
    current.transportFailures = 0;
    job.packetReceived = performance.now();
    // Encoded output proves the helper is warm even when the decoder needs a
    // second packet before it releases its first picture.
    current.warmedOutput = job.output;
    if (!current.decoder) {
      const fallback = (reason, ids) => {
        current.decoder = undefined;
        if (interframe) current.interframe = false;
        else {
          current.streaming = false;
          current.channel.postMessage({ disableAvc: true });
        }
        for (const id of ids) receive({ id, dropped: true, streamFailure: reason });
      };
      current.decoder = interframe ? new InterframeDecoder(receive, fallback, () => { current.forceKey = true; },
        film4k() ? 70 : 28) : new StreamDecoder(receive, fallback);
    }
    if (result.reference === 0) current.forceKey = false;
    current.decoder.decode(result, job.output);
    return;
  }
  pending.delete(job.id);
  if (result.transportFailure) {
    job.original?.close();
    if (job.generation === generation) {
      stats.transportDrops++;
      session.forceKey = session.interframe;
      if (++session.transportFailures >= transportFailureLimit) {
        fail("Local frame transport repeatedly failed. Showing the original.");
      }
    }
    return;
  }
  if (result.streamFailure && job.generation === generation) streamFailure = result.streamFailure;
  if (job.generation === generation && (result.pixels || result.decodedFrame)) {
    session.warmedOutput = job.output;
    if (!job.still) session.streaming = Boolean(result.decodedFrame);
  }
  if (result.dropped) {
    if (job.generation === generation) {
      if (result.dependency) {
        stats.dependencyDrops++;
        stats.staleDrops++;
      }
      else stats.helperDrops++;
      if (result.dropReason === "busy") stats.gpuBusyDrops++;
      if (result.dropReason === "superseded") stats.supersededDrops++;
    }
    job.original?.close();
    return;
  }
  if (outputChoice === autoOutput && !autoSample && previousSourceFrame && !job.still &&
      job.generation === generation && (result.decodedFrame || result.pixels)) startAutoSample();
  if (result.decodedFrame && !job.still && job.generation === generation &&
      enabled && video && !video.paused && !video.seeking && !document.hidden) {
    result.received = performance.now();
    const arrivalLag = output === "2160p" && !slowSource && Number.isFinite(job.sourceDisplayTime) ?
      result.received - job.sourceDisplayTime : (video.currentTime - job.mediaTime) * 1000;
    updateStreamDelay(arrivalLag);
    enqueuePresentation(job, result);
    // A late film frame can still make the next refresh. Submit it here if
    // it is due, instead of always waiting for another animation callback.
    if (slowSource && !generationLookahead() && presentationQueue.length === 1) presentQueuedFrame(result.received);
    schedulePresentation();
    return;
  }
  try { present(job, result); }
  finally { closeFrame(job, result); }
}

function closeFrame(job, result) {
  job.original?.close();
  result.decodedFrame?.close();
}

function enqueuePresentation(job, result) {
  presentationQueue.push({ job, result });
  if (enabled) presentationQueue.sort((a, b) => a.job.mediaTime - b.job.mediaTime);
  if (presentationQueue.length <= streamQueueLimit) return;
  const discarded = presentationQueue.shift();
  closeFrame(discarded.job, discarded.result);
  stats.staleDrops++;
}

function clearPresentationQueue() {
  cancelAnimationFrame(presentationTick);
  presentationTick = undefined;
  filmDeadline = undefined;
  for (const { job, result } of presentationQueue.splice(0)) closeFrame(job, result);
  arrivalLags.length = 0;
  delaySamples = 0;
  streamDelay = initialStreamDelay;
}

// Drop queued pictures without discarding the learned playout delay.
// restore() runs on fallbacks that keep the session alive; holding up to eight
// decoded 4K frames there costs memory and feeds the next recovery stale work.
function drainPresentationQueue() {
  cancelAnimationFrame(presentationTick);
  presentationTick = undefined;
  filmDeadline = undefined;
  for (const { job, result } of presentationQueue.splice(0)) closeFrame(job, result);
}

function film4k() {
  return enabled && !fsrEnabled() && output === "2160p" && slowSource === true;
}

function streamFrameAgeLimit() {
  // Widen the film deadline only while the active jitter buffer needs it.
  const age = film4k() ? Math.max(maxPictureGap, streamDelay + filmLateArrivalAllowance) : maxPictureGap;
  return age + generationLookahead();
}

function generationLookahead() {
  return generationRenderer && generationInterval && (!enabled || fsrEnabled() || session?.streaming) ? Math.min(95, generationInterval) : 0;
}

function playoutDelay() {
  const lookahead = generationLookahead();
  // The source path only buffers adjacent decoded frames and one render slot.
  if (fsrEnabled()) return lookahead ? lookahead + 2 * generationPeriod : 0;
  if (!enabled) return lookahead ? lookahead + generationPeriod : 0;
  // The next endpoint is first needed after the base draw. Keep the full
  // source interval in the expiry checks so a short jitter spike can recover.
  return streamDelay + (lookahead ? lookahead - generationPeriod / 4 : 0);
}

function generationStatus() {
  if (!generationEnabled) return "Off";
  if (generationError) return "Unavailable: " + generationError;
  if (generationInterval === 0) return "Source is 30 FPS or higher";
  if (generationLookahead()) return "60 FPS target · WebGPU optical flow";
  return enabled && !fsrEnabled() ? "Waiting for eligible video and hardware streaming" : "Waiting for eligible video playback";
}

function resetInterpolation() {
  generationRenderer?.reset();
  generatedCanvas.hidden = true;
  generatedMedia = undefined;
  generatedClock = undefined;
  nextGenerationTick = undefined;
}

function interpolationFailed(error) {
  if (enabled) resetInterpolation();
  else {
    restore();
    clearPresentationQueue();
  }
  generationInit = undefined;
  generationRenderer?.destroy();
  generationRenderer = undefined;
  generationError = error || "GPU initialization failed";
  generationFailures++;
  // Device loss and uncaptured errors can be transient. Retry with backoff,
  // but stop after a few attempts so a shader error cannot spin forever.
  if (generationFailures < 5) {
    generationRetryAt = performance.now() + generationRetryDelay;
    generationRetryDelay = Math.min(30000, generationRetryDelay * 2);
  } else {
    generationRetryAt = Infinity;
  }
}

function prepareInterpolation() {
  if (generationInit || (generationError && performance.now() < generationRetryAt)) return;
  if (generationError) generationError = undefined;
  const request = FrameInterpolator.create(generatedCanvas, error => {
    if (generationInit === request) interpolationFailed(error);
  });
  generationInit = request;
  request.then(renderer => {
    if (generationInit !== request) renderer.destroy();
    else {
      generationRenderer = renderer;
      generationError = undefined;
      generationRetryAt = 0;
      generationRetryDelay = 2000;
      generationFailures = 0;
      generatedCanvas.width = canvas.width;
      generatedCanvas.height = canvas.height;
    }
  }, error => {
    if (generationInit === request) interpolationFailed(error.message);
  });
}

function updateStreamDelay(lag) {
  if (lag < -20 || lag > 250) return;
  // Two consecutive late arrivals can starve interpolation before the next
  // percentile update. Add a small cushion, bounded by the film lag budget.
  const burst = film4k() && generationLookahead() && lag > streamDelay + generationPeriod &&
    arrivalLags.at(-1) > streamDelay + generationPeriod;
  arrivalLags.push(lag);
  if (arrivalLags.length > 32) arrivalLags.shift();
  delaySamples++;
  if (burst) {
    streamDelay = Math.min(max4kFilmStreamDelay, streamDelay + 4);
    return;
  }
  if (delaySamples % 8 || arrivalLags.length < 8) return;
  const sorted = [...arrivalLags].sort((a, b) => a - b);
  const is4k = output === "2160p";
  const limit = film4k() ? max4kFilmStreamDelay : is4k ? max4kStreamDelay : slowSource ? slowStreamDelayLimit : initialStreamDelay;
  const percentile = is4k ? 0.9 : slowSource ? 0.75 : 0.8;
  const target = Math.max(is4k ? min4kStreamDelay : minStreamDelay,
    Math.min(limit, sorted[Math.ceil(sorted.length * percentile) - 1]));
  // Give a slow burst room quickly, then lower the delay gradually to preserve cadence.
  streamDelay += is4k ? Math.max(-2, Math.min(5, target - streamDelay)) :
    Math.max(-5, Math.min(15, target - streamDelay));
}

function schedulePresentation() {
  if (presentationTick !== undefined || !presentationQueue.length) return;
  presentationTick = requestAnimationFrame(now => {
    presentationTick = undefined;
    if (generationLookahead() && lastShown && !keepOriginal) presentInterpolationTick(now);
    else presentQueuedFrame(now);
    schedulePresentation();
  });
}

function presentInterpolationTick(now) {
  nextGenerationTick ??= now;
  if (now + 1 < nextGenerationTick) return;
  const missed = Math.max(0, Math.floor((now - nextGenerationTick) / generationPeriod));
  nextGenerationTick += (missed + 1) * generationPeriod;

  const clock = video.currentTime;
  if (clock <= generatedClock) return;
  const previous = lastShown;
  // Keep a continuous 60 Hz timeline across input frame boundaries. Slew
  // toward the audio clock without copying its refresh-to-refresh jitter.
  const from = generatedMedia ?? previous.media;
  const due = clock - playoutDelay() / 1000;
  const projected = from + (missed + 1) * generationPeriod / 1000;
  const drift = due - projected;
  const correction = Math.abs(drift) < 0.004 ? 0 : Math.sign(drift) * 0.0004;
  const media = Math.abs(drift) > 1.5 * generationPeriod / 1000 ? due : projected + correction;
  if (media <= from) return;
  presentQueuedFrame(now, false, media);
  if (lastShown !== previous || overlay.hidden || keepOriginal) return;
  try {
    if (!drawInterpolated(previous.id, previous.media, media, clock)) return;
    stats.generated++;
    recordOutputFrame(now, media);
  } catch (error) {
    interpolationFailed(error.message);
  }
}

function drawInterpolated(id, start, media, clock) {
  const next = presentationQueue[0];
  if (!next?.result.decodedFrame || media <= start + 0.0004 || media >= next.job.mediaTime) return false;
  const span = next.job.mediaTime - start;
  if (span * 1000 > generationInterval * 1.5) return false;
  if (!generationRenderer.draw(next.result.decodedFrame, id, next.job.id, (media - start) / span)) return false;
  generatedMedia = media;
  generatedClock = clock;
  generatedCanvas.hidden = false;
  return true;
}

function recordOutputFrame(now, media) {
  trimPresentationTimes(now);
  stats.outputTimes.push(now);
  record(stats.outputLag, (video.currentTime - media) * 1000);
}

function presentQueuedFrame(now, urgent = false, targetMedia) {
  if (!video) return;
  const clock = video.currentTime;
  const oldest = clock - streamFrameAgeLimit() / 1000;
  // Allow one refresh of jitter before skipping a superseded picture.
  // Film can catch up on the next refresh without discarding an eligible frame.
  while (presentationQueue[0]?.job.mediaTime < oldest || (!film4k() && presentationQueue[1] &&
      displayDeadline(presentationQueue[1].job, now, clock) <= now - presentationSlack)) {
    const expired = presentationQueue.shift();
    closeFrame(expired.job, expired.result);
    stats.displayDeadlineDrops++;
    stats.staleDrops++;
  }
  const next = presentationQueue[0];
  if (!next) return;
  const pts = next.job.mediaTime;
  let deadline = displayDeadline(next.job, now, clock);
  // Preserve film cadence while tracking the audio clock. Keep two decoded
  // pictures from replacing each other within a single 60 Hz refresh. The
  // generation scheduler already gives base and generated pictures one slot each.
  const paceFilm = slowSource && !generationLookahead();
  if (paceFilm && lastShown) {
    if (filmDeadline !== undefined && pts > lastShown.media) {
      const projected = filmDeadline + (pts - lastShown.media) * 1000;
      if (Math.abs(deadline - projected) < 20) {
        deadline = projected + Math.max(-1, Math.min(1, deadline - projected));
      }
    }
    if (now - lastShown.wall < presentationSlack) return;
  }
  if (!urgent && (targetMedia === undefined ? now < deadline : pts > targetMedia + 0.0004)) return;
  presentationQueue.shift();
  try {
    present(next.job, next.result, true, targetMedia);
    if (lastShown?.id === next.job.id) filmDeadline = paceFilm ? deadline : undefined;
  } finally {
    closeFrame(next.job, next.result);
  }
}

function displayDeadline(job, now, clock) {
  const mediaDeadline = now + (job.mediaTime - clock) * 1000 + playoutDelay();
  if (!enabled || fsrEnabled() || output !== "2160p" || slowSource || !Number.isFinite(job.sourceDisplayTime)) return mediaDeadline;
  // Follow Chrome's source presentation timestamp while bounding drift from
  // the media clock that still drives the original player's audio.
  const sourceDeadline = job.sourceDisplayTime + streamDelay;
  return Math.max(mediaDeadline - presentationSlack, Math.min(mediaDeadline + presentationSlack, sourceDeadline));
}

function present(job, { pixels, compressed = false, decodedFrame, surface, nativeMs, queueMs = 0, wireBytes, bridgeStart, bridgeEnd, error,
    history, reference, qp, asyncNvenc, presetHint, detail = 0, received = performance.now() }, buffered = false, targetMedia) {
  if (job.generation !== generation) return;
  if (lastShown && (job.id <= lastShown.id || job.mediaTime <= lastShown.media ||
      (generatedMedia !== undefined && job.mediaTime <= generatedMedia))) {
    stats.presentationOrderDrops++;
    stats.staleDrops++;
    return;
  }
  if (error) { fail(error); return; }
  if ((!enabled && !generationLookahead()) || video.seeking || video.paused !== job.still || document.hidden ||
      youtubeAd() ||
      video.videoWidth !== inputWidth || video.videoHeight !== inputHeight || video.mediaKeys) {
    stats.staleDrops++;
    return;
  }
  const latency = received - job.started;
  const lag = (video.currentTime - job.mediaTime) * 1000;
  if (enabled && !fsrEnabled()) {
    record(stats.native, nativeMs);
    record(stats.helperQueue, queueMs);
    record(stats.transport, Math.max(0, (job.packetReceived ?? received) - job.sent - nativeMs - queueMs));
    if (Number.isFinite(bridgeStart) && Number.isFinite(bridgeEnd)) {
      record(stats.uploadIpc, Math.max(0, bridgeStart - performance.timeOrigin - job.sent));
      record(stats.loopback, Math.max(0, bridgeEnd - bridgeStart - nativeMs - queueMs));
      record(stats.replyIpc, Math.max(0, performance.timeOrigin + (job.packetReceived ?? received) - bridgeEnd));
    }
    if (job.packetReceived !== undefined) record(stats.decode, received - job.packetReceived);
    record(stats.wireMiB, wireBytes / 1048576);
  }
  const tooLate = buffered ? lag > streamFrameAgeLimit() : ((!job.still && latency > maxFrameAge) || lag > maxFrameAge);
  if (tooLate || lag < -40) {
    stats.displayDeadlineDrops++;
    stats.staleDrops++;
    // A late result doesn't invalidate the picture already on screen.
    const now = performance.now();
    const grace = output === "2160p" && hasFreshWork(now) ? (slowSource ? 42 : 17) : 0;
    if (!enabled || fsrEnabled()) {
      if (displayedFrameExpired(now)) restore();
    } else if (displayedFrameExpired(now, grace)) {
      fallBackForPlayback();
    } else if (!lastShown) {
      if (received - lastTimelyFrame > maxWarmupGap) resetWarmup();
      status = keepOriginal ? originalPlaybackStatus : timingFallbackStatus;
    }
    return;
  }
  const width = canvas.width, height = canvas.height;
  const expected = width * height * 3 / 2;
  if (!surface && (decodedFrame ? decodedFrame.displayWidth !== width || decodedFrame.displayHeight !== height :
    !(pixels instanceof ArrayBuffer) || (!compressed && pixels.byteLength !== expected))) {
    if (enabled) fail("Invalid DLSS frame. Showing the original.");
    else interpolationFailed("Invalid source frame");
    return;
  }
  stats.timely++;
  // Initial streaming activation uses the queue's timing. Recovery needs a
  // stable streak before it can hold the original for a forward-only handoff.
  if (!job.still && (keepOriginal ? !readyToRecover(job, received) : !buffered && !readyToPresent(received))) return;
  const drawStarted = performance.now();
  try {
    if (compressed) pixels = decodeLz4(pixels, expected);
    const processed = surface ?? decodedFrame ?? new VideoFrame(pixels, {
      format: "NV12", codedWidth: width, codedHeight: height,
      timestamp: Math.round(job.mediaTime * 1000000), transfer: [pixels],
      colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false }
    });
    try {
      if (compare) originalDisplay.drawImage(job.original ?? processed, 0, 0, inputWidth, inputHeight);
      fsrCanvas.hidden = !surface;
      let interpolated = false;
      if (buffered && decodedFrame && generationLookahead()) {
        try {
          generationRenderer.remember(decodedFrame, job.id);
          // A refresh can fall just beyond this endpoint. Sample the next
          // pair directly, instead of forcing the endpoint onto the screen.
          if (targetMedia !== undefined) {
            interpolated = drawInterpolated(job.id, job.mediaTime, targetMedia, video.currentTime);
          }
        }
        catch (error) {
          interpolationFailed(error.message);
          if (!enabled) return;
        }
      }
      if (!interpolated) {
        if (!surface) display.drawImage(processed, 0, 0);
        generatedCanvas.hidden = true;
        generatedMedia = undefined;
        generatedClock = video.currentTime;
      }
    }
    finally { if (!decodedFrame && !surface) processed.close(); }
  } catch (error) {
    if (fsrEnabled()) fsrFailed(error.message);
    else if (enabled) fail(error.message);
    else interpolationFailed(error.message);
    return;
  }
  if (recoveryHold) {
    finishRecoveryHold();
    keepOriginal = false;
    stats.recoveries++;
    // A completed handoff earns a fast retry after the next transient failure.
    recoveryDelay = initialRecoveryDelay;
    recoveryAfter = 0;
    updateBadge(true);
  } else if (overlay.hidden) {
    overlay.hidden = false;
    if (!place()) { restore(); return; }
    updateBadge(true);
  }
  if (compare && lastShown?.detail !== detail) {
    processedLabel.textContent = !enabled ? "Frame generation" : detail === 3 ? "DLSS + Adaptive" :
      detail === 2 ? "DLSS + Strong Detail" : detail === 1 ? "DLSS + Detail" : upscalerName();
  }
  lastShown = { id: job.id, wall: performance.now(), media: job.mediaTime, still: job.still, history, detail, qp, asyncNvenc, presetHint,
    interframe: reference !== undefined };
  zoom.hidden = !job.still;
  if (!job.still && overlay.classList.contains("dlss-zoom")) setZoom(false);
  stats.delivered++;
  if (history === "reused") stats.historyFrames++;
  if (history === "reset") stats.historyResets++;
  if (!job.still) {
    if (generationEnabled) recordOutputFrame(lastShown.wall, generatedMedia ?? job.mediaTime);
    else trimPresentationTimes(lastShown.wall);
    stats.presentationTimes.push(lastShown.wall);
    if (stats.lastPresentation !== undefined) record(stats.presentationGaps, lastShown.wall - stats.lastPresentation);
    stats.lastPresentation = lastShown.wall;
  }
  record(stats.latency, lastShown.wall - job.started);
  record(stats.sync, (video.currentTime - job.mediaTime) * 1000);
  record(stats.draw, lastShown.wall - drawStarted);
  status = activeStatus();
}

function frame(now, meta) {
  callback = video.requestVideoFrameCallback(frame);
  if (video.paused || video.seeking || document.fullscreenElement === video) return;
  if (!enabled && (video.videoWidth !== inputWidth || video.videoHeight !== inputHeight)) {
    reset();
    inputWidth = original.width = video.videoWidth;
    inputHeight = original.height = video.videoHeight;
    resizePresentation(inputWidth, inputHeight);
  }
  if (previousSourceFrame && meta.presentedFrames > previousSourceFrame.presentedFrames) {
    const interval = 1000 * (meta.mediaTime - previousSourceFrame.mediaTime) /
      (meta.presentedFrames - previousSourceFrame.presentedFrames);
    if (interval >= 6 && interval <= 250) {
      if (sourceIntervals.length === 48) sourceIntervals.shift();
      sourceIntervals.push(interval);
      if (slowSource === undefined && sourceIntervals.length >= 3) {
        slowSource = summary(sourceIntervals).median >= 32;
      }
      if (generationEnabled && sourceIntervals.length >= 6 &&
          (generationInterval === undefined || sourceIntervals.length === 6 || meta.presentedFrames % 12 === 0)) {
        const cadence = summary(sourceIntervals).median;
        const interval = cadence > 1000 / 30 + 0.01 ? cadence : 0;
        if (!interval && generationInterval) {
          if (enabled && !fsrEnabled()) resetInterpolation();
          else {
            restore();
            clearPresentationQueue();
          }
        }
        generationInterval = interval;
      }
    }
  }
  previousSourceFrame = meta;
  if (fsrEnabled()) { captureFsr(meta, false); return; }
  if (!enabled) { captureGenerationFrame(meta); return; }
  if (generationEnabled && generationInterval && session?.streaming) prepareInterpolation();
  holdOriginalForRecovery(meta, now);
  capture(meta, false);
}

function captureGenerationFrame(meta) {
  if (!generationEnabled || blocked || document.hidden) return;
  if (youtubeAd() || video.mediaKeys || video.playbackRate !== 1) {
    restore();
    clearPresentationQueue();
    status = video.mediaKeys ? "Protected video. Showing the original." : "Showing the original.";
    return;
  }
  if (!generationInterval) return;
  prepareInterpolation();
  if (!generationRenderer) return;
  const started = performance.now();
  let decodedFrame;
  try {
    decodedFrame = new VideoFrame(video, {timestamp:Math.round(meta.mediaTime * 1000000)});
  } catch {
    blocked = true;
    restore();
    clearPresentationQueue();
    status = "Can't read video frames. Showing the original.";
    return;
  }
  if (isHdrFrame(decodedFrame)) {
    decodedFrame.close();
    blocked = true;
    restore();
    clearPresentationQueue();
    status = "HDR video. Showing the original.";
    return;
  }
  record(stats.capture, performance.now() - started);
  stats.eligible++;
  enqueuePresentation({id:++nextFrameId, generation, started, mediaTime:meta.mediaTime, still:false}, {decodedFrame});
  schedulePresentation();
}

function isHdrFrame(frame) {
  const {transfer, primaries} = frame.colorSpace;
  return transfer === "pq" || transfer === "hlg" || primaries === "bt2020";
}

function releaseFsr() {
  fsrInit = undefined;
  fsrRenderer?.destroy();
  fsrRenderer = undefined;
  fsrError = undefined;
}

function fsrFailed(message) {
  restore();
  clearPresentationQueue();
  releaseFsr();
  fsrError = "FSR unavailable: " + message;
  status = fsrError;
}

function prepareFsr() {
  if (fsrInit || fsrError) return;
  status = "Preparing FSR 1…";
  const request = FsrUpscaler.create(fsrCanvas, message => {
    if (fsrInit === request) fsrFailed(message);
  });
  fsrInit = request;
  request.then(renderer => {
    if (fsrInit === request) fsrRenderer = renderer;
    else renderer.destroy();
  }, error => {
    if (fsrInit === request) fsrFailed(error.message);
  });
}

function captureFsr(meta, still) {
  if (document.hidden || video.seeking || blocked || fsrError) return;
  if (outputChoice === autoOutput && supportedInput(meta.width, meta.height) && meta.height >= canvas.height) {
    applyOutput(defaultOutput);
  }
  if (youtubeAd() || video.mediaKeys || video.playbackRate !== 1 ||
      !supportedInput(meta.width, meta.height) || meta.height >= canvas.height) {
    restore();
    clearPresentationQueue();
    status = video.mediaKeys ? "Protected video. Showing the original." :
      meta.height >= canvas.height ? "Source is at or above the selected output. Showing the original." : waitingForSource;
    return;
  }
  if (inputWidth !== meta.width || inputHeight !== meta.height) {
    reset();
    inputWidth = original.width = meta.width;
    inputHeight = original.height = meta.height;
  }
  prepareFsr();
  if (!fsrRenderer) return;
  if (fsrCanvas.width !== canvas.width) fsrCanvas.width = canvas.width;
  if (fsrCanvas.height !== canvas.height) fsrCanvas.height = canvas.height;
  const started = performance.now();
  let source, processed;
  try {
    const timestamp = Math.round(meta.mediaTime * 1000000);
    source = new VideoFrame(video, {timestamp});
    if (isHdrFrame(source)) {
      blocked = true;
      restore();
      clearPresentationQueue();
      status = "HDR video. Showing the original.";
      return;
    }
    stats.eligible++;
    if (!fsrRenderer.draw(source)) {
      stats.busyDrops++;
      return;
    }
    const job = {id:++nextFrameId, generation, started, mediaTime:meta.mediaTime, still};
    if (generationEnabled && generationInterval && !still) prepareInterpolation();
    if (!still && generationLookahead()) {
      if (!fsrCanvas.hidden) {
        restore();
        fsrCanvas.hidden = true;
      }
      processed = new VideoFrame(fsrCanvas, {timestamp});
      if (compare) { job.original = source; source = undefined; }
      enqueuePresentation(job, {decodedFrame:processed});
      processed = undefined;
      schedulePresentation();
    } else {
      job.original = source;
      present(job, {surface:fsrCanvas}, true);
    }
    if (outputChoice === autoOutput && !autoSample && previousSourceFrame && !still) startAutoSample();
  } catch (error) {
    fsrFailed(error.message);
  } finally {
    source?.close();
    processed?.close();
  }
}

function hasCaptureCapacity(limit, decodeAllowance) {
  if (pending.size >= limit + decodeAllowance) return false;
  let uploads = 0;
  for (const job of pending.values()) {
    if (job.output !== output) return false;
    if (job.packetReceived === undefined && ++uploads >= limit) return false;
  }
  return true;
}

function postCapture(current, job, payload) {
  if (payload.stream && current.forceKey) payload.stream.key = true;
  const sent = performance.now();
  current.channel.postMessage(payload, current.blobUpload ? [] : [payload.pixels]);
  job.sent = sent;
  stats.submitted++;
  stats.peakInFlight = Math.max(stats.peakInFlight, pending.size);
}

function flushFilmUploads(current) {
  const oldest = video.currentTime - (streamFrameAgeLimit() - filmCaptureHeadroom) / 1000;
  for (const job of pending.values()) {
    if (job.generation !== generation || !job.orderedUpload || job.sent !== undefined) continue;
    if (job.mediaTime < oldest) {
      pending.delete(job.id);
      job.original?.close();
      stats.captureDeadlineDrops++;
      continue;
    }
    if (!job.upload) return;
    postCapture(current, job, job.upload);
    job.upload = undefined;
  }
}

async function capture(meta, still) {
  if (!enabled || blocked || video.seeking || document.hidden) return;
  if (youtubeAd() || video.mediaKeys ||
      !supportedInput(meta.width, meta.height) || video.playbackRate !== 1) {
    status = video.mediaKeys ? "Protected video. Showing the original." : waitingForSource;
    restore();
    return;
  }
  if (meta.width !== inputWidth || meta.height !== inputHeight) {
    reset();
    slowSource = undefined;
    inputWidth = original.width = meta.width;
    inputHeight = original.height = meta.height;
    const luma = inputWidth * inputHeight;
    planeLayouts = {
      NV12: [{offset:0, stride:inputWidth}, {offset:luma, stride:inputWidth}],
      I420: [{offset:0, stride:inputWidth}, {offset:luma, stride:inputWidth / 2},
        {offset:luma + luma / 4, stride:inputWidth / 2}]
    };
    if (session) {
      session.warmedOutput = undefined;
      if (session.captureBuffers) session.captureBuffers.length = 0;
    }
  }
  if (meta.height >= outputProfiles.get(output).height) {
    if (outputChoice === autoOutput) {
      applyOutput(meta.height === 1440 ? "1800p" : "1440p");
      return;
    }
    restore();
    status = "Source is at or above the selected output. Showing the original.";
    return;
  }

  if (!still) {
    const rate = session?.streaming ? 60 : 30;
    if (meta.mediaTime - lastCaptureTime < 1 / rate - 0.002) return;
    stats.eligible++;
    // NGX and the encoder initialize on the first request for an output.
    const warming = session?.warmedOutput !== output;
    if (session?.interframe && output === "2160p" && slowSource === undefined) {
      stats.startupSkips++;
      return;
    }
    const limit = warming ? 1 :
      session.streaming ? session.inFlightLimit : Math.min(2, session.inFlightLimit);
    if (session?.ready && warming && !lastShown) {
      status = "Preparing DLSS. Showing the original.";
    }
    const captureLimit = session?.streaming ? 2 : 1;
    // Packets handed to WebCodecs no longer occupy a bridge request. Give
    // fast 4K playback a small decoder allowance without adding HTTP work.
    const decodeAllowance = !warming && session.streaming && output === "2160p" && slowSource === false ?
      fast4kDecodeAllowance : 0;
    if (copying >= captureLimit || !hasCaptureCapacity(limit, decodeAllowance)) {
      if (warming) stats.startupSkips++;
      else stats.busyDrops++;
      return;
    }
    lastCaptureTime = meta.mediaTime;
  }

  const started = performance.now();
  let source;
  let job;
  try {
    source = new VideoFrame(video, { timestamp: Math.round(meta.mediaTime * 1000000) });
    const { matrix, fullRange } = source.colorSpace;
    if (isHdrFrame(source)) {
      status = "HDR video. Showing the original.";
      blocked = true;
      reset();
      stopSession();
      return;
    }
    const layout = planeLayouts[source.format];
    if (!layout || ![null, "bt709", "smpte170m", "bt470bg"].includes(matrix)) {
      status = "Unsupported SDR pixel format: " + source.format + ". Showing the original.";
      blocked = true;
      reset();
      stopSession();
      return;
    }
    if (!session?.ready) {
      if (!session && started >= retryAfter) startSession();
      return;
    }
    const current = session;
    if ((inputHeight !== 1080 || inputWidth !== 1920 || output === "1080p") && !current.variableInput) {
      status = "Update the native helper to upscale this resolution.";
      return;
    }
    if (source.visibleRect.width !== inputWidth || source.visibleRect.height !== inputHeight) {
      restore();
      status = "Decoded frame dimensions changed. Showing the original.";
      return;
    }
    const inputBytes = inputWidth * inputHeight * 3 / 2;
    const pixels = current.captureBuffers?.pop() ?? new ArrayBuffer(inputBytes);
    job = { id: ++nextFrameId, generation, started, mediaTime: meta.mediaTime,
      sourceDisplayTime:meta.expectedDisplayTime, still, output,
      orderedUpload: !still && film4k() && current.streaming && current.interframe };
    copying++;
    pending.set(job.id, job);
    await source.copyTo(pixels, { layout });
    if (session !== current || !pending.has(job.id)) return;
    if (generation !== job.generation) {
      pending.delete(job.id);
      return;
    }
    const headroom = film4k() ? filmCaptureHeadroom : streamingCaptureHeadroom;
    const expired = current.streaming ?
      (video.currentTime - meta.mediaTime) * 1000 > streamFrameAgeLimit() - headroom :
      performance.now() - started > maxRawCaptureTime;
    if (!still && expired) {
      pending.delete(job.id);
      stats.captureDeadlineDrops++;
      if (current.blobUpload && current.captureBuffers.length < 2) current.captureBuffers.push(pixels);
      if (job.orderedUpload) flushFilmUploads(current);
      return;
    }
    if (compare) job.original = source.clone();
    const payload = { id: job.id, pixels, still, width:inputWidth, height:inputHeight, layout: source.format.toLowerCase(),
      matrix: matrix === "smpte170m" || matrix === "bt470bg" ? "601" : "709",
      range: fullRange ? "full" : "limited", output };
    if (dlss45 && current.dlss45) payload.dlss45 = true;
    if (detailBoost && current.maxDetailLevel && (detailBoost !== 3 || current.maxDetailLevel >= 3)) {
      payload.detail = Math.min(detailBoost, current.maxDetailLevel);
    }
    if (temporal && current.temporal) {
      payload.history = { generation: historyGeneration, time: Math.max(0, Math.round(job.mediaTime * 1000000)) };
    }
    if (!still && (output === "2160p" || outputChoice === autoOutput) && current.streaming && current.interframe) {
      payload.stream = { epoch: job.generation, highFidelity: film4k() };
    }
    // A Blob snapshots the bytes and travels across the extension iframe by handle.
    // Capture can reuse the backing memory as soon as that snapshot exists.
    if (current.blobUpload) {
      payload.pixels = new Blob([pixels]);
      if (current.captureBuffers.length < 2) current.captureBuffers.push(pixels);
    }
    record(stats.capture, performance.now() - started);
    if (job.orderedUpload) {
      job.upload = payload;
      flushFilmUploads(current);
    } else {
      postCapture(current, job, payload);
    }
  } catch (error) {
    if (job && !pending.has(job.id)) return;
    if (job && job.generation !== generation) {
      pending.delete(job.id);
      return;
    }
    if (error.name === "SecurityError") {
      fail("Chrome blocked access to decoded frames. Showing the original.");
      blocked = true;
    } else {
      fail(error.message);
    }
  } finally {
    if (job) copying--;
    source?.close();
  }
}

function youtubeAd() {
  return youtubeSite && video.closest("#movie_player.ad-showing, #movie_player.ad-interrupting");
}

function selectVideo() {
  const fullscreen = document.fullscreenElement;
  const primary = youtubeSite && document.querySelector("#movie_player video.html5-main-video");
  const candidates = primary && (!fullscreen || fullscreen.contains(primary)) ? [primary] : document.querySelectorAll("video");
  let selected = null, selectedArea = 0, selectedPlaying = false;
  for (const candidate of candidates) {
    if (fullscreen && !fullscreen.contains(candidate)) continue;
    if ((!candidate.videoWidth && candidate !== video) || getComputedStyle(candidate).visibility !== "visible") continue;
    const {left, top, right, bottom} = candidate.getBoundingClientRect();
    const area = Math.max(0, Math.min(innerWidth, right) - Math.max(left, 0)) *
      Math.max(0, Math.min(innerHeight, bottom) - Math.max(top, 0));
    if (!area) continue;
    const playing = !candidate.paused && !candidate.ended;
    if ((playing && !selectedPlaying) || (playing === selectedPlaying && area > selectedArea)) {
      selected = candidate;
      selectedArea = area;
      selectedPlaying = playing;
    }
  }
  return selected;
}

function registerVideoFrame() {
  if (playerPort || performance.now() < playerPortRetryAt) return;
  const port = chrome.runtime.connect({name:"video-player"});
  playerPort = port;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (playerPort !== port) return;
    playerPort = undefined;
    playerPortRetryAt = performance.now() + 500;
  });
}

function unregisterVideoFrame() {
  playerPort?.disconnect();
  playerPort = undefined;
}

function attach(next, nextKey) {
  releaseFsr();
  if (!debugPanel.hidden) setDebugOpen(false);
  debugHud.remove();
  if (video) {
    video.cancelVideoFrameCallback(callback);
    for (const event of mediaEvents) video.removeEventListener(event, reset);
  }
  video = next;
  key = nextKey;
  slowSource = undefined;
  setZoom(false);
  reset();
  if (generationError) releaseInterpolation();
  blocked = false;
  retryAfter = 0;
  clearStats();
  autoDownshifts = 0;
  if (outputChoice === autoOutput && output !== defaultOutput) applyOutput(defaultOutput);
  if (!video) {
    unregisterVideoFrame();
    stopSession();
    status = "Waiting for a visible video.";
    return;
  }
  const player = video.closest("#movie_player");
  const parent = video.parentElement;
  if (!parent) {
    video = undefined;
    unregisterVideoFrame();
    stopSession();
    status = "Waiting for a visible video.";
    return;
  }
  overlay.classList.toggle("dlss-generic", !player);
  debugHud.classList.toggle("dlss-generic-hud", !player);
  if (player) debugHud.removeAttribute("style");
  parent.append(overlay);
  (player ?? parent).append(debugHud);
  for (const event of mediaEvents) video.addEventListener(event, reset);
  callback = video.requestVideoFrameCallback(frame);
}

function syncPlayer() {
  if ((!enabled && !generationEnabled) || document.hidden) return;
  const now = performance.now();
  if (now >= nextVideoScan) {
    nextVideoScan = now + 250;
    const next = selectVideo();
    const nextKey = next ? location.pathname + "?" + (youtubeSite ? new URLSearchParams(location.search).get("v") || "" : "") +
      "|" + next.currentSrc : "";
    if (video !== next || key !== nextKey) attach(next, nextKey);
  }
  if (video) registerVideoFrame();
  else { status = "Waiting for a visible video."; return; }
  if (document.fullscreenElement === video) return;
  if (fsrEnabled()) {
    if (lastShown && (displayedFrameExpired(now) || !place())) restore();
    watchAutoOutput();
    if (compare && video.paused && !lastShown && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      captureFsr({width:video.videoWidth, height:video.videoHeight, mediaTime:video.currentTime}, true);
    }
    return;
  }
  if (!enabled) {
    if (lastShown && (now - lastShown.wall > Math.max(maxPictureGap, generationInterval * 2) ||
        displayedFrameExpired(now) || !place())) {
      restore();
      clearPresentationQueue();
    }
    return;
  }
  if (displayedFrameExpired(now)) {
    // Prefer a fresh result already queued over switching to the live source.
    presentQueuedFrame(now, true);
    const grace = output === "2160p" && hasFreshWork(now) ? (slowSource ? 42 : 17) : 0;
    if (displayedFrameExpired(now, grace)) fallBackForPlayback();
  }
  if (lastShown && !place()) {
    if (lastShown.still) restore();
    else fallBackForPlayback(undefined, "Player layout");
  }
  watchAutoOutput();
  if (compare && video?.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      !copying && !pending.size && !lastShown && performance.now() >= retryAfter && (!session || session.ready)) {
    capture({ width: video.videoWidth, height: video.videoHeight, mediaTime: video.currentTime }, true);
  }
}

function setEnabled(value, backend = upscaler) {
  if (enabled === value && upscaler === backend) return;
  releaseFsr();
  fsrCanvas.hidden = true;
  upscaler = backend;
  enabled = value;
  reset();
  if (generationError) releaseInterpolation();
  clearStats();
  stopSession();
  inputWidth = inputHeight = 0;
  retryAfter = 0;
  blocked = Boolean(video?.mediaKeys);
  slowSource = undefined;
  setSplit(split);
  handle.setAttribute("aria-label", value ? "Original and " + upscalerName() + " comparison divider" : "Original and generated comparison divider");
  if (value) {
    const {width, height} = outputProfiles.get(output);
    resizePresentation(width, height);
  }
  syncPlaybackWatcher();
}

function syncPlaybackWatcher() {
  if (enabled || generationEnabled) {
    status = enabled ? waitingForSource : "Showing the original.";
    nextVideoScan = 0;
    syncPlayer();
    watcher ??= setInterval(syncPlayer, 40);
  } else {
    clearInterval(watcher);
    watcher = undefined;
    attach(null, "");
    overlay.remove();
    releaseInterpolation();
    status = "Disabled";
  }
}

function startAutoSample() {
  autoSample = {mediaTime:previousSourceFrame.mediaTime, sourceFrames:previousSourceFrame.presentedFrames,
    delivered:stats.delivered};
}

function watchAutoOutput() {
  if (!autoSample || !previousSourceFrame || video?.paused || video?.seeking ||
      previousSourceFrame.mediaTime - autoSample.mediaTime < autoSampleSeconds) return;
  const sourceFrames = previousSourceFrame.presentedFrames - autoSample.sourceFrames;
  const delivered = stats.delivered - autoSample.delivered;
  startAutoSample();
  if (sourceFrames < 12 || delivered >= sourceFrames * autoMinDelivery) return;
  const tiers = inputHeight === 1440 ? autoOutputTiersFor1440p : autoOutputTiers;
  const next = tiers[tiers.indexOf(output) + 1];
  if (!next || outputProfiles.get(next).height <= inputHeight) return;
  const hadProcessedPicture = keepOriginal || stats.delivered > 0;
  applyOutput(next);
  autoDownshifts++;
  if (hadProcessedPicture && !fsrEnabled()) fallBackForPlayback("Auto selected " + output + ". Preparing DLSS.", "Auto output");
}

function applyOutput(next) {
  if (next === output) return;
  output = next;
  if (!enabled) return;
  reset();
  clearStats();
  const { width, height } = outputProfiles.get(output);
  resizePresentation(width, height);
  retryAfter = 0;
  if (!blocked) status = "Waiting for " + output + " " + upscalerName() + " output.";
}

function resizePresentation(width, height) {
  canvas.width = width;
  canvas.height = height;
  if (generationRenderer) {
    generatedCanvas.width = width;
    generatedCanvas.height = height;
  }
}

function setOutput(value) {
  const next = value === autoOutput || outputProfiles.has(value) ? value : defaultOutput;
  if (outputChoice === next) return;
  const sameTarget = output === (next === autoOutput ? defaultOutput : next);
  outputChoice = next;
  autoDownshifts = 0;
  if (enabled && sameTarget && (keepOriginal || output !== defaultOutput)) reset();
  applyOutput(next === autoOutput ? defaultOutput : next);
}

function setCompare(value) {
  if (compare === value) return;
  compare = value;
  if (!compare) setZoom(false);
  reset();
  original.hidden = comparison.hidden = !compare;
  overlay.classList.toggle("dlss-split", compare);
}

function setTemporal(value) {
  if (temporal === value) return;
  temporal = value;
  if (!enabled) return;
  reset();
  clearStats();
}

function setDetail(value) {
  if (detailBoost === value) return;
  detailBoost = value;
  if (!enabled) return;
  reset();
  clearStats();
}

function releaseInterpolation() {
  generationInit = undefined;
  resetInterpolation();
  generationRenderer?.destroy();
  generationRenderer = undefined;
  generationError = undefined;
  generationRetryAt = 0;
  generationRetryDelay = 2000;
  generationFailures = 0;
}

function setFrameGeneration(value) {
  if (generationEnabled === value) return;
  generationEnabled = value;
  if (!value) releaseInterpolation();
  reset();
  clearStats();
  syncPlaybackWatcher();
}

document.addEventListener("visibilitychange", event => {
  if (document.hidden) {
    if (!debugPanel.hidden) setDebugOpen(false);
    reset(event);
    stopSession();
    releaseInterpolation();
    releaseFsr();
    unregisterVideoFrame();
  } else { nextVideoScan = 0; syncPlayer(); }
});
document.addEventListener("fullscreenchange", () => {
  nextVideoScan = 0;
  if (video && document.fullscreenElement === video) {
    reset();
    stopSession();
    status = "Native video fullscreen. Showing the original.";
    return;
  }
  if (overlay.hidden || place()) return;
  if (!enabled || fsrEnabled()) {
    restore();
    clearPresentationQueue();
  } else if (lastShown?.still) restore();
  else fallBackForPlayback(undefined, "Fullscreen layout");
});
if (youtubeSite) {
  window.addEventListener("yt-navigate-start", () => { reset(); stopSession(); attach(null, ""); });
  window.addEventListener("yt-navigate-finish", () => { nextVideoScan = 0; syncPlayer(); });
}
window.addEventListener("pagehide", () => { reset(); stopSession(); releaseInterpolation(); releaseFsr(); unregisterVideoFrame(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.output) setOutput(changes.output.newValue);
  if (changes.compare) setCompare(changes.compare.newValue === true);
  if (changes.temporal) setTemporal(changes.temporal.newValue === true);
  if (changes.dlss45) {
    dlss45 = changes.dlss45.newValue === true;
    if (enabled && !fsrEnabled()) { reset(); clearStats(); }
  }
  if (changes.detailBoost) setDetail(detailLevel(changes.detailBoost.newValue));
  if (changes.frameGeneration) setFrameGeneration(changes.frameGeneration.newValue === true);
  if (changes.enabled || changes.upscaler) setEnabled(changes.enabled ? changes.enabled.newValue === true : enabled,
    changes.upscaler ? changes.upscaler.newValue === "fsr" ? "fsr" : "dlss" : upscaler);
});
chrome.storage.local.get({ enabled: false, output: defaultOutput, compare: false, temporal: false, detailBoost: false,
  dlss45: false, frameGeneration: false, upscaler: "dlss" }).then(settings => {
  dlss45 = settings.dlss45 === true;
  setOutput(settings.output);
  setCompare(settings.compare === true);
  setTemporal(settings.temporal === true);
  setDetail(detailLevel(settings.detailBoost));
  setFrameGeneration(settings.frameGeneration === true);
  setEnabled(settings.enabled, settings.upscaler === "fsr" ? "fsr" : "dlss");
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === "dlss-debug") reply(debugSnapshot());
  if (message.type === "dlss-status") reply(metrics());
  if (message.type === "dlss-reset-metrics") { clearStats(); reply(true); }
});
