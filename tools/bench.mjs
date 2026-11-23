import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { decodeLz4 } from "../extension/lz4.js";

const origin = "chrome-extension://" + "a".repeat(32);
const host = spawn(process.env.DLSS_TEST_HELPER ?? "./build/dlss-host.exe", [origin + "/"],
  { stdio: ["pipe", "pipe", "inherit"] });
const reader = host.stdout.iterator();
const bytes = await readFile(process.argv[2] ?? ".test/input-1080p.i420");
const source = bytes.subarray(0, 1920 * 1080 * 3 / 2);
const samples = Number(process.argv[3] ?? 180);
const outputs = (process.argv[4] ?? "2160p").split(",");
const depths = (process.argv[5] ?? "1").split(",").map(Number);
const packings = (process.argv[6] ?? "raw").split(",");
const sizes = new Map([["1440p", 2560 * 1440], ["1800p", 3200 * 1800], ["2160p", 3840 * 2160]]);
let connection = Buffer.alloc(0);
try {
  while (connection.length < 4 || connection.length - 4 < connection.readUInt32LE()) {
    const {value, done} = await reader.next();
    if (done) throw Error("Native host closed before sending credentials");
    connection = Buffer.concat([connection, value]);
  }
  const {port, token, error} = JSON.parse(connection.subarray(4, 4 + connection.readUInt32LE()));
  if (error) throw Error(error);
  const url = "http://127.0.0.1:" + port + "/frame?layout=i420&matrix=709&range=limited";
  const headers = { Origin: origin, Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" };
  const wrongOrigin = await fetch(url, {method:"POST", headers:{...headers, Origin:"https://example.com"}, body:source});
  const wrongToken = await fetch(url, {method:"POST", headers:{...headers, Authorization:"Bearer invalid"}, body:source});
  if (wrongOrigin.status !== 403 || wrongToken.status !== 401) throw Error("Loopback authentication failed");
  const invalidOutput = await fetch(url + "&output=invalid", {method:"POST", headers, body:source});
  if (invalidOutput.status !== 400) throw Error("The helper accepted an invalid output resolution");
  const summary = values => {
    const sorted = [...values].sort((a, b) => a - b);
    const mean = values.reduce((a,b) => a+b, 0) / values.length;
    return {mean, median:sorted[Math.floor(values.length/2)], p95:sorted[Math.ceil(values.length*.95)-1]};
  };
  for (const output of outputs) {
    if (!sizes.has(output)) throw Error("Unknown benchmark output " + output);
    async function requestFrame(packing, verify = false) {
      const started = performance.now();
      const response = await fetch(url + "&output=" + output + "&packing=" + packing + (verify ? "&verify=1" : ""), {
        method:"POST", headers, body:source, signal:AbortSignal.timeout(5000)
      });
      if (response.status === 429) { await response.arrayBuffer(); return null; }
      if (!response.ok) throw Error(await response.text());
      const wire = await response.arrayBuffer();
      const expected = sizes.get(output) * 3 / 2;
      const compressed = response.headers.get("content-type") === "application/vnd.dlss.nv12-lz4";
      const pixels = compressed ? decodeLz4(wire, expected) : wire;
      if (pixels.byteLength !== expected) throw Error("Wrong output dimensions");
      const duration = performance.now() - started;
      const timing = response.headers.get("server-timing") ?? "";
      const service = Number(/dlss;dur=([\d.]+)/.exec(timing)?.[1]);
      const queue = Number(/gpuqueue;dur=([\d.]+)/.exec(timing)?.[1] ?? 0);
      return {duration, service, queue, wireBytes:wire.byteLength, pixels,
        checksum:response.headers.get("x-frame-checksum")};
    }
    if (packings.includes("lz4")) {
      const packed = await requestFrame("lz4", true);
      let checksum = 2166136261;
      for (const byte of new Uint8Array(packed.pixels)) checksum = Math.imul(checksum ^ byte, 16777619);
      if (String(checksum >>> 0) !== packed.checksum) throw Error("Packed DLSS frame differs from its raw input");
      console.log(JSON.stringify({output, checksumMatches:true, rawBytes:packed.pixels.byteLength,
        packedBytes:packed.wireBytes}));
    }
    for (const packing of packings) for (const depth of depths) {
      if (depth !== 1 && depth !== 2) throw Error("Use an in-flight depth of 1 or 2");
      for (let i = 0; i < 5; i++) await requestFrame(packing);
      const started = performance.now();
      let next = 0;
      const results = [];
      const workers = Array.from({length:depth}, async () => {
        while (next++ < samples) {
          const frame = await requestFrame(packing);
          if (frame) {
            const {pixels, ...metrics} = frame;
            results.push(metrics);
          }
        }
      });
      await Promise.all(workers);
      const seconds = (performance.now() - started) / 1000;
      console.log(JSON.stringify({output, packing, depth, samples, completed:results.length,
        dropped:samples - results.length, wrongOrigin:wrongOrigin.status, wrongToken:wrongToken.status,
        invalidOutput:invalidOutput.status, roundTripMs:summary(results.map(f => f.duration)),
        nativeMs:summary(results.map(f => f.service)), helperQueueMs:summary(results.map(f => f.queue)),
        httpAndCopyMs:summary(results.map(f => f.duration - f.service - f.queue)),
        wireBytes:summary(results.map(f => f.wireBytes)),
        completedFps:results.length / seconds
      }, null, 2));
    }
  }
} finally {
  host.stdin.end();
}
