import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { startFixture } from "./fixture-server.mjs";
import { attachInterpolationBench, installInterpolationBenchTransport, startInterpolationBench } from "./interpolation-bench.mjs";
import { inspectMatchedInterpolation } from "./interpolation-inspect.mjs";

const [url = "http://127.0.0.1:18765/tools/local.html", mode = "probe", duration = "12"] = process.argv.slice(2);
const extensionName = JSON.parse(await readFile("extension/manifest.json", "utf8")).name;
const chrome = process.env.DLSS_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const monitorTest = mode === "monitor";
const position = process.env.DLSS_TEST_POSITION;
if (monitorTest && !/^-?\d+,-?\d+$/.test(position ?? "")) throw Error("Set DLSS_TEST_POSITION to x,y on the 4K display");
const profile = resolve(".test", mode === "popup-ui" ? "chrome-popup-ui" : mode === "generation-source" ? "chrome-generation-sites" :
  ["generation-proof", "generation-proof-4k", "generation-proof-720p", "generation-loop", "stream-ui"].includes(mode) ? "chrome-" + mode : "chrome-pipe");
const browser = spawn(chrome, [
  ...(monitorTest ? ["--window-position=" + position, "--window-size=1200,800"] : ["--headless=new"]),
  "--mute-audio", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  "--autoplay-policy=no-user-gesture-required", "--no-first-run",
  "--user-data-dir=" + profile, "about:blank"
], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"], windowsHide: true });
const local = url.startsWith("http://127.0.0.1:18765/");
const embeddedFixture = local && url.endsWith("?site-embed");
const fixtures = [];
const requestedDetail = Number(process.env.DLSS_TEST_DETAIL ?? 0);
const prefer45 = process.env.DLSS_TEST_MODEL === "4.5";

let messageId = 0;
let buffer = "";
const pending = new Map();
const realms = new Map();
const captionRequests = [];
let adapterWarning;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
browser.stdio[4].setEncoding("utf8");
browser.stdio[4].on("data", chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\0")) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.method === "Runtime.executionContextCreated") {
      const contexts = realms.get(message.sessionId) ?? new Map();
      contexts.set(message.params.context.id, message.params.context);
      realms.set(message.sessionId, contexts);
    }
    if (message.method === "Runtime.executionContextsCleared") realms.delete(message.sessionId);
    if (message.method === "Runtime.executionContextDestroyed") {
      realms.get(message.sessionId)?.delete(message.params.executionContextId);
    }
    if (message.method === "Network.responseReceived" &&
        new URL(message.params.response.url).pathname === "/api/timedtext") {
      captionRequests.push(message.params.response.status);
    }
    if (message.method === "Log.entryAdded" && /powerPreference.*requestAdapter\(\)/.test(message.params.entry.text)) {
      adapterWarning = message.params.entry.text;
    }
    if (message.id && pending.has(message.id)) {
      const {resolve, reject, timer} = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    }
  }
});
const call = (method, params = {}, sessionId, timeout = 15000) => new Promise((resolve, reject) => {
  const id = ++messageId;
  pending.set(id, {resolve, reject, timer:setTimeout(() => {
    pending.delete(id);
    reject(Error("CDP did not respond to " + method));
  }, timeout)});
  browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + "\0");
});
let tab;
const run = async (expression, contextId, userGesture = false, timeout = 15000) => {
  const {result, exceptionDetails} = await call("Runtime.evaluate", {
    expression, awaitPromise:true, returnByValue:true, contextId, userGesture
  }, tab, timeout);
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? result.description ?? exceptionDetails.text);
  return result.value;
};

async function setPopup(extensionId, checked, output, compare, temporal, detail, frameGeneration, expectedStatus, backend) {
  const watchTab = tab;
  const {targetId} = await call("Target.createTarget", {
    url:"chrome-extension://" + extensionId + "/popup.html", background:true
  });
  ({sessionId:tab} = await call("Target.attachToTarget", {targetId, flatten:true}));
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await run("Boolean(document.querySelector('#enable:enabled'))")) break;
      await delay(100);
    }
    if (expectedStatus) {
      let status;
      for (let attempt = 0; attempt < 24; attempt++) {
        status = await run("document.querySelector('#status').textContent");
        if (status === expectedStatus) break;
        await delay(150);
      }
      if (status !== expectedStatus) {
        const diagnosis = await run(`(async () => {
          const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
          const frames = tab && await chrome.runtime.sendMessage({type:"active-video-frames",tabId:tab.id}).catch(error => error.message);
          const report = tab && await chrome.tabs.sendMessage(tab.id,{type:"dlss-status"},{frameId:0}).catch(error => error.message);
          return {tab,frames,report};
        })()`);
        throw Error("Wrong video status in popup: " + status + " " + JSON.stringify(diagnosis));
      }
    }
    if (mode === "debug-ui") {
      await run("document.querySelector('#debug summary').click()");
      for (let i = 0; i < 25 && !await run("!document.querySelector('#copy-debug').disabled"); i++) await delay(100);
      const report = await run("document.querySelector('#debug-report').textContent");
      if (!report.includes("Media clock lag") || !report.includes("Helper drops")) throw Error("Popup debug report unavailable: " + report);
      // Check the exported snapshot without replacing the user's clipboard.
      await run(`Object.defineProperty(navigator.clipboard, "writeText", {value:async value => {
        globalThis.testSnapshot = JSON.parse(value);
      }});
      document.querySelector("#copy-debug").click();`);
      if (!await run("Number.isFinite(testSnapshot.delivered) && 'nativeMs' in testSnapshot && 'mediaClockLagMs' in testSnapshot")) {
        throw Error("JSON export missing playback metrics");
      }
    }
    return await run(`(async () => {
      const button = document.querySelector("#enable:enabled");
      const selector = document.querySelector("#output:enabled");
      const comparison = document.querySelector("#compare:enabled");
      const history = document.querySelector("#temporal");
      const detailControl = document.querySelector("#detail");
      const model = document.querySelector("#dlss45");
      const backend = ${JSON.stringify(backend)};
      const upscaler = document.querySelector("#upscaler:enabled");
      if (backend && upscaler.value !== backend) {
        upscaler.value = backend;
        upscaler.dispatchEvent(new Event("change", {bubbles:true}));
      }
      if (upscaler.value === "fsr" && (!history.disabled || !detailControl.disabled || !model.disabled)) throw Error("DLSS options active in FSR mode");
      if (upscaler.value === "dlss" && model.checked !== ${prefer45}) model.click();
      const generation = document.querySelector("#frame-generation:enabled");
      if (!button || !selector || !comparison || !history || !detailControl || !generation) throw Error("Popup controls unavailable");
      const previousOutput = selector.value;
      const output = ${JSON.stringify(output)};
      if (output && output !== selector.value) {
        selector.value = output;
        selector.dispatchEvent(new Event("change", {bubbles:true}));
      }
      if (button.checked !== ${checked}) button.click();
      if (typeof ${compare} === "boolean" && comparison.checked !== ${compare}) comparison.click();
      if (typeof ${temporal} === "boolean" && history.checked !== ${temporal}) history.click();
      if (typeof ${frameGeneration} === "boolean" && generation.checked !== ${frameGeneration}) generation.click();
      if (typeof ${detail} === "number" && Number(detailControl.value) !== ${detail}) {
        detailControl.value = String(${detail});
        detailControl.dispatchEvent(new Event("change", {bubbles:true}));
      }
      return { enabled:button.checked, output:selector.value, previousOutput, compare:comparison.checked,
        temporal:history.checked, detail:Number(detailControl.value), frameGeneration:generation.checked };
    })()`);
  } finally {
    tab = watchTab;
    await call("Target.closeTarget", {targetId});
  }
}

