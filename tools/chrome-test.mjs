import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { startFixture } from "./fixture-server.mjs";

const [url = "http://127.0.0.1:18765/tools/local.html", mode = "probe", duration = "12"] = process.argv.slice(2);
const chrome = process.env.DLSS_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const monitorTest = mode === "monitor";
const position = process.env.DLSS_TEST_POSITION;
if (monitorTest && !/^-?\d+,-?\d+$/.test(position ?? "")) throw Error("Set DLSS_TEST_POSITION to x,y on the 4K display");
const profile = resolve(".test", "chrome-pipe");
const browser = spawn(chrome, [
  ...(monitorTest ? ["--window-position=" + position, "--window-size=1200,800"] : ["--headless=new"]),
  "--mute-audio", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  "--autoplay-policy=no-user-gesture-required", "--no-first-run",
  "--user-data-dir=" + profile, "about:blank"
], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"], windowsHide: true });
const local = url.startsWith("http://127.0.0.1:18765/");
const fixtures = [];
const requestedDetail = Number(process.env.DLSS_TEST_DETAIL ?? 0);

let messageId = 0;
let buffer = "";
const pending = new Map();
const realms = new Map();
const captionRequests = [];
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
    if (message.id && pending.has(message.id)) {
      const {resolve, reject, timer} = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    }
  }
});
const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++messageId;
  pending.set(id, {resolve, reject, timer:setTimeout(() => {
    pending.delete(id);
    reject(Error("CDP did not respond to " + method));
  }, 15000)});
  browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + "\0");
});
let tab;
const run = async (expression, contextId, userGesture = false) => {
  const {result, exceptionDetails} = await call("Runtime.evaluate", {
    expression, awaitPromise:true, returnByValue:true, contextId, userGesture
  }, tab);
  if (exceptionDetails) throw Error(result.description ?? exceptionDetails.text);
  return result.value;
};

async function setPopup(extensionId, checked, output, compare, temporal, detail) {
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
      const history = document.querySelector("#temporal:enabled");
      const detailControl = document.querySelector("#detail:enabled");
      if (!button || !selector || !comparison || !history || !detailControl) throw Error("Popup controls unavailable");
      const previousOutput = selector.value;
      const output = ${JSON.stringify(output)};
      if (output && output !== selector.value) {
        selector.value = output;
        selector.dispatchEvent(new Event("change", {bubbles:true}));
      }
      if (button.checked !== ${checked}) button.click();
      if (typeof ${compare} === "boolean" && comparison.checked !== ${compare}) comparison.click();
      if (typeof ${temporal} === "boolean" && history.checked !== ${temporal}) history.click();
      if (typeof ${detail} === "number" && Number(detailControl.value) !== ${detail}) {
        detailControl.value = String(${detail});
        detailControl.dispatchEvent(new Event("change", {bubbles:true}));
      }
      return { enabled:button.checked, output:selector.value, previousOutput, compare:comparison.checked,
        temporal:history.checked, detail:Number(detailControl.value) };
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
  if (monitorTest) await call("Page.bringToFront", {}, tab);
  await call("Page.navigate", {url}, tab);
  let isolated;
  for (let i = 0; i < 50; i++) {
    isolated = [...(realms.get(tab)?.values() ?? [])].find(context => context.name === "DLSS for YouTube");
    if (isolated && await run("Boolean(document.querySelector('video'))").catch(() => false)) break;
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
  isolated = [...(realms.get(tab)?.values() ?? [])].find(context =>
    context.name === "DLSS for YouTube" && context.auxData?.frameId === frameTree.frame.id);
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

  if (mode === "source-ladder") {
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
      compare, temporal:false, detailBoost:requestedDetail }) + ")", isolated.id);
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
            ${dlss ? "!!lastShown && !overlay.hidden && lastShown.interframe" : "overlay.hidden"};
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
      await delay(1000);
      const bounds = await geometry();
      verifyScreen(bounds, phase !== "windowed");
      await run(`(() => {
        clearStats();
        const v = document.querySelector("#movie_player video.html5-main-video");
        const start = v.getVideoPlaybackQuality(), at = v.currentTime, wall = performance.now();
        const gaps = [], refresh = [], originalGaps = [];
        const invalid = () => document.hidden || v.seeking || v.paused ||
          v.videoWidth !== 1920 || v.videoHeight !== 1080 || !!v.closest(".ad-showing,.ad-interrupting");
        let interrupted = false;
        let seen = overlay.hidden ? undefined : lastShown?.id;
        let count = 0, previous, lastTick, tick, hiddenTicks = 0, sourceTick, lastSource;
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
          if (overlay.hidden) hiddenTicks++;
          else if (lastShown && lastShown.id !== seen) {
            if (previous !== undefined) gaps.push(now - previous);
            previous = now; seen = lastShown.id; count++;
          }
          tick = requestAnimationFrame(observe);
        }
        tick = requestAnimationFrame(observe);
        globalThis.finishMonitorSample = () => {
          cancelAnimationFrame(tick);
          v.cancelVideoFrameCallback(sourceTick);
          const end = v.getVideoPlaybackQuality(), seconds = (performance.now() - wall) / 1000;
          return {seconds, interrupted, startTime:at, mediaSeconds:v.currentTime - at, originalGapMs:summary(originalGaps),
            sourceFrames:end.totalVideoFrames - start.totalVideoFrames,
            sourceDrops:end.droppedVideoFrames - start.droppedVideoFrames, observedFps:count / seconds,
            gapMs:summary(gaps), rafMs:summary(refresh), canvasOptions:display.getContextAttributes(),
            gapsOver50ms:gaps.filter(x => x > 50.5).length, hiddenTicks,
            playback:metrics()};
        };
      })()`, isolated.id);
      await delay(1000 * Number(duration));
      const sample = await run("finishMonitorSample()", isolated.id);
      const endBounds = await geometry();
      verifyScreen(endBounds, phase !== "windowed");
      if ([bounds, endBounds].some(b => b.input[0] !== 1920 || b.input[1] !== 1080) ||
          sample.interrupted || sample.mediaSeconds < sample.seconds * 0.95 || !sample.sourceFrames) {
        throw Error(phase + " lost 1080p playback during measurement");
      }
      console.log(JSON.stringify({phase, bounds, ...sample}));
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
    await run(`chrome.runtime.connect = () => ({
      onDisconnect:{addListener(){}}, disconnect(){},
      onMessage:{addListener(listener){ queueMicrotask(() => listener({
        port:${server.address().port}, token:"a".repeat(64), inFlightLimit:6, avc:true
      })); }}
    })`, isolated.id);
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
      return {playing:!video.paused, earlyFrames, qualified, oldPictureDropped, keptAfterLate, fellBack, stayedOriginal,
        survivedResize, earlyRecovery, qualifiedAgain, seekKeptQuality, newSourceClearedQuality,
        clearedOnReset:!keepOriginal && overlay.hidden};
    })()`, isolated.id);
    if (!result.playing || result.earlyFrames.some(Boolean) || result.earlyRecovery.some(Boolean) ||
        !["qualified", "oldPictureDropped", "keptAfterLate", "fellBack", "stayedOriginal", "survivedResize", "qualifiedAgain", "seekKeptQuality",
          "newSourceClearedQuality", "clearedOnReset"]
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
        isolated = [...(realms.get(tab)?.values() ?? [])].find(context => context.name === "DLSS for YouTube");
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
  for (const fixture of fixtures) fixture.close();
}
