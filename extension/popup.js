const toggle = document.querySelector("#enable");
const outputSelect = document.querySelector("#output");
const upscaler = document.querySelector("#upscaler");
const compare = document.querySelector("#compare");
const temporal = document.querySelector("#temporal");
const dlss45 = document.querySelector("#dlss45");
const generation = document.querySelector("#frame-generation");
const generationStatus = document.querySelector("#generation-status");
const detail = document.querySelector("#detail");
const status = document.querySelector("#status");
const timing = document.querySelector("#timing");
const history = document.querySelector("#history");
const debug = document.querySelector("#debug");
const debugReport = document.querySelector("#debug-report");
const copyDebug = document.querySelector("#copy-debug");
const copyStatus = document.querySelector("#copy-status");
const controls = document.querySelector("#controls");
const tuning = document.querySelector("#tuning");
const openTuning = document.querySelector("#open-tuning");
const back = document.querySelector("#back");
const monitor = document.querySelector(".monitor");
const state = document.querySelector("#state");
const resolution = document.querySelector("#resolution");
const fpsGroup = document.querySelector("#fps-group");
const fps = document.querySelector("#fps");
const summary = debug.querySelector("summary");

function showTuning(open) {
  controls.hidden = open;
  tuning.hidden = !open;
  (open ? back : openTuning).focus();
}
openTuning.addEventListener("click", () => showTuning(true));
back.addEventListener("click", () => showTuning(false));
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || (!debug.open && tuning.hidden)) return;
  event.preventDefault();
  if (debug.open) {
    debug.open = false;
    summary.focus();
  } else showTuning(false);
});

// A static illustration. Keep the popup idle between playback updates.
function drawRibbon() {
  const ctx = document.querySelector("#ribbon").getContext("2d");
  if (!ctx) return;
  ctx.scale(2, 2);
  const glow = ctx.createRadialGradient(322, 40, 0, 322, 40, 125);
  glow.addColorStop(0, "#ff702b50");
  glow.addColorStop(1, "#ff521000");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 354, 122);
  for (let i = 0; i < 38; i++) {
    const t = i / 37;
    const stroke = ctx.createLinearGradient(141, 0, 356, 0);
    stroke.addColorStop(0, "#ff5e1600");
    stroke.addColorStop(.36, "#ff591c55");
    stroke.addColorStop(.67, "#ff6724");
    stroke.addColorStop(.84, "#ffad61");
    stroke.addColorStop(1, "#ff6f2c");
    ctx.strokeStyle = stroke;
    ctx.globalAlpha = .36 + .64 * t;
    ctx.lineWidth = .9;
    ctx.beginPath();
    ctx.moveTo(130, 57 - 49*t);
    ctx.bezierCurveTo(217, 40 - 87*t, 219, 154 + 26*t, 275, 73 + 2*t);
    ctx.bezierCurveTo(311, 29 - 23*t, 322, 4 - 114*t, 385, 44 + 92*t);
    ctx.stroke();
  }
}
drawRibbon();

function renderMonitor(report) {
  const showing = report?.processedVisible && !report.keepOriginal;
  const scaled = showing && (report.fsrEnabled || report.dlssEnabled);
  const height = showing ? (scaled ? report.output : report.inputHeight + "p") : outputSelect.value;
  const sourceOnly = !toggle.checked && generation.checked;
  const mode = showing ? (report.playing ? "Playing" : "Paused") : sourceOnly ? "Frame generation" : "Output target";
  state.textContent = mode;
  monitor.toggleAttribute("data-active", !!showing);
  resolution.textContent = !showing && sourceOnly ? "Source" : height === "2160p" ? "4K" : height === autoOutput ? "Auto" : height;
  const rate = report?.generationEnabled && report.generatedFrames ? report.recentOutputFps : report?.recentFps;
  fpsGroup.hidden = !(showing && report.playing && rate > 0);
  if (!fpsGroup.hidden) fps.textContent = rate.toFixed(1);
  const lag = report?.outputLagMs ?? report?.mediaClockLagMs;
  const info = [];
  if (scaled && report.inputHeight) info.push(report.inputHeight + "p source");
  if (report?.sourceFps && report.generationEnabled) info.push(report.sourceFps.toFixed(1) + " FPS in");
  if (lag) info.push(Math.round(lag.median) + " ms lag");
  timing.hidden = !showing || !report.playing || !info.length;
  timing.textContent = info.join(" · ");
  generationStatus.textContent = report?.generationEnabled && report.generationStatus && report.generationStatus !== "Off" ?
    report.generationStatus : "Target 60 FPS on video below 30 FPS";
}

const metrics = document.querySelector("#metrics");
const technical = document.querySelector("#technical");
function renderStats(report) {
  const source = report.videoHeight ? report.videoWidth + " × " + report.videoHeight : "—";
  const showing = report.processedVisible && !report.keepOriginal;
  const rate = report.generationEnabled && report.generatedFrames ? report.recentOutputFps : report.recentFps;
  const lag = report.outputLagMs ?? report.mediaClockLagMs;
  const values = {
    "source-size": source,
    "shown-size": showing && report.outputHeight ? report.outputWidth + " × " + report.outputHeight : "Original",
    "source-rate": report.playing && report.sourceFps ? report.sourceFps.toFixed(1) : "—",
    "shown-rate": showing && report.playing && rate > 0 ? rate.toFixed(1) : "—",
    lag: showing && report.playing && lag ? Math.round(lag.median) + " ms" : "—",
    dropped: report.browserDrops ?? "—",
    fallbacks: report.fallbacks ?? "—"
  };
  for (const [id, value] of Object.entries(values)) document.getElementById(id).textContent = value;
  metrics.hidden = false;
}