try {
  if (local) {
    fixtures.push(await startFixture());
    fixtures.push(await startFixture(18766));
  }
  const {id} = await call("Extensions.loadUnpacked", {path:resolve("extension")});
  console.log({extensionId:id});
  if (mode === "install") {
    const register = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", "tools/install-native.ps1", "-ExtensionId", id], {stdio:"inherit"});
    if (register.status !== 0) throw Error("Native host registration failed");
  }
  const {targetId} = await call("Target.createTarget", {url:"about:blank"});
  ({sessionId:tab} = await call("Target.attachToTarget", {targetId, flatten:true}));
  await call("Runtime.enable", {}, tab);
  await call("Network.enable", {}, tab);
  if (mode === "generation-source" || mode === "fsr-ui") await setPopup(id, false, undefined, false, false, 0, false, undefined, "dlss");
  if (monitorTest) await call("Page.bringToFront", {}, tab);
  await call("Page.navigate", {url}, tab);
  let isolated;
  for (let i = 0; i < 50; i++) {
    isolated = [...(realms.get(tab)?.values() ?? [])].find(context => context.name === extensionName);
    if (isolated && (embeddedFixture || await run("Boolean(document.querySelector('video'))").catch(() => false))) break;
    await delay(200);
  }
  if (!isolated) throw Error("Extension context missing: " + JSON.stringify(await run("({url:location.href,title:document.title,text:document.body?.innerText.slice(0,200)})")));
  if (process.env.DLSS_TEST_FIXED_DELAY === "1") await run("updateStreamDelay = () => {}", isolated.id);
  if (!local) {
    let contentReady = false;
    const contentTimeout = monitorTest ? 150 : 60;
    for (let elapsed = 0; elapsed < contentTimeout; elapsed++) {
      contentReady = await run(`(() => {
        const p = document.querySelector("#movie_player");
        const v = p?.querySelector("video");
        if (p?.matches(".ad-showing, .ad-interrupting")) {
          if (v?.paused && !document.hidden) { v.muted = true; v.play().catch(() => {}); }
          const skip = [...p.querySelectorAll(".ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button")]
            .find(button => button.checkVisibility() && !button.disabled);
          skip?.click();
          return false;
        }
        return p && v?.readyState >= 2;
      })()`);
      if (contentReady) break;
      if (monitorTest && elapsed === 30) {
        console.log({waitingForVideo:await run(`(() => {
          const p=document.querySelector("#movie_player"), v=p?.querySelector("video");
          return {ad:p?.matches(".ad-showing,.ad-interrupting"), hidden:document.hidden,
            readyState:v?.readyState, paused:v?.paused, time:v?.currentTime};
        })()`)});
      }
      if (monitorTest && elapsed === 60 && await run(`(() => {
        const p = document.querySelector("#movie_player");
        return p?.matches(".ad-showing,.ad-interrupting") && p.querySelector("video")?.currentTime < 0.1;
      })()`)) {
        await call("Page.reload", {}, tab);
        await delay(1500);
      }
      await delay(1000);
    }
    if (!contentReady) throw Error("YouTube did not present the requested video in " + contentTimeout + " seconds: " +
      await run('document.querySelector("#movie_player")?.className ?? document.title'));
    if (monitorTest) await call("Page.bringToFront", {}, tab);
    const state = await run(`(() => {
      const player = document.querySelector("#movie_player");
      const video = document.querySelector("video");
      if (video) {
        video.muted = true;
        const start = new URLSearchParams(location.search).get("t");
        if (/^[0-9]+s?$/.test(start ?? "") && !player?.matches(".ad-showing, .ad-interrupting")) {
          video.currentTime = Number.parseInt(start, 10);
        }
        video.play().catch(() => {});
      }
      const quality = ${mode === "source-ladder" ? '"tiny"' : '"hd1080"'};
      player?.setPlaybackQualityRange?.(quality, quality);
      return {title:document.title, state:player?.getPlayerState?.(), text:document.body.innerText.slice(0,180)};
    })()`);
    console.log(state);
    await delay(1500);
  }
  let frame;
  const {frameTree} = await call("Page.getFrameTree", {}, tab);
  const videoFrameId = embeddedFixture ? frameTree.childFrames?.[0]?.frame.id : frameTree.frame.id;
  for (let attempt = 0; attempt < 30; attempt++) {
    isolated = [...(realms.get(tab)?.values() ?? [])].find(context =>
      context.name === extensionName && context.auxData?.frameId === videoFrameId);
    if (isolated && (!embeddedFixture || await run("Boolean(document.querySelector('video'))", isolated.id))) break;
    await delay(150);
  }
  if (!isolated) throw Error("Main-frame extension context unavailable after navigation");
  if (mode === "cadence") {
    const cadence = await run(`new Promise(resolve => {
      const video = document.querySelector("video");
      const samples = [];
      let previous, request;
      const done = () => {
        video?.cancelVideoFrameCallback(request);
        samples.sort((a,b) => a-b);
        resolve({title:document.title, duration:video?.duration, width:video?.videoWidth,
          height:video?.videoHeight, fps:samples.length ? 1 / samples[Math.floor(samples.length / 2)] : null});
      };
      const timer = setTimeout(done, 4000);
      function sample(_, frame) {
        if (previous && frame.mediaTime > previous.mediaTime && frame.presentedFrames > previous.presentedFrames) {
          samples.push((frame.mediaTime - previous.mediaTime) / (frame.presentedFrames - previous.presentedFrames));
        }
        previous = frame;
        if (samples.length < 30) request = video.requestVideoFrameCallback(sample);
        else { clearTimeout(timer); done(); }
      }
      if (video) request = video.requestVideoFrameCallback(sample);
    })`);
    console.log({cadence});
    if (!cadence.fps) throw Error("No decoded frames for the cadence probe");
  } else {
    frame = await run(`(async () => {
      const video = document.querySelector("video");
      if (!video) return {error:"No video element"};
      try {
        const frame = await proveFrame(video);
        const source = new VideoFrame(video, {timestamp:0});
        try { return {...frame, format:source.format, colorSpace:source.colorSpace.toJSON()}; }
        finally { source.close(); }
      } catch (e) {
        return {error:e.message, dimensions:[video.videoWidth,video.videoHeight], mediaError:video.error?.message};
      }
    })()`, isolated.id);
    console.log(JSON.stringify({frame}, null, 2));
  }

  if (mode === "fsr-ui" || mode === "generation-source") {
    await run(`(() => {
      globalThis.framegenInputChecks = 0;
      globalThis.framegenInputMismatch = false;
      const draw = FrameInterpolator.prototype.draw;
      FrameInterpolator.prototype.draw = function(next, ...args) {
        const rendered = draw.call(this, next, ...args);
        if (rendered && enabled) {
          framegenInputChecks++;
          const {width, height} = outputProfiles.get(output);
          framegenInputMismatch ||= [this.previous, next].some(frame =>
            frame.displayWidth !== width || frame.displayHeight !== height);
        }
        return rendered;
      };
    })()`, isolated.id);
  }
  if (mode === "popup-ui") {
    if (!local) throw Error("Use the local 24 FPS fixture for the popup test");
    const watchTab = tab;
    const {targetId} = await call("Target.createTarget", {
      url:"chrome-extension://" + id + "/popup.html", background:true
    });
    ({sessionId:tab} = await call("Target.attachToTarget", {targetId, flatten:true}));
    try {
      const waitFor = async expression => {
        for (let attempt = 0; attempt < 320; attempt++) {
          if (await run(expression)) return;
          await delay(100);
        }
        throw Error("Popup did not reach " + expression + " " + await run("document.body.innerText"));
      };
      const capture = async name => {
        await delay(300);
        // The background popup can have throttled transitions in headless Chrome.
        await run("document.getAnimations().forEach(animation => animation.finish())");
        const size = await run(`({width:document.body.offsetWidth,height:document.body.offsetHeight,
          spill:document.body.scrollWidth > document.body.offsetWidth,
          controls:[...document.querySelectorAll("select, button, input, summary")].filter(el =>
            el.getClientRects().length && el.getBoundingClientRect().right > document.body.offsetWidth).map(el => el.id)})`);
        if (size.spill || size.controls.length || size.height > 600) throw Error("Popup overflow " + JSON.stringify(size));
        const {data} = await call("Page.captureScreenshot", {format:"png",captureBeyondViewport:true,
          clip:{x:0, y:0, width:size.width, height:size.height, scale:1}}, tab);
        await writeFile(resolve(".test", "popup-" + name + ".png"), Buffer.from(data, "base64"));
        console.log(name, size.width, size.height);
      };
      await waitFor("!!document.querySelector('#enable:enabled')");
      await run("chrome.storage.local.clear()");
      await call("Page.reload", {}, tab);
      await delay(400);
      await waitFor("!!document.querySelector('#enable:enabled')");
      const checkVersion = async expected => {
        const label = await run("document.querySelector('#upscaler-version').innerText");
        if (label !== expected) throw Error("Unexpected upscaler version label " + label);
      };
      await checkVersion("DLSS SDK 310.9.16 · Automatic preset");
      await capture("home");
      await run("document.querySelector('#open-tuning').click()");
      await waitFor("document.querySelector('#back').offsetHeight > 0");
      await run("document.querySelector('#dlss45').click(); document.querySelector('#temporal').click()");
      await capture("settings");
      await run("document.querySelector('#back').click()");
      await run(`const picker = document.querySelector('#upscaler'); picker.value='fsr';
        picker.dispatchEvent(new Event('change')); document.querySelector('#enable').click();
        document.querySelector('#frame-generation').click();`);
      await waitFor("document.querySelector('#open-tuning').hidden && !document.querySelector('#fps-group').hidden");
      await delay(5200);
      await checkVersion("WebGPU port · AMD reference v1.20210629");
      await capture("fsr");
      await run("document.querySelector('#debug summary').click()");
      await waitFor("!document.querySelector('#copy-debug').disabled");
      await capture("stats");
      await run("document.querySelector('#debug summary').click(); document.querySelector('#compare').click()");
      if (process.env.DLSS_TEST_GENERATION_UI === "1") {
        await run("picker.value='dlss'; picker.dispatchEvent(new Event('change'))");
        await waitFor("document.querySelector('#status').textContent.includes('DLSS Super Resolution active')");
        await delay(5200);
        await checkVersion("DLSS SDK 310.9.16 · DLSS 4.5 preferred");
        await capture("dlss");
        await run("picker.value='fsr'; picker.dispatchEvent(new Event('change'))");
      }
      const saved = await run("chrome.storage.local.get(null)");
      if (!saved.enabled || !saved.frameGeneration || saved.upscaler !== 'fsr' || !saved.dlss45 ||
          !saved.temporal || !saved.compare) throw Error("Popup settings failed to persist");
    } finally {
      await run("chrome.storage.local.clear()").catch(() => {});
      tab = watchTab;
      await call("Target.closeTarget", {targetId});
    }
  } else if (mode === "generation-proof") {
    await call("Log.enable", {}, tab);
    const result = await run(`(async () => {
      const width = 256, height = 144;
      const canvas = document.createElement("canvas"), sample = document.createElement("canvas");
      canvas.width = sample.width = width;
      canvas.height = sample.height = height;
      const output = sample.getContext("2d", {willReadFrequently:true});
      const renderer = await FrameInterpolator.create(canvas, error => console.error(error));
      const texture = (x, y) => Math.round(126 + 39 * Math.sin(x / 3.4 + y / 9) +
        36 * Math.cos(x / 5.3 + y / 2.9) + 19 * Math.sin(x / 11 - y / 5));
      function picture(shift, fill) {
        const image = output.createImageData(width, height);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const value = fill ?? texture(x - shift, y);
          image.data.set([value,value,value,255], 4 * (y * width + x));
        }
        output.putImageData(image, 0, 0);
        return new VideoFrame(sample, {timestamp:0});
      }
      function generated(next, a, b, alpha) {
        if (!renderer.draw(next, a, b, alpha)) throw Error("Missing frame pair");
        output.drawImage(canvas, 0, 0);
        return output.getImageData(0, 0, width, height).data;
      }
      const start = picture(0), finish = picture(9);
      renderer.reset();
      renderer.remember(start, 1);
      const first = generated(finish, 1, 2, 1 / 3), second = generated(finish, 1, 2, 2 / 3);
      let warped = 0, blend = 0, difference = 0, count = 0;
      for (let y = 24; y < height - 24; y++) for (let x = 24; x < width - 24; x++) {
        const i = 4 * (y * width + x), expected = texture(x - 3, y);
        warped += Math.abs(first[i] - expected);
        blend += Math.abs(texture(x, y) * (2 / 3) + texture(x - 9, y) / 3 - expected);
        difference += Math.abs(first[i] - second[i]);
        count++;
      }
      // A camera pan should keep travelling in the same direction across tile boundaries.
      let panError = 0, panSamples = 0;
      for (const [index, shift] of [-11, -6, 4, 7, 12].entries()) {
        const next = picture(shift);
        renderer.reset();
        renderer.remember(start, 100 + 2 * index);
        const mid = generated(next, 100 + 2 * index, 101 + 2 * index, 0.5);
        for (let y = 24; y < height - 24; y++) for (let x = 24; x < width - 24; x++) {
          panError += Math.abs(mid[4 * (y * width + x)] - texture(x - shift / 2, y));
          panSamples++;
        }
        next.close();
      }
      const black = picture(0, 0), white = picture(0, 255);
      renderer.reset();
      renderer.remember(black, 3);
      const cutBefore = generated(white, 3, 4, 0.33)[0], cutAfter = generated(white, 3, 4, 0.66)[0];
      // Nearly identical BT.709 luma, but a hard cut in chroma.
      function solid(color) {
        output.fillStyle = color;
        output.fillRect(0, 0, width, height);
        return new VideoFrame(sample, {timestamp:0});
      }
      const red = solid("#ff0000"), green = solid("#004c00");
      renderer.reset();
      renderer.remember(red, 11);
      const redBefore = generated(green, 11, 12, 0.45)[0], redAfter = generated(green, 11, 12, 0.55)[0];
      red.close();
      green.close();
      const field = picture(0, 230);
      output.fillStyle = "#6b1414";
      output.font = "bold 36px sans-serif";
      output.fillText("ON SCREEN", 25, 84);
      const titlePixels = output.getImageData(0, 0, width, height).data;
      const title = new VideoFrame(sample, {timestamp:0});
      renderer.reset();
      renderer.remember(field, 5);
      const titleDraw = generated(title, 5, 6, 0.5);
      renderer.reset();
      renderer.remember(title, 7);
      const titleGone = generated(field, 7, 8, 0.5);
      let titleError = 0, disappearanceError = 0, titleCount = 0;
      for (let i = 0; i < titlePixels.length; i += 4) {
        if (titlePixels[i + 1] > 95) continue;
        titleError += Math.abs(titleDraw[i + 1] - titlePixels[i + 1]);
        disappearanceError += Math.abs(titleGone[i + 1] - 230);
        titleCount++;
      }
      for (const frame of [start, finish, black, white, field, title]) frame.close();
      const adapter = renderer.device.adapterInfo;
      renderer.destroy();
      return {panError:panError/panSamples, warped:warped/count, blend:blend/count, difference:difference/count, cutBefore, cutAfter,
        redBefore, redAfter, titleError:titleError/titleCount, disappearanceError:disappearanceError/titleCount,
        adapter:{vendor:adapter?.vendor, architecture:adapter?.architecture, fallback:adapter?.isFallbackAdapter}};
    })().catch(error => ({error:error.message ?? String(error)}))`, isolated.id);
    console.log(JSON.stringify(result));
    if (result.error) throw Error(result.error);
    if (adapterWarning) throw Error(adapterWarning);
    if (!(result.panError < 2) || result.warped >= result.blend || result.difference < 5 || result.cutBefore > 5 || result.cutAfter < 250 ||
        !(result.redBefore > 250 && result.redAfter < 5 && result.titleError < 4 && result.disappearanceError < 4)) {
      throw Error("Motion interpolation, cut handling, or overlay protection failed");
    }
  } else if (mode === "generation-proof-4k" || mode === "generation-proof-720p") {
    const result = await run(`(async () => {
      const width = ${mode === "generation-proof-4k" ? 3840 : 1280}, height = width * 9 / 16, margin = 160;
      const canvas = document.createElement("canvas"), sample = document.createElement("canvas");
      canvas.width = sample.width = width;
      canvas.height = sample.height = height;
      const output = sample.getContext("2d", {willReadFrequently:true});
      const renderer = await FrameInterpolator.create(canvas, error => console.error(error));
      const crop = {x: width / 2 - 256, y: height / 2 - 144, w: 512, h: 288};
      const reference = document.createElement("canvas");
      reference.width = width;
      reference.height = height;
      const ref = reference.getContext("2d", {willReadFrequently:true});
      // Several incommensurate periods keep the match unambiguous; a single
      // sinusoid can lock onto a neighbouring period instead of the true shift.
      function makeTexture(scale) {
        const texture = document.createElement("canvas");
        texture.width = width + 2 * margin;
        texture.height = height + 2 * margin;
        const tex = texture.getContext("2d", {willReadFrequently:true});
        const image = tex.createImageData(texture.width, texture.height);
        const data = image.data;
        const period = scale * 6.25;
        const tau = 6.283185307179586;
        const edgeX = texture.width * 0.41, edgeY = texture.height * 0.63;
        for (let y = 0; y < texture.height; y++) {
          const row = y * texture.width;
          for (let x = 0; x < texture.width; x++) {
            const value = Math.round(Math.max(0, Math.min(255, 126 +
              30 * Math.sin(tau * (0.90 * x + 0.44 * y) / period) +
              20 * Math.sin(tau * (-0.50 * x + 0.86 * y) / (period * 1.83)) +
              14 * Math.sin(tau * (0.70 * x - 0.70 * y) / (period * 3.1)) +
              34 * Math.tanh((x - edgeX) / 180) +
              24 * Math.tanh((y - edgeY) / 140))));
            const i = 4 * (row + x);
            data[i] = data[i + 1] = data[i + 2] = value;
            data[i + 3] = 255;
          }
        }
        tex.putImageData(image, 0, 0);
        return texture;
      }
      function picture(texture, sx, sy, title = false) {
        output.clearRect(0, 0, width, height);
        output.drawImage(texture, -margin - sx, -margin - sy);
        if (title) {
          output.fillStyle = "#ff2030";
          output.fillRect(crop.x + 224, crop.y + 76, 48, 24);
        }
        return new VideoFrame(sample, {timestamp:0});
      }
      function referencePixels(texture, sx, sy, alpha) {
        ref.clearRect(0, 0, width, height);
        ref.drawImage(texture, -margin - sx * alpha, -margin - sy * alpha);
        return ref.getImageData(crop.x, crop.y, crop.w, crop.h).data;
      }
      function generated(next, a, b, alpha) {
        if (!renderer.draw(next, a, b, alpha)) throw Error("Missing frame pair");
        output.drawImage(canvas, 0, 0);
        return output.getImageData(crop.x, crop.y, crop.w, crop.h).data;
      }
      let nextId = 1;
      function measure(texture, sx, sy) {
        const id = nextId;
        nextId += 2;
        const start = picture(texture, 0, 0);
        const finish = picture(texture, sx, sy);
        const truth = referencePixels(texture, sx, sy, 0.5);
        renderer.reset();
        renderer.remember(start, id);
        const mid = generated(finish, id, id + 1, 0.5);
        let error = 0;
        for (let i = 0; i < mid.length; i += 4) error += Math.abs(mid[i] - truth[i]);
        const result = error / (crop.w * crop.h);
        start.close(); finish.close();
        return result;
      }
      const cases = [];
      for (const scale of [4, 16]) {
        const texture = makeTexture(scale);
        for (const [sx, sy] of [[-11,0],[-6,0],[4,0],[7,0],[12,0],[7,-5],[-9,6],[26,6],[-36,8]]) {
          cases.push({kind:scale === 4 ? "stress" : "realistic",
            scale, sx, sy, error:measure(texture, sx, sy)});
        }
        const sx = 3.5, sy = -2.5;
        cases.push({kind:"subpixel", scale, sx, sy, error:measure(texture, sx, sy)});
      }
      // Anime-style line art: straight strokes over a low-contrast pan.
      function makeLineTexture(lineWidth) {
        const texture = document.createElement("canvas");
        texture.width = width + 2 * margin;
        texture.height = height + 2 * margin;
        const tex = texture.getContext("2d", {willReadFrequently:true});
        const image = tex.createImageData(texture.width, texture.height);
        const data = image.data;
        const tau = 6.283185307179586;
        for (let y = 0; y < texture.height; y++) {
          const row = y * texture.width;
          for (let x = 0; x < texture.width; x++) {
            const value = Math.round(Math.max(0, Math.min(255, 215 +
              14 * Math.sin(tau * (0.9 * x + 0.44 * y) / 40) +
              11 * Math.sin(tau * (-0.5 * x + 0.86 * y) / 73) +
              8 * Math.sin(tau * (0.7 * x - 0.7 * y) / 127))));
            const i = 4 * (row + x);
            data[i] = data[i + 1] = data[i + 2] = value;
            data[i + 3] = 255;
          }
        }
        tex.putImageData(image, 0, 0);
        tex.fillStyle = "#181818";
        for (const offset of [64, 170, 305, 410]) {
          tex.fillRect(margin + crop.x + offset, 0, lineWidth, texture.height);
        }
        for (const offset of [52, 133, 218]) {
          tex.fillRect(0, margin + crop.y + offset, texture.width, lineWidth);
        }
        tex.strokeStyle = tex.fillStyle;
        tex.lineWidth = lineWidth;
        tex.beginPath();
        tex.moveTo(margin + crop.x + 242, margin + crop.y + 149);
        tex.lineTo(margin + crop.x + 286, margin + crop.y + 193);
        tex.stroke();
        return texture;
      }
      function strokeMetrics(truth, mid, dx, dy) {
        const ink = value => Math.max(0, 180 - value);
        let centroid = 0, measured = 0, missing = 0, maxMass = 0;
        function profile(axis, center, start, end) {
          let truthSum = 0, truthWeight = 0, midSum = 0, midWeight = 0;
          const middle = Math.round(center);
          for (let along = start; along < end; along++) {
            for (let cross = middle - 10; cross <= middle + 10; cross++) {
              const x = axis === "y" ? along : cross + (axis === "diagonal" ? along : 0);
              const y = axis === "y" ? cross : along;
              const i = 4 * (y * crop.w + x);
              const t = ink(truth[i]), m = ink(mid[i]);
              truthSum += cross * t;
              truthWeight += t;
              midSum += cross * m;
              midWeight += m;
            }
          }
          if (truthWeight < 1) throw Error("Line-art reference is missing a stroke");
          maxMass = Math.max(maxMass, Math.abs(midWeight - truthWeight) / truthWeight);
          if (midWeight < 1) { missing++; return; }
          centroid += Math.abs(midSum / midWeight - truthSum / truthWeight);
          measured++;
        }
        for (const offset of [64, 170, 305, 410]) profile("x", offset - dx, 90, 130);
        for (const offset of [52, 133, 218]) profile("y", offset - dy, 90, 130);
        profile("diagonal", 93 + dy - dx, 166, 180);
        return {centroid:centroid / Math.max(1, measured), mass:maxMass, missing};
      }
      const lineArt = [];
      const alphas = [1 / 3, 0.5, 2 / 3];
      for (const lineWidth of [2, 4, 6]) {
        const texture = makeLineTexture(lineWidth);
        for (const [sx, sy] of [[2,1],[-4,3],[7,4],[12,0],[3.5,-2.5]]) {
          const id = nextId;
          nextId += 2;
          const start = picture(texture, 0, 0);
          const finish = picture(texture, sx, sy);
          renderer.reset();
          renderer.remember(start, id);
          for (const alpha of alphas) {
            const truth = referencePixels(texture, sx, sy, alpha);
            const mid = generated(finish, id, id + 1, alpha);
            lineArt.push({lineWidth, sx, sy, alpha, ...strokeMetrics(truth, mid, sx * alpha, sy * alpha)});
          }
          start.close(); finish.close();
        }
        const truth = referencePixels(texture, 0, 0, 0);
        const erased = strokeMetrics(truth, new Uint8ClampedArray(truth.length).fill(255), 0, 0);
        if (erased.missing !== 8 || erased.mass !== 1) throw Error("Erased strokes escaped detection");
      }
      const shift = 18 * width / 512;
      cases.push({kind:"matched", scale:60, sx:shift, sy:0, error:measure(makeTexture(60), shift, 0)});
      const backdrop = makeTexture(16);
      const unmarked = picture(backdrop, 0, 0);
      const marked = picture(backdrop, 5.25, -3.5, true);
      const title = (start, finish, id) => {
        renderer.reset();
        renderer.remember(start, id);
        const pixel = 4 * (88 * crop.w + 248);
        return [1 / 3, 2 / 3].map(alpha => {
          const image = generated(finish, id, id + 1, alpha);
          return image[pixel] - image[pixel + 2];
        });
      };
      const [appearsBefore, appearsAfter] = title(unmarked, marked, nextId);
      const [disappearsBefore, disappearsAfter] = title(marked, unmarked, nextId + 2);
      unmarked.close();
      marked.close();
      const adapter = renderer.device.adapterInfo;
      renderer.destroy();
      const maxCentroid = Math.max(...lineArt.map(item => item.centroid));
      const maxMass = Math.max(...lineArt.map(item => item.mass));
      return {cases, lineArt, maxCentroid, maxMass, appearsBefore, appearsAfter, disappearsBefore, disappearsAfter,
        adapter:{vendor:adapter?.vendor, architecture:adapter?.architecture, fallback:adapter?.isFallbackAdapter}};
    })().catch(error => ({error:error.message ?? String(error)}))`, isolated.id, false, 180000);
    console.log(JSON.stringify(result));
    if (result.error) throw Error(result.error);
    if (adapterWarning) throw Error(adapterWarning);
    const failed = result.cases.filter(item => !Number.isFinite(item.error) || item.error >= 2);
    if (failed.length) throw Error("Pan interpolation missed its error budget: " + JSON.stringify(failed));
    const lineFailed = result.lineArt.filter(item => item.missing || !Number.isFinite(item.centroid) ||
      !Number.isFinite(item.mass) || item.centroid >= 1 || item.mass >= 0.35);
    if (lineFailed.length) throw Error("Line-art regression: " + JSON.stringify(lineFailed));
    if (Math.abs(result.appearsBefore) > 8 || result.appearsAfter < 175 ||
        result.disappearsBefore < 175 || Math.abs(result.disappearsAfter) > 8) {
      throw Error("Pan blending did not preserve the nearest title state");
    }
  } else if (mode === "fsr-ui") {
    const {edge, peak} = await run(`(async () => {
      const source = document.createElement("canvas"), target = document.createElement("canvas");
      source.width = source.height = 16;
      target.width = target.height = 32;
      const paint = source.getContext("2d");
      paint.fillStyle = "#303030"; paint.fillRect(0, 0, 16, 16);
      paint.fillStyle = "#a0a0a0"; paint.fillRect(8, 0, 8, 16);
      const renderer = await FsrUpscaler.create(target), frame = new VideoFrame(source, {timestamp:0});
      try {
        renderer.draw(frame);
        const sample = document.createElement("canvas").getContext("2d", {willReadFrequently:true});
        sample.drawImage(target, 0, 0);
        const edge = [...sample.getImageData(12, 10, 8, 1).data].filter((_, i) => i % 4 === 0);
        // At 1:1 an isolated eight-level speck should not gain contrast.
        target.width = target.height = 16;
        paint.fillStyle = "#808080"; paint.fillRect(0, 0, 16, 16);
        paint.fillStyle = "#888888"; paint.fillRect(8, 8, 1, 1);
        const noisy = new VideoFrame(source, {timestamp:1});
        try {
          if (!renderer.draw(noisy)) throw Error("FSR noise check skipped");
          sample.drawImage(target, 0, 0);
          return {edge, peak:sample.getImageData(8, 8, 1, 1).data[0]};
        } finally { noisy.close(); }
      } finally { frame.close(); renderer.destroy(); }
    })()`, isolated.id);
    const expected = [48,48,44,58,151,164,160,160];
    if (Math.abs(peak - 136) > 2) throw Error("FSR amplified a speck: " + peak);
    if (edge.some((value,i) => Math.abs(value - expected[i]) > 3)) throw Error("Unexpected FSR edge: " + edge);
    await run("globalThis.helperStarts = 0; const originalStart = startSession; startSession = () => { helperStarts++; originalStart(); };", isolated.id);
    async function waitForFsr(expression) {
      for (let i = 0; i < 100; i++) {
        if (await run(expression, isolated.id)) return;
        await delay(100);
      }
      throw Error("FSR check failed: " + expression + " " + JSON.stringify(await run("debugSnapshot()", isolated.id)));
    }
    try {
      await setPopup(id, true, "1440p", true, undefined, undefined, false, undefined, "fsr");
      await waitForFsr("lastShown && !fsrCanvas.hidden && !overlay.hidden && fsrCanvas.height === 1440 && processedLabel.textContent === 'FSR 1'");
      await run("clearStats()", isolated.id);
      await delay(5000);
      const plain = await run("debugSnapshot()", isolated.id);
      if (!plain.fsrEnabled || plain.helperReady || plain.submitted || plain.deliveredFps < 18) throw Error("FSR delivery failed");
      await setPopup(id, true, "2160p", true, undefined, undefined, true, "AMD FSR 1 upscaling active");
      await waitForFsr("canvas.height === 2160 && stats.generated >= 10 && !overlay.hidden");
      if (!await run("framegenInputChecks > 0 && !framegenInputMismatch", isolated.id)) throw Error("FSR frame generation requires two upscaled inputs");
      await run("clearStats()", isolated.id);
      await delay(5000);
      const combined = await run("debugSnapshot()", isolated.id);
      if (!combined.generatedFrames || combined.presentationOrderDrops || await run("helperStarts", isolated.id)) throw Error("FSR plus generation failed");
      console.log(JSON.stringify({plain,combined}));
      await run("video.pause()", isolated.id);
      await waitForFsr("lastShown?.still && !overlay.hidden && !fsrCanvas.hidden");
      if (process.env.DLSS_TEST_GENERATION_UI === "1") {
        await run("video.play()", isolated.id);
        await setPopup(id, true, "1440p", true, false, 0, false, undefined, "dlss");
        await waitForFsr("session?.ready && stats.delivered >= 2 && !fsrRenderer && fsrCanvas.hidden");
        await setPopup(id, true, "1440p", true, undefined, undefined, false, undefined, "fsr");
        await waitForFsr("!session && lastShown && !fsrCanvas.hidden && status === fsrActiveStatus");
      }
      await setPopup(id, false, undefined, false, undefined, undefined, false);
      await run('FsrUpscaler.create = async () => { throw Error("Hardware WebGPU is unavailable"); }', isolated.id);
      await setPopup(id, true, undefined, false, undefined, undefined, false);
      await run("video.play()", isolated.id);
      await waitForFsr("fsrError && overlay.hidden && !session && !video.paused && status.includes('Hardware WebGPU is unavailable')");
    } finally {
      await setPopup(id, false, undefined, false, false, 0, false, undefined, "dlss");
    }
    await waitForFsr("!session && !fsrRenderer && overlay.hidden");
  } else if (mode === "generation-loop") {
    if (!local) throw Error("Use the local 24 FPS fixture for the loop test");
    const backend = process.env.DLSS_TEST_BACKEND ?? "source";
    if (!["source", "dlss", "fsr"].includes(backend)) throw Error("Unknown playback backend");
    await setPopup(id, backend !== "source", "2160p", false, false, requestedDetail, true, undefined,
      backend === "fsr" ? "fsr" : "dlss");
    try {
      for (let i = 0; i < 300; i++) {
        if (await run("stats.generated >= 15 && !overlay.hidden", isolated.id)) break;
        await delay(100);
      }
      if (!await run("stats.generated >= 15", isolated.id)) {
        throw Error("Frame generation inactive: " + JSON.stringify(await run("debugSnapshot()", isolated.id)));
      }
      await run("video.currentTime = video.duration - 6", isolated.id);
      const sample = await run(`new Promise(resolve => {
        const start = performance.now();
        let previous, lastTime, lastClock, loop, resumed, rewinds = 0, visible = 0;
        const steps = [], gaps = [];
        clearStats();
        function observe(now) {
          const clock = video.currentTime;
          if (clock < lastClock - 1) {
            loop = now;
            previous = lastTime = undefined;
          }
          lastClock = clock;
          const media = generatedCanvas.hidden ? lastShown?.media : generatedMedia;
          if (!video.seeking && !overlay.hidden && media !== undefined && media <= clock + 0.04 && media !== previous) {
            if (loop && !resumed && !generatedCanvas.hidden) resumed = now - loop;
            if (previous !== undefined) {
              const step = (media - previous) * 1000;
              if (step <= 0) rewinds++;
              steps.push(step);
              gaps.push(now - lastTime);
            }
            previous = media;
            lastTime = now;
            visible++;
          }
          if (now - start < 11000) { requestAnimationFrame(observe); return; }
          resolve({visible, fps:visible * 1000 / (now - start), resumed, rewinds,
            gapsOver25:gaps.filter(ms => ms > 25).length, gapMs:summary(gaps),
            stepErrorMs:summary(steps.map(step => Math.abs(step - generationPeriod))),
            playback:debugSnapshot()});
        }
        requestAnimationFrame(observe);
      })`, isolated.id, false, 20000);
      console.log(JSON.stringify({backend, ...sample}));
      if (backend === "dlss" && prefer45 && !(sample.playback.dlss45 && sample.playback.dlss45Supported &&
          sample.playback.presetHint === "M")) {
        throw Error("DLSS 4.5 preference did not reach a compatible helper");
      }
      if (backend === "dlss" && requestedDetail && sample.playback.shownDetail !== requestedDetail) {
        throw Error("Requested detail mode did not reach the displayed frame");
      }
      if (!Number.isFinite(sample.resumed) || sample.resumed > 500 || sample.rewinds ||
          sample.fps < 50 || sample.stepErrorMs.median > 1) {
        throw Error("Loop playback failed to recover smoothly");
      }
    } finally {
      await setPopup(id, false, undefined, false, false, 0, false, undefined, "dlss");
    }
  } else if (mode === "generation-source") {
    async function waitForState(description, expression, attempts = 60) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await run(expression, isolated.id)) return;
        await delay(150);
      }
      throw Error(description + ": " + JSON.stringify(await run("debugSnapshot()", isolated.id)));
    }
    await run(`(() => {
      const start = startSession;
      globalThis.testHelperStarts = 0;
      startSession = () => { testHelperStarts++; start(); };
    })()`, isolated.id);
    const checkLocalRecovery = local && url.endsWith("?site");
    if (checkLocalRecovery) {
      await run(`(() => {
        const create = FrameInterpolator.create.bind(FrameInterpolator);
        globalThis.gpuInitAttempts = [];
        FrameInterpolator.create = (...args) => {
          gpuInitAttempts.push(performance.now());
          if (gpuInitAttempts.length === 1) return Promise.reject(Error("Simulated transient WebGPU failure"));
          return create(...args);
        };
      })()`, isolated.id);
    }
    const popup = await setPopup(id, false, "2160p", true, false, 0, true);
    if (popup.enabled || !popup.frameGeneration) throw Error("Frame generation could not be enabled independently");
    if (checkLocalRecovery) {
      await waitForState("GPU error did not leave the original visible", `gpuInitAttempts.length === 1 &&
        generationError === "Simulated transient WebGPU failure" && overlay.hidden && !video.paused`);
    }
    await waitForState("No standalone generated frames", `stats.generated >= 10 && !overlay.hidden &&
      !comparison.hidden && processedLabel.textContent === "Frame generation" &&
      canvas.width === video.videoWidth && canvas.height === video.videoHeight &&
      generatedCanvas.width === canvas.width && generatedCanvas.height === canvas.height`);
    if (checkLocalRecovery) {
      const retried = await run(`gpuInitAttempts.length === 2 && gpuInitAttempts[1] - gpuInitAttempts[0] >= 2000`, isolated.id);
      if (!retried) throw Error("GPU initialization did not retry with backoff");
      await run(`(() => {
        const player = document.querySelector("#player");
        globalThis.originalPlayerStyle = player.style.cssText;
        Object.assign(player.style, {transform:"translate(13px, 7px) scale(0.75, 0.85)", transformOrigin:"top left",
          border:"6px solid black", padding:"9px"});
      })()`, isolated.id);
      try {
        await waitForState("Processed picture drifted in the scaled player", `(() => {
          const source = video.getBoundingClientRect();
          const aligned = node => {
            const bounds = node.getBoundingClientRect();
            return ["left", "top", "right", "bottom"].every(edge => Math.abs(source[edge] - bounds[edge]) < 1);
          };
          return !overlay.hidden && aligned(overlay) && aligned(debugHud);
        })()`);
      } finally {
        await run('document.querySelector("#player").style.cssText = originalPlayerStyle', isolated.id);
      }
    }
    await run("clearStats()", isolated.id);
    await delay(5000);
    const playback = await run(`({...debugSnapshot(), helperStarts:testHelperStarts, muted:video.muted})`, isolated.id);
    console.log(JSON.stringify({standalone:playback}));
    if (playback.outputFps < 50 || !playback.generatedFrames || playback.helperStarts || playback.helperReady ||
        playback.submitted || playback.presentationOrderDrops) throw Error("Standalone frame generation missed its playback checks");
    await setPopup(id, false, undefined, true, false, 0, true, "WebGPU frame generation active");
    await run("(video.closest('#movie_player') ?? video.parentElement).requestFullscreen()", isolated.id, true);
    const target = await run("video.currentTime = Math.min(video.currentTime + 2, video.duration - 3)", isolated.id);
    await waitForState("Generation did not resume in fullscreen after seek", `video && !video.seeking && !overlay.hidden &&
      !generatedCanvas.hidden && document.fullscreenElement?.contains(overlay) &&
      lastShown?.media >= ${target - 0.1} && lastShown.media < ${target + 3}`);
    await run("video.pause()", isolated.id);
    await waitForState("Paused source was obscured", "video.paused && overlay.hidden && !presentationQueue.length");
    await run("video.play()", isolated.id);
    await waitForState("Generation did not resume after pause", "!overlay.hidden && !generatedCanvas.hidden");
    if (local && url.endsWith("?site")) {
      await run("document.exitFullscreen()", isolated.id);
      await run("video.requestFullscreen()", isolated.id, true);
      await waitForState("Native video fullscreen did not preserve the original", `document.fullscreenElement === video &&
        !video.paused && overlay.hidden && !session`);
      await run("document.exitFullscreen()", isolated.id);
      await waitForState("Generation did not resume after native fullscreen", "!overlay.hidden && !generatedCanvas.hidden");
    }
    let expectedHelperStarts = 0;
    if (process.env.DLSS_TEST_GENERATION_UI === "1") {
      if (local) {
        await run("video.currentTime = 1", isolated.id);
        await waitForState("Local fixture seek did not settle", "!video.seeking && lastShown && lastShown.media < 4");
      }
      await setPopup(id, true, "2160p", true, false, 0, true);
      await waitForState("Combined DLSS and frame generation did not activate", `enabled && session?.ready &&
        lastShown?.interframe && stats.generated >= 10 && canvas.height === 2160`, 190);
      if (!await run("framegenInputChecks > 0 && !framegenInputMismatch", isolated.id)) throw Error("DLSS frame generation requires two upscaled inputs");
      await delay(1500);
      // Native warmup can finish near the end of the short looped fixture.
      if (local && await run("video.duration - video.currentTime < 7", isolated.id)) {
        await run("video.currentTime = 1", isolated.id);
        await waitForState("Combined playback did not resume after seek", `!video.seeking &&
          lastShown?.interframe && lastShown.media < 6 && !generatedCanvas.hidden`);
      }
      await run("clearStats()", isolated.id);
      await delay(5000);
      const combined = await run("debugSnapshot()", isolated.id);
      console.log(JSON.stringify({combined}));
      if (combined.outputFps < 50 || !combined.generatedFrames || combined.presentationOrderDrops ||
          !combined.processedVisible) throw Error("Combined 4K playback missed its pacing checks");
      expectedHelperStarts = await run("testHelperStarts", isolated.id);
      await setPopup(id, false, undefined, true, false, 0, true);
      await waitForState("Turning off DLSS did not switch to source frames", `!enabled && !session &&
        !generatedCanvas.hidden && stats.generated >= 10 && canvas.height === video.videoHeight &&
        testHelperStarts === ${expectedHelperStarts}`);
      console.log(JSON.stringify({combinedToStandalone:true, helperStarts:expectedHelperStarts}));
    }
    if (local) {
      await run(`(() => {
        video.src = "/local-60fps.mp4";
        video.play().catch(() => {});
      })()`, isolated.id);
      await waitForState("60 FPS input did not bypass generation", "video.currentSrc.endsWith('/local-60fps.mp4') && generationInterval === 0 && overlay.hidden");
    }
    await setPopup(id, false, undefined, false, false, 0, false);
    await waitForState("Source overlay did not clear when disabled", "!generationEnabled && overlay.hidden && !overlay.isConnected");
    const stopped = await run(`({disabled:!generationEnabled && overlay.hidden && !overlay.isConnected,
      helperStarts:testHelperStarts})`, isolated.id);
    if (!stopped.disabled || stopped.helperStarts !== expectedHelperStarts) throw Error("Standalone mode did not shut down cleanly");
    console.log(JSON.stringify({stopped}));
  } else if (mode === "source-ladder") {
    const qualities = [[144,"tiny"], [240,"small"], [360,"medium"], [480,"large"], [720,"hd720"], [1080,"hd1080"], [1440,"hd1440"]];
    let failed = false;
    for (const [height, quality] of qualities) {
      if (local) {
        await run(`(() => {
          const v=document.querySelector("video");
          v.src="/source-${height}.mp4";
          v.muted=true; v.play().catch(() => {});
        })()`);
      } else {
        await run(`(() => {
          const p=document.querySelector("#movie_player"), v=p.querySelector(".html5-main-video");
          p.setPlaybackQualityRange("${quality}", "${quality}");
          v.currentTime=15 + ${qualities.findIndex(row => row[0] === height)} * 20;
          v.play().catch(() => {});
        })()`);
      }
      for (const output of height === 1440 ? ["1440p", "2160p"] : ["1080p", "1440p"]) {
        await run("chrome.storage.local.set(" + JSON.stringify({enabled:true, output, compare:true, temporal:false, detailBoost:0}) + ")", isolated.id);
        let sample;
        let ready = false;
        let firstFrame;
        const bypass = height >= parseInt(output);
        for (let i=0; i<105; i++) {
          sample = await run(`(() => {
            const v=document.querySelector("#movie_player video.html5-main-video");
            return {decoded:[v.videoWidth,v.videoHeight], input:[inputWidth,inputHeight], output,
              canvas:[canvas.width,canvas.height], original:[original.width,original.height],
              visible:!overlay.hidden, frame:lastShown?.id, status, streaming:session?.streaming};
          })()`, isolated.id);
          if (sample.decoded[1] === height && sample.input[1] === height && sample.output === output &&
              sample.canvas[1] === parseInt(output) && (bypass ? !sample.visible && sample.status.includes("at or above") :
              sample.visible && sample.frame && sample.original[1] === height && sample.streaming)) {
            if (bypass || (firstFrame !== undefined && sample.frame > firstFrame)) {
              ready = true;
              break;
            }
            firstFrame = sample.frame;
          }
          await delay(200);
        }
        let pixels;
        if (local && ready && !bypass) {
          pixels = await run(`(() => {
            const ctx = new OffscreenCanvas(64,36).getContext("2d", {willReadFrequently:true});
            const sampleCanvas = image => {
              ctx.drawImage(image,0,0,64,36);
              return ctx.getImageData(0,0,64,36).data;
            };
            const reference = sampleCanvas(original), processed = sampleCanvas(canvas);
            let error = 0, low = 255, high = 0;
            for (let i=0; i<processed.length; i++) {
              if (i % 4 === 3) continue;
              error += Math.abs(processed[i] - reference[i]);
              low = Math.min(low,processed[i]); high = Math.max(high,processed[i]);
            }
            return {meanRgbError:error / (64 * 36 * 3), range:high-low};
          })()`, isolated.id);
          if (pixels.range < 100 || pixels.meanRgbError > 35) failed = true;
        }
        if (!ready) failed = true;
        console.log(JSON.stringify({height, target:output, sample, pixels}));
      }
    }
    if (failed) throw Error("Source resolution verification incomplete; inspect the individual measurements");
  } else if (monitorTest) {
    const compare = process.env.DLSS_TEST_COMPARE === "1";
    const nativeCandidate = process.env.DLSS_TEST_INTERPOLATOR;
    const measureAt = Number(process.env.DLSS_BENCH_START_AT);
    const visualSeconds = Number(process.env.DLSS_BENCH_VISUAL_SECONDS ?? 0);
    const frameGeneration = !nativeCandidate && process.env.DLSS_TEST_FRAME_GENERATION === "1";
    if (nativeCandidate && !local && new URL(url).origin !== "https://www.youtube.com") {
      throw Error("Use a supported YouTube watch page or the local fixture for candidate tests");
    }
    const verifyGenerationUi = process.env.DLSS_TEST_GENERATION_UI === "1";
    const browserJitter = process.env.DLSS_TEST_BROWSER_JITTER === "1";
    const stallTimeline = process.env.DLSS_TEST_TIMING_STALLS === "1" ? [2500, 6500, 10500] : [];
    const transferFailureTimeline = process.env.DLSS_TEST_TRANSFER_FAILURES === "1" ? [3500, 8500, 13500] : [];
    const geometry = () => run(`(() => {
      const px = value => Math.round(value * devicePixelRatio);
      const v = document.querySelector("#movie_player video.html5-main-video");
      const rect = v.getBoundingClientRect();
      return { videoId:new URL(location.href).searchParams.get("v"),
        screen:[px(screen.width), px(screen.height)], viewport:[px(innerWidth), px(innerHeight)],
        player:[px(rect.width), px(rect.height)], input:[v.videoWidth,v.videoHeight],
        dpr:devicePixelRatio, fullscreen:!!document.fullscreenElement, visible:!document.hidden };
    })()`);
    function verifyScreen(bounds, fullscreen) {
      const is4k = size => Math.abs(size[0] - 3840) <= 3 && Math.abs(size[1] - 2160) <= 3;
      if (bounds.videoId !== new URL(url).searchParams.get("v")) throw Error("The test video changed");
      if (!bounds.visible || !is4k(bounds.screen) || bounds.fullscreen !== fullscreen ||
          (fullscreen && (!is4k(bounds.viewport) || !is4k(bounds.player)))) {
        throw Error("4K monitor geometry check failed: " + JSON.stringify(bounds));
      }
    }
    console.log({window:await geometry()});
    verifyScreen(await geometry(), false);
    await run("chrome.storage.local.set(" + JSON.stringify({ enabled:false, output:"2160p",
      compare, temporal:false, detailBoost:requestedDetail, frameGeneration }) + ")", isolated.id);
    const gpu = await call("SystemInfo.getInfo");
    console.log({renderer:gpu.gpu.auxAttributes?.glRenderer, gpuDevices:gpu.gpu.devices.map(d => d.deviceString)});
    const phases = ["windowed", "fullscreen", "fullscreen-alternate", "fullscreen-original"];
    const phaseFilter = process.env.DLSS_TEST_MONITOR_PHASE;
    if (phaseFilter && !phases.includes(phaseFilter)) throw Error("Unknown monitor test phase");
    const startAt = Number.parseInt(new URL(url).searchParams.get("t"), 10) || 30;
    for (const phase of phaseFilter ? [phaseFilter] : phases) {
      console.log({starting:phase});
      await call("Page.bringToFront", {}, tab);
      const fullscreen = phase !== "windowed";
      if (fullscreen && !await run("!!document.fullscreenElement")) {
        await run('document.querySelector("#movie_player").requestFullscreen()', undefined, true);
        for (let i = 0; i < 20 && !await run("!!document.fullscreenElement"); i++) await delay(100);
        verifyScreen(await geometry(), true);
      } else if (!fullscreen && await run("!!document.fullscreenElement")) await run("document.exitFullscreen()");
      const dlss = phase !== "fullscreen-original";
      const phaseCompare = phase === "fullscreen-alternate" ? !compare : compare;
      await run("chrome.storage.local.set(" + JSON.stringify({enabled:dlss, compare:phaseCompare}) + ")", isolated.id);
      await run(`(() => {
        const v = document.querySelector("#movie_player video.html5-main-video");
        if (!v.seeking && Math.abs(v.currentTime - ${startAt}) > 8) {
          v.currentTime = v.duration > ${startAt} + 5 ? ${startAt} : 0.5;
        }
        v.play().catch(() => {});
      })()`, undefined, true);
      let ready = false;
      for (let i = 0; i < 180; i++) {
        ready = await run(`(() => {
          const v = document.querySelector("#movie_player video.html5-main-video");
          return v.videoWidth === 1920 && v.videoHeight === 1080 && !v.seeking && !v.paused &&
            v.readyState >= 3 && !v.closest(".ad-showing, .ad-interrupting") &&
            ${dlss ? "!!lastShown && !overlay.hidden && lastShown.interframe" : "overlay.hidden"} &&
            ${dlss && frameGeneration ? "(generationInterval === 0 || !!generationRenderer || !!generationError)" : "true"};
        })()`, isolated.id);
        if (ready) break;
        if ([15, 65, 145].includes(i)) console.log({phase, waiting:await run(`(() => {
          const p=document.querySelector("#movie_player"), v=p?.querySelector(".html5-main-video");
          return {hidden:document.hidden, path:location.pathname, time:v?.currentTime, paused:v?.paused,
            seeking:v?.seeking, readyState:v?.readyState, size:[v?.videoWidth,v?.videoHeight],
            state:p?.getPlayerState?.(), ad:p?.matches(".ad-showing,.ad-interrupting")};
        })()`), extension:await run("status", isolated.id)});
        await delay(200);
      }
      if (!ready) throw Error(phase + " did not become ready: " + JSON.stringify(await run("metrics()", isolated.id)));
      if (frameGeneration) {
        const error = await run("generationError", isolated.id);
        if (error) throw Error("Frame generation unavailable: " + error);
      }
      await delay(1000);
      const bounds = await geometry();
      verifyScreen(bounds, phase !== "windowed");
      let candidate;
      if (dlss && nativeCandidate) {
        const bridgeOrigin = "chrome-extension://" + id;
        candidate = await startInterpolationBench(nativeCandidate, local ? undefined : bridgeOrigin);
        fixtures.push(candidate);
        let settings = {url:candidate.url, token:candidate.token};
        if (!local) {
          const {targetInfos} = await call("Target.getTargets", {filter:[{type:"iframe"}]});
          const bridge = targetInfos.find(target => target.url === bridgeOrigin + "/bridge.html");
          if (!bridge) throw Error("Could not find the authenticated DLSS bridge");
          const {sessionId} = await call("Target.attachToTarget", {targetId:bridge.targetId, flatten:true});
          const nonce = randomBytes(16).toString("hex");
          const {exceptionDetails} = await call("Runtime.evaluate", {expression:
            `(${installInterpolationBenchTransport.toString()})(${JSON.stringify({
              ...settings, nonce, parentOrigin:"https://www.youtube.com"
            })})`}, sessionId);
          if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          settings = {nonce, bridgeOrigin};
        }
        await run(`globalThis.interpolationCandidate = (${attachInterpolationBench.toString()})(${JSON.stringify(settings)})`, isolated.id);
        await delay(2000);
      }
      if (Number.isFinite(measureAt)) {
        const at = await run(`new Promise(resolve => {
          const timer = setInterval(() => {
            if (video.currentTime >= ${measureAt}) { clearInterval(timer); resolve(video.currentTime); }
          }, 10);
        })`, isolated.id);
        if (at > measureAt + 0.5) throw Error("Interpolation test missed the fixed sample timestamp");
      }
      if (dlss && transferFailureTimeline.length) {
        const bridgeUrl = "chrome-extension://" + id + "/bridge.html";
        const {targetInfos} = await call("Target.getTargets", {filter:[{type:"iframe"}]});
        const bridge = targetInfos.find(target => target.url === bridgeUrl);
        if (!bridge) throw Error("Could not find the loopback bridge for failure injection");
        const {sessionId} = await call("Target.attachToTarget", {targetId:bridge.targetId, flatten:true});
        const {exceptionDetails} = await call("Runtime.evaluate", {expression:`(() => {
          const send = window.fetch;
          const remaining = ${JSON.stringify(transferFailureTimeline)};
          const started = performance.now();
          window.fetch = async (...args) => {
            const fail = performance.now() - started >= remaining[0];
            if (fail) remaining.shift();
            const response = await send(...args);
            if (!fail) return response;
            await response.body?.cancel();
            throw new TypeError("Simulated loss of an encoded frame response");
          };
        })()`}, sessionId);
        if (exceptionDetails) throw Error(exceptionDetails.text);
      }
      await run(`(() => {
        clearStats();
        globalThis.interpolationCandidate?.clearSample();
        const v = document.querySelector("#movie_player video.html5-main-video");
        const start = v.getVideoPlaybackQuality(), at = v.currentTime, wall = performance.now();
        const stalls = ${JSON.stringify(stallTimeline)};
        const presentFrame = presentQueuedFrame;
        if (stalls.length) presentQueuedFrame = (now, urgent) => {
          if (!stalls.some(at => now - wall >= at && now - wall < at + 280)) presentFrame(now, urgent);
        };
        const copyFrame = VideoFrame.prototype.copyTo;
        const receiveResponse = receive;
        const activeDecoder = session?.decoder;
        if (${browserJitter} && ${dlss}) {
          VideoFrame.prototype.copyTo = async function (...args) {
            const copied = await copyFrame.apply(this, args);
            const sequence = Math.round(this.timestamp / (1000000 * 1001 / 24000));
            const jitter = sequence % 19 < 4 ? 45 : 6;
            await new Promise(resolve => setTimeout(resolve, jitter));
            return copied;
          };
          receive = result => {
            const slot = result.id % 19;
            const jitter = result.avcPacket ? (slot < 5 ? 38 : 5) :
              result.decodedFrame ? (slot < 5 ? 28 : 4) : 0;
            if (jitter) setTimeout(() => receiveResponse(result), jitter);
            else receiveResponse(result);
          };
          if (activeDecoder) activeDecoder.deliver = receive;
        }
        if (${browserJitter} && ${dlss}) setDebugOpen(true);
        const gaps = [], refresh = [], originalGaps = [];
        const invalid = () => document.hidden || v.seeking || v.paused ||
          v.videoWidth !== 1920 || v.videoHeight !== 1080 || !!v.closest(".ad-showing,.ad-interrupting");
        let interrupted = false;
        const presentation = () => globalThis.interpolationCandidate ? interpolationCandidate.presentation() :
          ${frameGeneration} && !generatedCanvas.hidden ? generatedMedia : lastShown?.media;
        let seen = overlay.hidden ? undefined : presentation();
        let count = 0, previous, lastTick, tick, hiddenTicks = 0, sourceTick, lastSource, lastMedia, rewinds = 0;
        function observeSource(_, meta) {
          if (lastSource !== undefined) originalGaps.push(meta.expectedDisplayTime - lastSource);
          lastSource = meta.expectedDisplayTime;
          sourceTick = v.requestVideoFrameCallback(observeSource);
        }
        sourceTick = v.requestVideoFrameCallback(observeSource);
        function observe(now) {
          if (invalid()) interrupted = true;
          if (lastTick !== undefined) refresh.push(now - lastTick);
          lastTick = now;
          if (overlay.hidden || presentation() === undefined) hiddenTicks++;
          else if (lastShown && presentation() !== seen) {
            if (previous !== undefined) gaps.push(now - previous);
            if (presentation() < lastMedia) rewinds++;
            lastMedia = presentation();
            previous = now; seen = lastMedia; count++;
          }
          tick = requestAnimationFrame(observe);
        }
        tick = requestAnimationFrame(observe);
        globalThis.finishMonitorSample = () => {
          cancelAnimationFrame(tick);
          v.cancelVideoFrameCallback(sourceTick);
          presentQueuedFrame = presentFrame;
          VideoFrame.prototype.copyTo = copyFrame;
          receive = receiveResponse;
          if (session?.decoder) session.decoder.deliver = receiveResponse;
          if (${browserJitter} && ${dlss}) setDebugOpen(false);
          const end = v.getVideoPlaybackQuality(), seconds = (performance.now() - wall) / 1000;
          return {seconds, interrupted, startTime:at, mediaSeconds:v.currentTime - at, originalGapMs:summary(originalGaps),
            sourceFrames:end.totalVideoFrames - start.totalVideoFrames,
            sourceDrops:end.droppedVideoFrames - start.droppedVideoFrames, observedFps:count / seconds,
            gapMs:summary(gaps), rafMs:summary(refresh), canvasOptions:display.getContextAttributes(),
            gapsOver25ms:gaps.filter(x => x > 25).length,
            gapsOver50ms:gaps.filter(x => x > 50.5).length, hiddenTicks, rewinds,
            playback:metrics(), candidate:globalThis.interpolationCandidate?.stats()};
        };
      })()`, isolated.id);
      await delay(1000 * Number(duration));
      const sample = await run("finishMonitorSample()", isolated.id);
      if (candidate) {
        sample.candidateServer = candidate.stats();
        sample.backend = nativeCandidate;
      } else if (frameGeneration) sample.backend = "webgpu";
      const endBounds = await geometry();
      verifyScreen(endBounds, phase !== "windowed");
      if ([bounds, endBounds].some(b => b.input[0] !== 1920 || b.input[1] !== 1080) ||
          sample.interrupted || sample.mediaSeconds < sample.seconds * 0.95 || !sample.sourceFrames) {
        console.log(JSON.stringify({phase, bounds, endBounds, valid:false, ...sample}));
        throw Error(phase + " lost 1080p playback during measurement");
      }
      console.log(JSON.stringify({phase, bounds, ...sample}));
      if (candidate) {
        if (!sample.candidate?.drawn || sample.candidate.error || sample.candidateServer.failure)
          throw Error(sample.candidate?.error || sample.candidateServer.failure || "Candidate presented no frames");
      }
      if (visualSeconds && (candidate || frameGeneration)) {
        const result = await run(`(${inspectMatchedInterpolation.toString()})(globalThis.interpolationCandidate, ${visualSeconds})`, isolated.id);
        if (!result.samples.length || result.error) {
          throw Error(result.error || "The visual check found no matched interpolation frames");
        }
        const directory = candidate ? ".test/fg-ab-tools/anime-visual" : ".test/fg-ab-tools/anime-webgpu-guard";
        await mkdir(directory, {recursive:true});
        const samples = await Promise.all(result.samples.map(async ({image, ...metadata}, index) => {
          const path = `${directory}/sample-${index + 1}.png`;
          await writeFile(path, Buffer.from(image.slice(image.indexOf(",") + 1), "base64"));
          return {...metadata, path};
        }));
        await writeFile(`${directory}/samples.json`, JSON.stringify({...result, samples}, null, 2));
        console.log(JSON.stringify({visualMatches:result.considered, error:result.error, samples}));
      }
      if (candidate) {
        await run("interpolationCandidate.close(); delete globalThis.interpolationCandidate", isolated.id);
      }
      if (dlss && frameGeneration) {
        const {sourceFps, generatedFrames} = sample.playback;
        if (sourceFps < 30 ? generatedFrames < sample.seconds * 15 : generatedFrames !== 0) {
          throw Error(phase + " frame generation did not match the source cadence");
        }
      }
      if (sample.rewinds || (stallTimeline.length && (sample.playback.fallbacks < stallTimeline.length ||
          sample.playback.recoveries !== sample.playback.fallbacks || sample.playback.abortedHandoffs))) {
        throw Error(phase + " failed forward-only DLSS recovery");
      }
      if (dlss && transferFailureTimeline.length && (sample.playback.transportDrops < transferFailureTimeline.length ||
          sample.playback.lastFallbackReason === "Helper error" || !sample.playback.interframe)) {
        throw Error(phase + " did not recover from the dropped frame responses");
      }
      if (dlss && frameGeneration && verifyGenerationUi && sample.playback.generatedFrames) {
        const count = sample.playback.generatedFrames;
        const target = await run("(video.currentTime = video.currentTime - 6)", isolated.id, true);
        let resumed = false;
        for (let i = 0; i < 40 && !resumed; i++) {
          resumed = await run(`!video.seeking && stats.generated >= ${count + 6} && lastShown?.media >= ${target - 0.1} &&
            lastShown.media < ${target + 4} && comparison.hidden === !${phaseCompare}`, isolated.id);
          if (!resumed) await delay(100);
        }
        if (!resumed) throw Error("Frame generation did not resume in order after seeking");
        const popup = await setPopup(id, true, "2160p", phaseCompare, false, requestedDetail, false);
        if (popup.frameGeneration) throw Error("Frame generation toggle did not turn off");
        let plainDlss = false;
        for (let i = 0; i < 40 && !plainDlss; i++) {
          plainDlss = await run("!generationEnabled && generatedCanvas.hidden && !overlay.hidden && !!lastShown?.interframe", isolated.id);
          if (!plainDlss) await delay(100);
        }
        if (!plainDlss) throw Error("DLSS did not resume after disabling generation");
        console.log(JSON.stringify({phase, seekResumed:resumed, frameGenerationOff:!popup.frameGeneration, plainDlss}));
      }
    }
  } else if (mode === "stream-ui") {
    const output = process.env.DLSS_TEST_OUTPUT ?? "1440p";
    if (!["1440p", "2160p"].includes(output)) throw Error("Use a measured GPU proof output");
    const proof = ".test/stream-" + output + ".h264";
    const probe = spawnSync("ffprobe", ["-v","error","-show_packets","-show_entries","packet=pos,size",
      "-of","json", proof], {encoding:"utf8"});
    const bitstream = await readFile(proof);
    const packets = JSON.parse(probe.stdout).packets.map(({pos,size}) =>
      bitstream.subarray(Number(pos), Number(pos) + Number(size)));
    let packetIndex = 0;
    const server = createServer((request, response) => {
      response.setHeader("Access-Control-Allow-Origin", "chrome-extension://" + id);
      response.setHeader("Access-Control-Allow-Methods", "POST");
      response.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
      if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
      if (request.headers.authorization !== "Bearer " + "a".repeat(64) ||
          !request.url.startsWith("/frame?") || !request.url.includes("packing=avc")) {
        response.writeHead(400).end();
        return;
      }
      request.on("end", () => {
        const packet = packets[packetIndex++ % packets.length];
        response.writeHead(200, {
          "Content-Type":"video/h264", "Content-Length":packet.length, "Server-Timing":"dlss;dur=0"
        }).end(packet);
      });
      request.resume();
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    fixtures.push(server);
    const {targetInfos} = await call("Target.getTargets");
    const worker = targetInfos.find(target => target.url === "chrome-extension://" + id + "/background.js");
    if (!worker) throw Error("Extension worker unavailable for streaming fixture");
    const {sessionId} = await call("Target.attachToTarget", {targetId:worker.targetId, flatten:true});
    const {exceptionDetails} = await call("Runtime.evaluate", {expression:`chrome.runtime.connectNative = () => ({
      onDisconnect:{addListener(){}}, disconnect(){},
      onMessage:{addListener(listener){ queueMicrotask(() => listener({
        port:${server.address().port}, token:"a".repeat(64), inFlightLimit:6, avc:true
      })); }}
    })`}, sessionId);
    if (exceptionDetails) throw Error(exceptionDetails.text);
    await setPopup(id, true, output, false);
    await delay(2500);
    await run("clearStats()", isolated.id);
    await delay(1000 * Number(duration));
    const result = await run("({visible:!overlay.hidden,...metrics()})", isolated.id);
    await setPopup(id, false);
    console.log(JSON.stringify({replayedGpuPacketBytes:packets[0].length, packetsSent:packetIndex,
      playback:result}, null, 2));
    const minimumSourceRate = url.endsWith("?60") ? 45 : 24;
    if (!result.streaming || !result.delivered || result.eligible / result.seconds < minimumSourceRate) {
      throw Error("Streaming fixture failed");
    }
  } else if (mode === "pipeline-ui") {
    await run(`(() => {
      let sent = 0;
      const counters = globalThis.pipelineTest = {sent:0, overlaps:0, rewinds:0};
      const draw = present;
      present = (job, result) => {
        const oldId = lastShown?.id;
        draw(job, result);
        if (oldId && lastShown?.id < oldId) counters.rewinds++;
      };
      startSession = () => {
        const current = {
          ready:true, inFlightLimit:2, control:{disconnect(){}},
          channel:{close(){}, postMessage(message) {
            counters.sent++;
            if (pending.size === 2) counters.overlaps++;
            const {width,height} = outputProfiles.get(message.output);
            const pixels = new Uint8Array(width * height * 3 / 2);
            pixels.fill(76, 0, width * height);
            pixels.fill(128, width * height);
            const wait = ++sent > 16 && sent % 2 ? 52 : 3;
            setTimeout(() => {
              if (session === current) receive({id:message.id,pixels:pixels.buffer,nativeMs:1});
            }, wait);
          }}
        };
        session = current;
      };
    })()`, isolated.id);
    await setPopup(id, true, "1440p", false);
    await delay(3500);
    const result = await run("({pipeline:pipelineTest,timing:metrics()})", isolated.id);
    if (!result.pipeline.overlaps || result.pipeline.rewinds || !result.timing.delivered ||
        !result.timing.staleDrops || result.timing.peakInFlight !== 2) {
      throw Error("Pipelining regression: " + JSON.stringify(result));
    }
    await setPopup(id, false);
    console.log(JSON.stringify(result, null, 2));
  } else if (mode === "timing-ui") {
    const result = await run(`(() => {
      // Drive the production timing decisions at deterministic offsets without opening a GPU session.
      video = document.querySelector("video");
      inputWidth = video.videoWidth;
      inputHeight = video.videoHeight;
      enabled = true;
      reset();
      const base = performance.now();
      const earlyFrames = Array.from({length:6}, (_, i) => readyToPresent(base + i * 45));
      const qualified = readyToPresent(base + 270);
      status = "DLSS Super Resolution active";
      overlay.hidden = false;
      const media = video.currentTime;
      lastShown = {id:1,wall:performance.now(),media:media - 0.04,still:false};
      const oldPictureDropped = (() => {
        const stale = stats.staleDrops;
        present({id:2,generation,mediaTime:media - 0.06}, {});
        return stats.staleDrops === stale + 1 && lastShown.id === 1;
      })();
      const sendLate = () => present({
        id:3, generation, still:false, mediaTime:video.currentTime,
        started:performance.now() - 100, sent:performance.now() - 85
      }, {nativeMs:10});
      sendLate();
      const keptAfterLate = !overlay.hidden && status === "DLSS Super Resolution active";
      lastShown.wall -= maxPictureGap + 10;
      sendLate();
      const fellBack = overlay.hidden && keepOriginal && status === originalPlaybackStatus;
      fallBackForPlayback(undefined, "Helper error");
      const backedOffAfterError = recoveryDelay > initialRecoveryDelay;
      fallBackForPlayback();
      const promptlyRetriesTiming = recoveryAfter - performance.now() <= minWarmupTime;
      const stayedOriginal = !readyToRecover({mediaTime:media}, base + 10000) && overlay.hidden;
      reset({type:"resize"});
      const survivedResize = keepOriginal && !readyToRecover({mediaTime:media}, base + 12000);
      slowSource = true;
      filmDeadline = performance.now();
      reset({type:"seeking"});
      const seekKeptQuality = slowSource && filmDeadline === undefined && !keepOriginal;
      const recoveryStart = base + 13000;
      const earlyRecovery = Array.from({length:6}, (_, i) => readyToPresent(recoveryStart + i * 45));
      const qualifiedAgain = readyToPresent(recoveryStart + 270);
      reset({type:"loadstart"});
      const newSourceClearedQuality = !slowSource;
      enabled = false;
      return {playing:!video.paused, earlyFrames, qualified, oldPictureDropped, keptAfterLate, fellBack,
        backedOffAfterError, promptlyRetriesTiming, stayedOriginal,
        survivedResize, earlyRecovery, qualifiedAgain, seekKeptQuality, newSourceClearedQuality,
        clearedOnReset:!keepOriginal && overlay.hidden};
    })()`, isolated.id);
    if (!result.playing || result.earlyFrames.some(Boolean) || result.earlyRecovery.some(Boolean) ||
        !["qualified", "oldPictureDropped", "keptAfterLate", "fellBack", "backedOffAfterError", "promptlyRetriesTiming",
          "stayedOriginal", "survivedResize", "qualifiedAgain", "seekKeptQuality", "newSourceClearedQuality", "clearedOnReset"]
          .every(key => result[key])) throw Error("Frame timing regression: " + JSON.stringify(result));
    console.log(JSON.stringify({timing:result}, null, 2));
  } else if (mode === "debug-ui") {
    await setPopup(id, true, "2160p", true);
    for (const fullscreen of [false, true]) {
      if (fullscreen) await run("document.querySelector('#movie_player').requestFullscreen()", undefined, true);
      await delay(800);
      let point;
      for (let i = 0; i < 120 && !point; i++) {
        point = await run(`(() => {
          if (stats.delivered < 12 || !lastShown || overlay.hidden || !!document.fullscreenElement !== ${fullscreen}) return;
          if (${fullscreen} && !document.fullscreenElement.contains(badge)) return;
          const r = badge.getBoundingClientRect(), x = r.x + r.width/2, y = r.y + r.height/2;
          if (document.elementFromPoint(x,y) === badge) return {x,y};
        })()`, isolated.id);
        if (!point) await delay(200);
      }
      if (!point) throw Error("Badge unreachable: " + await run("status", isolated.id));
      await call("Input.dispatchMouseEvent", {type:"mousePressed", ...point, button:"left", clickCount:1}, tab);
      await call("Input.dispatchMouseEvent", {type:"mouseReleased", ...point, button:"left", clickCount:1}, tab);
      const debug = await run("({ open:!debugPanel.hidden, expanded:badge.getAttribute('aria-expanded'), text:debugPanel.textContent, playing:!video.paused, ...debugSnapshot() })", isolated.id);
      if (!debug.open || debug.expanded !== "true" || !debug.text.includes("Capture to draw") ||
          !debug.nativeMs?.samples || !debug.playing) throw Error("Missing live debug stats: " +
            JSON.stringify({fullscreen, point, open:debug.open, expanded:debug.expanded, status:debug.status,
              playing:debug.playing, visible:debug.processedVisible, frames:debug.delivered,
              hit:await run("document.elementFromPoint(" + point.x + "," + point.y + ")?.className")}));
      console.log(JSON.stringify({fullscreen, input:[debug.videoWidth,debug.videoHeight], displayed:debug.delivered,
        helperMs:debug.nativeMs.median, inFlight:debug.inFlight, badgeHit:true}));
      if (local && fullscreen) {
        await run("setCompare(false); video.pause()", isolated.id);
        await delay(1250);
        if (!await run("!debugPanel.hidden && !debugHud.hasAttribute('data-active') && debugPanel.textContent.includes('Picture    Original')", isolated.id)) {
          throw Error("Debug panel lost the fallback state");
        }
      }
      await run("badge.click()", isolated.id);
      if (!await run("debugPanel.hidden", isolated.id)) throw Error("Debug panel did not close");
    }
    await run("document.exitFullscreen()");
    await setPopup(id, false);
    if (await run("badge.getClientRects().length !== 0", isolated.id)) throw Error("Active badge remained after disable");
  } else if (mode === "compare" || mode === "compare-ui") {
    if (mode === "compare-ui") {
      // Exercise the real capture and presentation paths without claiming the active GPU session.
      await run(`startSession = () => {
        const current = {
          ready:true, control:{disconnect(){}},
          channel:{close(){}, postMessage(message) {
            const {width,height} = outputProfiles.get(message.output);
            const pixels = new Uint8Array(width * height * 3 / 2);
            pixels.fill(76, 0, width * height);
            pixels.fill(128, width * height);
            setTimeout(() => {
              if (session === current) receive({id:message.id,pixels:pixels.buffer,nativeMs:0});
            }, 1);
          }}
        };
        session = current;
      }`, isolated.id);
    }
    const targetOutput = process.env.DLSS_TEST_OUTPUT ?? "1440p";
    const detail = mode === "compare" ? requestedDetail : 0;
    const popup = await setPopup(id, true, targetOutput, true, false, detail);
    if (!popup.compare) throw Error("Comparison toggle failed");
    await run("document.querySelector('video').pause()");
    const settled = async (showDetail = detail) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await run(`Boolean(lastShown?.still && !overlay.hidden && lastShown.detail === ${showDetail})`, isolated.id)) return;
        await delay(200);
      }
      throw Error("Paused comparison unavailable: " + JSON.stringify(await run("metrics()", isolated.id)));
    };
    await settled();
    const comparisonPixels = await run(`(() => {
      const baseline = new OffscreenCanvas(canvas.width, canvas.height);
      const ctx = baseline.getContext("2d", {alpha:false});
      ctx.drawImage(original, 0, 0, canvas.width, canvas.height);
      const width = 256;
      const height = 256;
      const x = (canvas.width - width) / 2;
      const y = (canvas.height - height) / 2;
      const left = ctx.getImageData(x, y, width, height).data;
      const right = display.getImageData(x, y, width, height).data;
      let changed = 0;
      let squares = 0;
      for (let i = 0; i < left.length; i += 4) {
        for (let channel = 0; channel < 3; channel++) {
          const difference = left[i + channel] - right[i + channel];
          if (difference) changed++;
          squares += difference * difference;
        }
      }
      return { changed, samples:width * height * 3, rms:Math.sqrt(squares / (width * height * 3)) };
    })()`, isolated.id);
    const geometry = await run(`(() => {
      const frame = overlay.getBoundingClientRect();
      const knob = handle.getBoundingClientRect();
      return {x:knob.x + knob.width / 2,y:knob.y + knob.height / 2,dest:frame.x + frame.width * 0.7};
    })()`, isolated.id);
    const {x,y,dest} = geometry;
    await call("Input.dispatchMouseEvent", {type:"mousePressed", x,y,button:"left",buttons:1,clickCount:1}, tab);
    await call("Input.dispatchMouseEvent", {type:"mouseMoved", x:dest,y,button:"left",buttons:1}, tab);
    await call("Input.dispatchMouseEvent", {type:"mouseReleased", x:dest,y,button:"left",buttons:0,clickCount:1}, tab);
    const inspect = () => run(`({
      split, paused:video.paused, media:lastShown?.media,
      clip:getComputedStyle(processedLayer).clipPath, width:canvas.width, height:canvas.height,
      playerPixels:Math.round(overlay.getBoundingClientRect().width * devicePixelRatio),
      zoomed:zoom.getAttribute("aria-pressed") === "true", detail:lastShown?.detail ?? 0
    })`, isolated.id);
    const dragged = await inspect();
    if (dragged.split !== 70 || !dragged.paused) throw Error("Drag failed: " + JSON.stringify(dragged));
    if (dragged.detail !== detail) throw Error("Expected Detail boost level was unavailable on the paused frame");
    await call("Input.dispatchKeyEvent", {type:"keyDown", key:"ArrowLeft", code:"ArrowLeft", windowsVirtualKeyCode:37}, tab);
    await call("Input.dispatchKeyEvent", {type:"keyUp", key:"ArrowLeft", code:"ArrowLeft", windowsVirtualKeyCode:37}, tab);
    const keyboard = await inspect();
    if (keyboard.split !== 68 || keyboard.media !== dragged.media) throw Error("Keyboard movement failed");
    const zoomed = await run(`(() => {
      if (zoom.hidden) throw Error("Zoom unavailable for the paused comparison");
      zoom.click();
      return {original:getComputedStyle(original).transform, processed:getComputedStyle(canvas).transform,
        clip:getComputedStyle(processedLayer).clipPath};
    })()`, isolated.id);
    if (zoomed.original !== "matrix(2, 0, 0, 2, 0, 0)" || zoomed.processed !== zoomed.original ||
        zoomed.clip !== keyboard.clip) throw Error("Zoom moved the comparison divider or one of the pictures");
    const screenshot = await call("Page.captureScreenshot", {format:"png"}, tab);
    await writeFile(".test/" + mode + "-" + (local ? "local" : "youtube") + ".png",
      Buffer.from(screenshot.data, "base64"));
    await run("video.currentTime += 1", isolated.id);
    await delay(200);
    await settled();
    const afterSeek = await inspect();
    if (afterSeek.media < dragged.media + 0.9 || afterSeek.split !== 68 || !afterSeek.zoomed) {
      throw Error("Comparison did not update after seeking");
    }
    await run("document.querySelector('#movie_player').requestFullscreen()", undefined, true);
    const fullscreen = await run("!!document.fullscreenElement?.contains(handle) && !overlay.hidden", isolated.id);
    if (!fullscreen) throw Error("Comparison unavailable in fullscreen");
    await run("document.exitFullscreen()");
    if (detail) {
      await setPopup(id, true, targetOutput, true, false, 0);
      await settled(0);
      const unsharpened = await inspect();
      if (unsharpened.detail || unsharpened.media !== afterSeek.media) throw Error("Detail boost changed the paused time or failed to turn off");
    }
    await run("video.play()", isolated.id);
    if (await run("overlay.classList.contains('dlss-zoom')", isolated.id)) throw Error("Zoom persisted after resuming playback");
    await run("video.pause()", isolated.id);
    await setPopup(id, true, targetOutput, false);
    await delay(300);
    const disabled = await run("!compare && overlay.hidden && comparison.hidden", isolated.id);
    if (!disabled) throw Error("Comparison remained visible when disabled");
    await setPopup(id, false);
    console.log(JSON.stringify({comparisonPixels, dragged, keyboard, zoomed, afterSeek, fullscreen, disabled}, null, 2));
  } else if (mode === "outputs") {
    for (const [output, width, height] of [["1440p", 2560, 1440], ["1800p", 3200, 1800],
        ["2160p", 3840, 2160], ["1440p", 2560, 1440]]) {
      const popup = await setPopup(id, true, output);
      await delay(1000 * Number(duration));
      const result = await run("({width:canvas.width,height:canvas.height,shown:!overlay.hidden,...metrics()})", isolated.id);
      if (popup.output !== output || result.output !== output || result.width !== width || result.height !== height) {
        throw Error("Output selection did not reach the player");
      }
      console.log(JSON.stringify({popup, playback:result}, null, 2));
    }
    console.log({disabled:await setPopup(id, false)});
  } else if (mode !== "probe" && mode !== "cadence") {
    const temporal = mode === "temporal";
    const detail = requestedDetail;
    if (mode === "popup" || temporal || process.env.DLSS_TEST_OUTPUT) {
      console.log({popup:await setPopup(id, true, process.env.DLSS_TEST_OUTPUT,
        temporal || mode === "live-compare", temporal, detail)});
    }
    else await run("chrome.storage.local.set({enabled:true})", isolated.id);
    if (process.env.DLSS_TEST_STEADY === "1") {
      const started = performance.now();
      let ready = false;
      while (performance.now() - started < 35000) {
        ready = await run("!!lastShown && !overlay.hidden && !lastShown.still", isolated.id);
        if (ready) break;
        await delay(100);
      }
      console.log(JSON.stringify({firstPictureWaitMs:Math.round(performance.now() - started), ready}));
      if (!ready) throw Error("No processed picture during startup: " + await run("status", isolated.id));
      await delay(2000);
    } else await delay(7000);
    await run("clearStats()", isolated.id);
    if (process.env.DLSS_TEST_TRACE === "1") await run(`(() => {
      globalThis.frameTrace = [];
      globalThis.traceTimer = setInterval(() => {
        const { delivered, submitted, busyDrops, helperDrops, gpuBusyDrops, supersededDrops,
          staleDrops, status, qp } = metrics();
        frameTrace.push({ delivered, submitted, busyDrops, helperDrops, gpuBusyDrops,
          supersededDrops, staleDrops, status, qp, media:video?.currentTime });
      }, 1000);
    })()`, isolated.id);
    await delay(1000 * Number(duration));
    const playback = await run("metrics()", isolated.id);
    if (process.env.DLSS_TEST_TRACE === "1") console.log(JSON.stringify({
      trace:await run("clearInterval(traceTimer); frameTrace", isolated.id)
    }));
    console.log(JSON.stringify({playback}, null, 2));
    if (prefer45 && !(playback.dlss45 && playback.dlss45Supported && playback.presetHint ===
        (playback.inputHeight * 5 <= parseInt(playback.output) * 2 ? "L" : "M"))) throw Error("DLSS 4.5 preset hint unavailable");
    if (detail && playback.shownDetail !== detail) throw Error("Expected Detail boost level was unavailable during playback");
    if (process.env.DLSS_REQUIRE_INTERFRAME === "1" && !playback.interframe) {
      throw Error("No inter-frame H.264 output active at the end of playback");
    }
    console.log(JSON.stringify({picture:await run(`({
      width:canvas.width, height:canvas.height, shown:overlay.isConnected&&!overlay.hidden,
      inPlayer:!!canvas.closest("#movie_player"), audioDecodedBytes:video?.webkitAudioDecodedByteCount,
      muted:video?.muted, videoTime:video?.currentTime, playbackState:video?.paused ? "paused" : "playing"
    })`, isolated.id)}, null, 2));
    if (temporal) {
      if (!playback.temporalSupported || !playback.historyFrames) throw Error("No temporal DLSS frames displayed");
      await run(`(async () => {
        video.pause();
        video.currentTime = Math.max(0, video.currentTime - 3);
        if (video.seeking) await new Promise(resolve => video.addEventListener("seeked", resolve, { once:true }));
      })()`, isolated.id);
      let pausedAfterSeek;
      for (let attempt = 0; attempt < 25; attempt++) {
        await delay(200);
        pausedAfterSeek = await run("({hidden:overlay.hidden, history:lastShown?.history, still:lastShown?.still})", isolated.id);
        if (!pausedAfterSeek.hidden) break;
      }
      if (pausedAfterSeek.hidden || !pausedAfterSeek.still || pausedAfterSeek.history !== "reset") {
        throw Error("Seeking did not show a fresh paused comparison frame: " + JSON.stringify(pausedAfterSeek));
      }
      await run("video.play()", isolated.id);
      console.log({pausedAfterSeek});
    }
    if (!local && !frame.error) {
      const actions = await run(`(async () => {
        const player = document.querySelector("#movie_player");
        const video = document.querySelector("video");
        const captions = player.querySelector(".ytp-subtitles-button");
        const before = video.currentTime;
        const captionAvailable = Boolean(captions && captions.getAttribute("aria-disabled") !== "true");
        const captionBefore = captions?.getAttribute("aria-pressed");
        if (captionAvailable && captionBefore === "true") captions.click();
        const captionOff = captions?.getAttribute("aria-pressed");
        if (captionAvailable && captionOff === "false") captions.click();
        const after = captions?.getAttribute("aria-pressed");
        const fullscreen = player.querySelector(".ytp-fullscreen-button");
        fullscreen?.click();
        video.currentTime = before + 20;
        return {seekFrom:before, seekTo:video.currentTime, captionButton:after,
          captionAvailable, captionBefore, captionOff, audioDecodedBytes:video.webkitAudioDecodedByteCount};
      })()`, undefined, true);
      await delay(1500);
      if (process.env.DLSS_REQUIRE_INTERFRAME === "1") {
        let active = false;
        for (let attempt = 0; attempt < 12; attempt++) {
          active = await run("!overlay.hidden && lastShown?.interframe === true", isolated.id);
          if (active) break;
          await delay(250);
        }
        if (!active) throw Error("Inter-frame output did not resume after the seek: " +
          JSON.stringify(await run(`({status, width:video?.videoWidth, height:video?.videoHeight,
            readyState:video?.readyState, seeking:video?.seeking, paused:video?.paused, streamFailure,
            interframe:session?.interframe, pending:pending.size, queue:presentationQueue.length,
            ad:!!video?.closest(".ad-showing, .ad-interrupting")})`, isolated.id)));
      }
      console.log(JSON.stringify({actions, afterSeek:await run(`({
        time:video.currentTime, seeking:video.seeking, displayed:stats.delivered,
        fullscreen:!!document.fullscreenElement, canvasInFullscreen:!!document.fullscreenElement?.contains(canvas),
        canvasShown:!overlay.hidden, visibleCaption:document.querySelector(".ytp-caption-segment")?.textContent,
        audioDecodedBytes:video.webkitAudioDecodedByteCount
      })`, isolated.id)}, null, 2));
      if (actions.captionButton === "true") {
        let captionPaintedWithDlss = false;
        for (let i = 0; i < 20 && !captionPaintedWithDlss; i++) {
          captionPaintedWithDlss = await run(`!overlay.hidden &&
            Boolean(document.querySelector(".ytp-caption-segment")?.textContent?.trim())`, isolated.id);
          if (!captionPaintedWithDlss) await delay(250);
        }
        const captionProbe = await run(`(() => {
          const player = document.querySelector("#movie_player");
          const track = player?.getOption?.("captions", "track");
          return { language:track?.languageCode, activeTrack:!!track?.languageCode };
        })()`);
        console.log(JSON.stringify({captionPaintedWithDlss, captionRequests, captionProbe}));
      }
      if (mode === "workflow") {
        await run("document.fullscreenElement && document.exitFullscreen()", undefined, true);
        const linked = await run(`(() => {
          const link = [...document.querySelectorAll('a[href^="/watch?v="]')]
            .find(a => new URL(a.href).searchParams.get("v") !== new URL(location.href).searchParams.get("v")
              && a.getBoundingClientRect().width > 0);
          if (!link) return null;
          const result = link.href;
          link.click();
          return result;
        })()`, undefined, true);
        await delay(5000);
        isolated = [...(realms.get(tab)?.values() ?? [])].find(context => context.name === extensionName);
        console.log(JSON.stringify({navigation:{linked, actual:await run("location.href"),
          player:await run("({source:key,enabled,status,shown:!overlay.hidden})", isolated.id)}}, null, 2));
      }
    }
    if (mode === "popup") console.log({popup:await setPopup(id, false)});
    else await run("chrome.storage.local.set({enabled:false})", isolated.id);
    await delay(300);
    console.log(JSON.stringify({disabled:await run("({status,canvasVisible:overlay.isConnected&&!overlay.hidden})", isolated.id)}));
    if (!local && mode === "popup") {
      let captionPaintedWithOriginal = false;
      for (let i = 0; i < 12 && !captionPaintedWithOriginal; i++) {
        captionPaintedWithOriginal = await run(`Boolean(document.querySelector(".ytp-caption-segment")?.textContent?.trim())`);
        if (!captionPaintedWithOriginal) await delay(250);
      }
      console.log(JSON.stringify({captionPaintedWithOriginal, captionRequests}));
    }
  }
} finally {
  await call("Browser.close").catch(() => browser.kill());
  for (const fixture of fixtures) await fixture.close();
}
