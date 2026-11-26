const toggle = document.querySelector("#enable");
const outputSelect = document.querySelector("#output");
const upscaler = document.querySelector("#upscaler");
const compare = document.querySelector("#compare");
const temporal = document.querySelector("#temporal");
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
let latestSnapshot;
const settings = await chrome.storage.local.get({ enabled: false, output: defaultOutput, compare: false, temporal: false,
  detailBoost: false, frameGeneration: false, upscaler: "dlss" });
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
temporal.addEventListener("change", () => chrome.storage.local.set({ temporal: temporal.checked }));
generation.checked = settings.frameGeneration;
generation.disabled = false;
generation.addEventListener("change", () => chrome.storage.local.set({ frameGeneration: generation.checked }));
detail.value = String(detailLevel(settings.detailBoost));
function showUpscaler() {
  const fsr = upscaler.value === "fsr";
  detail.disabled = temporal.disabled = fsr;
  document.querySelector("#upscaler-description").textContent = fsr ?
    "AMD FSR 1 · Browser GPU, no helper required" : "NVIDIA DLSS · RTX helper";
}
showUpscaler();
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
      latestSnapshot = report;
      copyDebug.disabled = false;
      debugReport.textContent = formatDebugReport(report);
    }
    const detailUnavailable = report.dlssEnabled && report.detailBoost > report.maxDetailLevel;
    status.textContent = detailUnavailable ? "Update the helper for this Detail boost setting." :
      report.compare && report.playing && report.waitingForTiming && !report.keepOriginal ?
        "Showing the original. Pause to compare a DLSS frame." : report.status;
    const sourceGeneration = !report.dlssEnabled && !report.fsrEnabled && report.generationEnabled;
    timing.hidden = !report.playing || (report.fsrEnabled ? !report.processedVisible :
      sourceGeneration ? !report.generatedFrames : !report.transportMs || !report.nativeMs);
    if (!timing.hidden) {
      const fps = report.generationEnabled && report.generatedFrames && report.sourceFps ?
        `${report.recentOutputFps.toFixed(1)} FPS displayed · ${report.sourceFps.toFixed(1)} FPS source` :
        report.sourceFps ? `${report.recentFps.toFixed(1)} of ${report.sourceFps.toFixed(1)} FPS displayed` :
        `${report.recentFps.toFixed(1)} FPS displayed`;
      const lag = report.outputLagMs ?? report.mediaClockLagMs;
      const lagText = lag ? " · Picture lag " + Math.round(lag.median) + " ms" : "";
      const target = report.outputChoice === autoOutput ? "Auto → " + report.output + " · " : "";
      timing.textContent = report.fsrEnabled || sourceGeneration ? target + fps + lagText : target + fps + " · " +
        (report.streaming ? "Hardware stream · " : "") + "Transfer " +
        Math.round(report.transportMs.median) + " ms · Helper " + Math.round(report.nativeMs.median) + " ms" + lagText;
    }
    generationStatus.hidden = !report.generationEnabled || report.status === "Disabled";
    generationStatus.textContent = report.generationStatus ?? "";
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
    timing.hidden = true;
    generationStatus.hidden = true;
    history.hidden = true;
    latestSnapshot = undefined;
    copyDebug.disabled = true;
    debugReport.textContent = "No report available for this tab.";
  } finally {
    refreshing = false;
  }
}
debug.addEventListener("toggle", () => {
  copyStatus.textContent = "";
  if (debug.open) refresh();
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
