import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const event = { addListener() {} };
const context = vm.createContext({
  location: {},
  window: { addEventListener() {} },
  document: {
    addEventListener() {},
    createElement() {
      return {
        addEventListener() {},
        style: { setProperty() {} },
        setAttribute() {},
        append(...children) { this.lastElementChild = children.at(-1); },
        getContext() { return {}; }
      };
    }
  },
  chrome: {
    runtime: { onMessage: event },
    storage: { onChanged: event, local: { get: () => new Promise(() => {}) } }
  },
  performance: { now: () => 0 },
  setTimeout(callback, delay) { return { callback, delay }; },
  clearTimeout(timer) { if (timer) timer.cancelled = true; }
});
for (const filename of ["format.js", "stream-decoder.js", "player.js"]) {
  const file = new URL("../extension/" + filename, import.meta.url);
  vm.runInContext(await readFile(file, "utf8"), context, { filename: file.pathname });
}

// Replay a 23.976 FPS source against a 60 Hz compositor with reproducible
// arrival jitter. Only the canvas draw is replaced; scheduling is production code.
const replay = bursts => vm.runInContext(`(() => {
  const bursts = ${bursts};
  clearStats();
  lastShown = undefined;
  filmDeadline = undefined;
  streamDelay = initialStreamDelay;
  arrivalLags.length = 0;
  delaySamples = 0;
  enabled = true;
  video = { currentTime: 0 };
  slowSource = true;
  const refresh = 1000 / 60, interval = 1000 * 1001 / 24000;
  let previousArrival = 0;
  const frames = Array.from({ length: 240 }, (_, index) => {
    const expected = Math.ceil(index * interval / refresh) * refresh;
    const delay = bursts ? 80 + (index % 19 < 4 ? 76 : 0) + (index * 7) % 13 :
      55 + (index * 37) % 43 + (index % 17 === 0 ? 27 : 0);
    const arrival = bursts ? Math.max(expected + delay, previousArrival + 1) : expected + delay;
    previousArrival = arrival;
    return { id: index + 1, mediaTime: index * interval / 1000, sourceDisplayTime: expected, arrival };
  }).sort((a,b) => a.arrival - b.arrival);
  let time, drawn = 0, hitches = 0, reversed = 0;
  const lag = [];
  present = job => {
    if (lastShown && job.mediaTime <= lastShown.media) { reversed++; return; }
    if (lastShown && time - lastShown.wall > 50.5) hitches++;
    drawn++;
    lastShown = { media: job.mediaTime, id: job.id, wall: time };
    lag.push((video.currentTime - job.mediaTime) * 1000);
  };
  let playoutLimit = 0;
  for (time = 0; time < 10250; time += refresh) {
    video.currentTime = (time + Math.sin(time / 39) * 7) / 1000;
    while (frames[0]?.arrival <= time) {
      const job = frames.shift();
      updateStreamDelay((video.currentTime - job.mediaTime) * 1000);
      presentationQueue.push({ job, result: {} });
      presentationQueue.sort((a,b) => a.job.mediaTime - b.job.mediaTime);
    }
    presentQueuedFrame(time);
    playoutLimit = Math.max(playoutLimit, streamDelay);
  }
  previousSourceFrame = { mediaTime: lastShown.media };
  const heldDuringSourceStall = !displayedFrameExpired(time + 500);
  previousSourceFrame.mediaTime += 0.25;
  const expiredAfterSourceAdvanced = displayedFrameExpired(time + 500);
  return { drawn, hitches, reversed, staleDrops: stats.staleDrops, lag: summary(lag), playoutLimit,
    heldDuringSourceStall, expiredAfterSourceAdvanced };
})()`, context);
const result = replay(false);
assert.equal(result.drawn, 240);
assert.equal(result.staleDrops, 0);
assert.equal(result.reversed, 0);
assert.ok(result.hitches <= 8, "Too many draw gaps over 50.5 ms");
assert.ok(result.lag.p95 <= 150, "Picture lag exceeded the timing budget");
assert.equal(result.heldDuringSourceStall, true);
assert.equal(result.expiredAfterSourceAdvanced, true);

const burstResult = replay(true);
assert.ok(burstResult.drawn >= 230, "Browser timing bursts dropped too many film frames: " + JSON.stringify(burstResult));
assert.equal(burstResult.reversed, 0);
assert.ok(burstResult.lag.p95 <= 200, "Burst replay exceeded the 4K film deadline");
assert.equal(burstResult.playoutLimit, 135);

const capacity = vm.runInContext(`(() => {
  const addPending = packetReceived => pending.set(pending.size, { output, packetReceived });
  for (let i = 0; i < 6; i++) addPending(undefined);
  const fullBridge = hasCaptureCapacity(6, 2);
  pending.get(0).packetReceived = 100;
  const availableBridge = hasCaptureCapacity(6, 2);
  const fullLegacy = hasCaptureCapacity(6, 0);
  addPending(100);
  addPending(100);
  const fullPipeline = hasCaptureCapacity(6, 2);
  pending.clear();
  pending.set(0, { output: "different" });
  const changingOutput = hasCaptureCapacity(6, 2);
  return [fullBridge, availableBridge, fullLegacy, fullPipeline, changingOutput];
})()`, context);
assert.deepEqual(Array.from(capacity), [false, true, false, false, false]);

