import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const [input, bitstream, sampleCount = "600", cadence = "60"] = process.argv.slice(2);
const samples = Number(sampleCount), fps = Number(cadence);
if (!input || !bitstream || !Number.isSafeInteger(samples) || samples < 1 || ![0, 30, 60].includes(fps)) {
  throw Error("Usage: node tools/bench-stream.mjs input-1080p.i420 output.h264 [frames] [0|30|60]");
}
const frameBytes = 1920 * 1080 * 3 / 2;
const output = process.env.DLSS_TEST_OUTPUT ?? "2160p";
if (!["1440p", "1800p", "2160p"].includes(output)) throw Error("Use 1440p, 1800p or 2160p for this benchmark");
const source = await readFile(input);
if (!source.length || source.length % frameBytes) throw Error("Expected complete 1080p I420 frames");
const sourceFrames = source.length / frameBytes;
const origin = "chrome-extension://" + "a".repeat(32);
const helper = spawn(process.env.DLSS_TEST_HELPER ?? "./build/dlss-host.exe", [origin + "/"],
  { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
const closed = once(helper, "close");
const stdout = helper.stdout.iterator();
let benchmarkFinished = false;

try {
  let message = Buffer.alloc(0);
  while (message.length < 4 || message.length < message.readUInt32LE() + 4) {
    const {value, done} = await stdout.next();
    if (done) throw Error("Helper closed before sending credentials");
    message = Buffer.concat([message, value]);
  }
  const {port, token, error} = JSON.parse(message.subarray(4, 4 + message.readUInt32LE()));
  if (error) throw Error(error);
  const url = "http://127.0.0.1:" + port + "/frame?layout=i420&matrix=709&range=limited&output=" +
    output + "&packing=avc-p&detail=2&epoch=0";
  const headers = { Origin: origin, Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" };
  async function request(id, key = false) {
    const start = performance.now();
    const offset = (id % sourceFrames) * frameBytes;
    const response = await fetch(url + "&id=" + id + (key ? "&key=1" : ""), {
      method: "POST", headers, body: source.subarray(offset, offset + frameBytes), signal: AbortSignal.timeout(15000)
    });
    if (response.status === 429) {
      await response.arrayBuffer();
      return { id, drop: response.headers.get("X-DLSS-Drop") ?? "unknown" };
    }
    if (!response.ok || response.headers.get("content-type") !== "video/h264") {
      throw Error("Expected H.264 from the helper, received HTTP " + response.status);
    }
    const reference = response.headers.get("x-dlss-reference");
    if (reference === null || !/^\d+$/.test(reference) || Number(reference) >= id) throw Error("Invalid frame reference");
    const timing = response.headers.get("server-timing");
    const packet = Buffer.from(await response.arrayBuffer());
    if (!packet.length) throw Error("Empty H.264 packet");
    return { id, reference: Number(reference), packet, async: timing?.includes("nvenc-async") === true,
      latency: performance.now() - start, native: Number(/dlss;dur=([\d.]+)/.exec(timing ?? "")?.[1]) };
  }

  const warmup = 30;
  const firstFrame = await request(1);
  if (firstFrame.drop) throw Error("First frame was dropped");
  for (let id = 2; id <= warmup; ++id) await request(id);
  const start = performance.now();
  const results = [];
  const pending = new Set();
  for (let i = 0; i < samples; ++i) {
    const id = warmup + 1 + i;
    if (fps) {
      const wait = start + i * 1000 / fps - performance.now();
      if (wait >= 1) await delay(wait);
    }
    if (pending.size === (fps ? 6 : 3)) {
      if (fps) {
        results.push({ id, drop: "client busy" });
        continue;
      }
      await Promise.race(pending);
    }
    const work = request(id, i === 0).then(result => results.push(result), error => results.push({ id, error }))
      .finally(() => pending.delete(work));
    pending.add(work);
  }
  await Promise.all(pending);
  const seconds = (performance.now() - start) / 1000;
  const drops = {};
  let previous = 0;
  const frames = [];
  for (const result of results.sort((a, b) => a.id - b.id)) {
    if (result.error) throw result.error;
    if (result.drop) {
      drops[result.drop] = (drops[result.drop] ?? 0) + 1;
      continue;
    }
    if (result.reference && result.reference !== previous) throw Error("Broken H.264 dependency at frame " + result.id);
    previous = result.id;
    frames.push(result);
  }
  if (!frames.length) throw Error("No encoded frames");
  await writeFile(bitstream, Buffer.concat(frames.map(frame => frame.packet)));
  const p95 = key => {
    const values = frames.map(frame => frame[key]).sort((a, b) => a - b);
    return values[Math.ceil(values.length * 0.95) - 1];
  };
  console.log(JSON.stringify({ output, samples, cadence:fps || "saturated", seconds, frames:frames.length,
    completedFps:frames.length / seconds, drops, asyncFrames:frames.filter(frame => frame.async).length,
    p95RoundTripMs:p95("latency"), p95NativeMs:p95("native"), firstFrameMs:firstFrame.latency }));
  benchmarkFinished = true;
} finally {
  helper.stdin.end();
  const [code, signal] = await closed;
  if (benchmarkFinished && (code !== 0 || signal)) throw Error("Native helper exited with " + (signal ?? code));
}
