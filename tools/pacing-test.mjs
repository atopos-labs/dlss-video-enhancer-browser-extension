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
  performance: { now: () => 0 }
});
for (const filename of ["format.js", "player.js"]) {
  const file = new URL("../extension/" + filename, import.meta.url);
  vm.runInContext(await readFile(file, "utf8"), context, { filename: file.pathname });
}

// Replay a 23.976 FPS source against a 60 Hz compositor with reproducible
// arrival jitter. Only the canvas draw is replaced; scheduling is production code.
const result = vm.runInContext(`(() => {
  video = { currentTime: 0 };
  slowSource = true;
  const refresh = 1000 / 60, interval = 1000 * 1001 / 24000;
  const frames = Array.from({ length: 240 }, (_, index) => {
    const expected = Math.ceil(index * interval / refresh) * refresh;
    return { id: index + 1, mediaTime: index * interval / 1000, sourceDisplayTime: expected,
      arrival: expected + 55 + (index * 37) % 43 + (index % 17 === 0 ? 27 : 0) };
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
  for (time = 0; time < 10250; time += refresh) {
    video.currentTime = (time + Math.sin(time / 39) * 7) / 1000;
    while (frames[0]?.arrival <= time) {
      const job = frames.shift();
      updateStreamDelay((video.currentTime - job.mediaTime) * 1000);
      presentationQueue.push({ job, result: {} });
      presentationQueue.sort((a,b) => a.job.mediaTime - b.job.mediaTime);
    }
    presentQueuedFrame(time);
  }
  previousSourceFrame = { mediaTime: lastShown.media };
  const heldDuringSourceStall = !displayedFrameExpired(time + 500);
  previousSourceFrame.mediaTime += 0.25;
  const expiredAfterSourceAdvanced = displayedFrameExpired(time + 500);
  return { drawn, hitches, reversed, staleDrops: stats.staleDrops, lag: summary(lag),
    heldDuringSourceStall, expiredAfterSourceAdvanced };
})()`, context);
assert.equal(result.drawn, 240);
assert.equal(result.staleDrops, 0);
assert.equal(result.reversed, 0);
assert.ok(result.hitches <= 8, "Too many draw gaps over 50.5 ms");
assert.ok(result.lag.p95 <= 150, "Picture lag exceeded the timing budget");
assert.equal(result.heldDuringSourceStall, true);
assert.equal(result.expiredAfterSourceAdvanced, true);
console.log(JSON.stringify(result, null, 2));