const uploadOrder = vm.runInContext(`(() => {
  pending.clear();
  video.currentTime = 10;
  const sent = [];
  const current = { blobUpload:true, channel:{ postMessage: payload => sent.push(payload.id) } };
  const late = {id:1, generation, mediaTime:9.80, orderedUpload:true};
  const first = {id:2, generation, mediaTime:9.93, orderedUpload:true};
  const second = {id:3, generation, mediaTime:9.97, orderedUpload:true, upload:{id:3}};
  for (const job of [late, first, second]) pending.set(job.id, job);
  flushFilmUploads(current);
  const waitedForFirst = !pending.has(late.id) && sent.length === 0;
  first.upload = {id:2};
  flushFilmUploads(current);
  return [waitedForFirst, ...sent, first.upload === undefined, second.upload === undefined];
})()`, context);
assert.deepEqual(Array.from(uploadOrder), [true, 2, 3, true, true]);

const recovery = vm.runInContext(`(() => {
  pending.clear();
  session = { interframe:true, transportFailures:0 };
  let fatal = 0;
  fail = () => fatal++;
  function loseResponse(id, epoch = generation) {
    pending.set(id, {id, generation:epoch});
    receive({id, dropped:true, transportFailure:true});
  }
  loseResponse(1, generation - 1);
  const ignoredOldResponse = stats.transportDrops === 0 && session.transportFailures === 0;
  loseResponse(2);
  const requestedKey = session.forceKey && fatal === 0;
  loseResponse(3);
  loseResponse(4);
  return [ignoredOldResponse, requestedKey, fatal, stats.transportDrops, pending.size];
})()`, context);
assert.deepEqual(Array.from(recovery), [true, true, 1, 3, 0]);

const gapRecovery = vm.runInContext(`(() => {
  const drops = [];
  let keyRequests = 0;
  const decoder = new InterframeDecoder(result => drops.push(result.id), () => {}, () => keyRequests++, 70);
  decoder.submit = () => true;
  decoder.decode({id:1, reference:0});
  decoder.decode({id:3, reference:2});
  const firstGapTimer = decoder.gapTimer;
  decoder.decode({id:5, reference:4});
  const keptTimer = decoder.gapTimer === firstGapTimer;
  decoder.decode({id:2, reference:1});
  const restarted = firstGapTimer.cancelled && decoder.gapTimer !== firstGapTimer;
  decoder.decode({id:4, reference:3});
  return [keptTimer, restarted, decoder.lastInput, drops.length, keyRequests, decoder.gapTimer === undefined];
})()`, context);
assert.deepEqual(Array.from(gapRecovery), [true, true, 5, 0, 0, true]);

const generationCadence = vm.runInContext(`(() => {
  video = {requestVideoFrameCallback() {}};
  session = undefined;
  generationEnabled = true;
  capture = () => {};
  holdOriginalForRecovery = () => {};
  return [24, 30000 / 1001, 30, 60].map(fps => {
    previousSourceFrame = undefined;
    sourceIntervals.length = 0;
    generationInterval = undefined;
    for (let n = 0; n < 20; n++) frame(0, {mediaTime:n / fps, presentedFrames:n});
    return generationInterval > 0;
  });
})()`, context);
assert.deepEqual(Array.from(generationCadence), [true, true, false, false]);
// Measure picture-time advances, since an FPS counter also counts near-duplicates.
const advances = vm.runInContext(`(() => {
  enabled = false;
  keepOriginal = false;
  overlay.hidden = false;
  generationInterval = 1000 * 1001 / 24000;
  generationRenderer = {draw: () => true};
  generatedMedia = nextGenerationTick = undefined;
  lastShown = {id:0, media:0, wall:0};
  presentationQueue.length = 0;
  for (let id = 1; id <= 72; id++) {
    presentationQueue.push({job:{id, mediaTime:id * generationInterval / 1000},
      result:{decodedFrame:{close() {}}}});
  }
  present = job => {
    lastShown = {id:job.id, media:job.mediaTime, wall:performance.now()};
    generatedMedia = undefined;
  };
  const steps = [];
  let previous = 0;
  for (let tick = 1; tick <= 175; tick++) {
    const now = tick * generationPeriod;
    video.currentTime = (now + playoutDelay() + 4) / 1000;
    presentInterpolationTick(now);
    const media = generatedMedia ?? lastShown.media;
    steps.push((media - previous) * 1000);
    previous = media;
  }
  return steps;
})()`, context);
assert.ok(Math.min(...advances) > 13 && Math.max(...advances) < 22,
  "23.976 FPS pan should advance evenly across each pair's two or three display slots");
console.log(JSON.stringify({ordinary: result, bursts: burstResult}, null, 2));