let latestSnapshot;
const settings = await chrome.storage.local.get({ enabled: false, output: defaultOutput, compare: false, temporal: false,
  detailBoost: false, dlss45: false, frameGeneration: false, upscaler: "dlss" });
outputSelect.add(new Option("Auto (up to 4K)", autoOutput));
for (const [value, { label }] of outputProfiles) outputSelect.add(new Option(label, value));
outputSelect.value = settings.output === autoOutput || outputProfiles.has(settings.output) ? settings.output : defaultOutput;
outputSelect.disabled = false;
toggle.checked = settings.enabled;
toggle.disabled = false;
upscaler.value = settings.upscaler === "fsr" ? "fsr" : "dlss";
upscaler.disabled = false;
compare.checked = settings.compare;
compare.disabled = false;
compare.addEventListener("change", () => chrome.storage.local.set({ compare: compare.checked }));
temporal.checked = settings.temporal;
dlss45.checked = settings.dlss45;
dlss45.addEventListener("change", () => {
  showUpscaler();
  chrome.storage.local.set({ dlss45: dlss45.checked });
});
temporal.addEventListener("change", () => chrome.storage.local.set({ temporal: temporal.checked }));
generation.checked = settings.frameGeneration;
generation.disabled = false;
generation.addEventListener("change", () => chrome.storage.local.set({ frameGeneration: generation.checked }));
detail.value = String(detailLevel(settings.detailBoost));
function showUpscaler() {
  const fsr = upscaler.value === "fsr";
  dlss45.disabled = detail.disabled = temporal.disabled = fsr;
  openTuning.hidden = fsr;
  document.querySelector("#upscaler-version").textContent = fsr ?
    `WebGPU port · AMD reference v${fsrReferenceVersion}` :
    `DLSS SDK ${dlssSdkVersion} · ${dlss45.checked ? "DLSS 4.5 preferred" : "Automatic preset"}`;
}
showUpscaler();
renderMonitor();
upscaler.addEventListener("change", () => {
  showUpscaler();
  chrome.storage.local.set({upscaler:upscaler.value});
});
detail.addEventListener("change", () => chrome.storage.local.set({ detailBoost: Number(detail.value) }));
toggle.addEventListener("change", () => chrome.storage.local.set({ enabled: toggle.checked }));
outputSelect.addEventListener("change", () => chrome.storage.local.set({ output: outputSelect.value }));

async function activeReport(type) {
  const [tab] = await chrome.tabs.query({active:true, currentWindow:true});
  const frames = await chrome.runtime.sendMessage({type:"active-video-frames", tabId:tab.id}).catch(() => []) ?? [];
  const results = await Promise.allSettled([...new Set([0, ...frames])].map(frameId =>
    chrome.tabs.sendMessage(tab.id, {type}, {frameId})));
  const reports = results.filter(result => result.status === "fulfilled" && result.value).map(result => result.value);
  const report = reports.find(value => value.processedVisible && value.playing) ?? reports.find(value => value.playing) ??
    reports.find(value => value.processedVisible) ?? reports.find(value => value.hasVideo) ?? reports[0];
  if (!report) throw Error("No video player is accessible in this tab");
  return report;
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const detailed = debug.open;
    const report = await activeReport(detailed ? "dlss-debug" : "dlss-status");
    if (detailed && debug.open) {
      renderStats(report);
      latestSnapshot = report;
      copyDebug.disabled = false;
      debugReport.textContent = formatDebugReport(report);
    }
    const detailUnavailable = report.dlssEnabled && report.detailBoost > report.maxDetailLevel;
    status.textContent = report.dlssEnabled && dlss45.checked && report.dlss45Supported === false ?
      "Update the DLSS helper to select DLSS 4.5." :
      detailUnavailable ? "Update the helper for this Detail boost setting." :
      report.compare && report.playing && report.waitingForTiming && !report.keepOriginal ?
        "Showing the original. Pause to compare a DLSS frame." : report.status;
    if (report.status === "Disabled") status.textContent = "Video enhancement is off";
    renderMonitor(report);
    history.hidden = !report.dlssEnabled || !report.temporal;
    if (!history.hidden) {
      history.textContent = report.temporalSupported === false ? "Update the helper to use temporal DLSS." :
        report.playing && report.historyFrames ? report.historyFrames + " shown with history · " +
          report.historyResets + " resets shown" : report.playing ? "Waiting for continuous frames." :
          report.shownHistory === "reused" ? "This still used frame history." :
          report.shownHistory === "reset" ? "This still used a single frame." : "Frame history builds during playback.";
    }
  } catch {
    status.textContent = "Open or refresh a page with a video.";
    renderMonitor();
    history.hidden = true;
    metrics.hidden = true;
    if (debug.open) technical.open = true;
    latestSnapshot = undefined;
    copyDebug.disabled = true;
    debugReport.textContent = "No report available for this tab.";
  } finally {
    refreshing = false;
  }
}
debug.addEventListener("toggle", () => {
  copyStatus.textContent = "";
  summary.title = debug.open ? "Close playback stats" : "Playback stats";
  summary.setAttribute("aria-label", summary.title);
  if (debug.open) refresh();
  else technical.open = false;
});
copyDebug.addEventListener("click", async () => {
  if (!latestSnapshot) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(latestSnapshot, null, 2));
    copyStatus.textContent = "Copied";
  } catch {
    copyStatus.textContent = "Select the stats above to copy.";
  }
});
refresh();
setInterval(refresh, 500);
