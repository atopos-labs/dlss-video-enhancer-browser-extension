import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";

const sourceFps = "24000/1001";
const outputFps = 60;
const startCode = Buffer.from([0, 0, 1]);
const encode = ["-c:v", "h264_vulkan", "-async_depth", "1", "-bf", "0", "-g", "60", "-qp", "22",
  "-bsf:v", "h264_metadata=aud=insert", "-flush_packets", "1", "-f", "h264", "pipe:1"];
const vulkan = ["-init_hw_device", "vulkan=fg:0", "-filter_hw_device", "fg"];

function *accessUnits(chunk) {
  let start = 0;
  let hasAud = false;
  for (let offset = 0; ; ) {
    const code = chunk.indexOf(startCode, offset);
    if (code < 0 || code + 3 >= chunk.length) break;
    offset = code + 3;
    if ((chunk[offset] & 31) !== 9) continue;
    const begin = code > 0 && chunk[code - 1] === 0 ? code - 1 : code;
    if (hasAud) {
      yield chunk.subarray(start, begin);
      start = begin;
    }
    hasAud = true;
  }
  return chunk.subarray(start);
}

export async function startInterpolationBench(backend, origin = "http://127.0.0.1:18765") {
  if (!["ffmpeg", "rife"].includes(backend)) throw Error("Unknown interpolation candidate");
  const ffmpeg = process.env.DLSS_BENCH_FFMPEG;
  if (!ffmpeg) throw Error("Set DLSS_BENCH_FFMPEG to the FFmpeg build used for testing");
  const token = randomBytes(24).toString("hex");
  const processes = [];
  let output;
  let input;
  let closed = false;
  let received = 0;
  let written = 0;
  let encoded = 0;
  let failure = "";
  let stderr = "";
  const start = (program, args) => {
    const child = spawn(program, args, {windowsHide:true, stdio:["pipe", "pipe", "pipe"]});
    processes.push(child);
    child.on("error", error => { failure = error.message; });
    child.stdin.on("error", error => { if (!closed) failure = error.message; });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-6000); });
    child.on("exit", code => {
      if (code !== 0 && !closed) failure = stderr || `Process exited with ${code}`;
    });
    return child;
  };

  function launch(response) {
    const flags = ["-hide_banner", "-nostdin", "-loglevel", "info", "-analyzeduration", "1", "-probesize", "32768",
      "-flags", "low_delay"];
    let encoder;
    if (backend === "ffmpeg") {
      encoder = start(ffmpeg, [...flags, ...vulkan, "-hwaccel", "vulkan", "-hwaccel_device", "fg",
        "-hwaccel_output_format", "vulkan", "-r", sourceFps, "-f", "h264", "-i", "pipe:0", "-an", "-vf",
        "fruc_vulkan=fps=60:perf=fast:grid=4", ...encode]);
      input = encoder.stdin;
    } else {
      const {DLSS_BENCH_RIFE_PLUGIN: plugin, DLSS_BENCH_RIFE_MODEL: model} = process.env;
      if (!plugin || !model) throw Error("Set DLSS_BENCH_RIFE_PLUGIN and DLSS_BENCH_RIFE_MODEL");
      const rife = start(process.env.DLSS_BENCH_PYTHON ?? "python", [resolve("tools/bench-rife-lite.py"),
        ffmpeg, plugin, model, "pipe:0", "3840", "2160", "24000", "--requests", "1", "--pipe"]);
      encoder = start(ffmpeg, [...flags, ...vulkan, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "3840x2160",
        "-framerate", String(outputFps), "-i", "pipe:0", "-vf", "format=nv12,hwupload", ...encode]);
      rife.stdout.pipe(encoder.stdin);
      input = rife.stdin;
    }
    let remainder = Buffer.alloc(0);
    encoder.stdout.on("data", chunk => {
      const units = accessUnits(Buffer.concat([remainder, chunk]));
      for (;;) {
        const {done, value} = units.next();
        if (done) { remainder = value; break; }
        const header = Buffer.alloc(8);
        header.writeUInt32LE(value.length);
        header.writeUInt32LE(encoded++, 4);
        response.write(header);
        if (!response.write(value)) {
          encoder.stdout.pause();
          response.once("drain", () => encoder.stdout.resume());
        }
      }
    });
    encoder.stdout.on("end", () => response.end());
  }

  // Benchmark service only. Accept the configured test origin and an ephemeral bearer token.
  const server = createServer(async (request, response) => {
    const requestOrigin = request.headers.origin;
    // Privileged extension fetches can omit Origin. They still need the bearer token.
    if ((requestOrigin || !origin.startsWith("chrome-extension://")) && requestOrigin !== origin) {
      response.writeHead(403).end("Candidate origin rejected");
      return;
    }
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
    try {
      if (request.method === "GET" && request.url === "/output" && !output) {
        output = response;
        launch(response);
        response.writeHead(200, {"Content-Type":"application/octet-stream"});
        response.flushHeaders();
      } else if (request.method === "POST" && request.url === "/input" && input && !failure) {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 4 * 1024 * 1024) { response.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        if (input.writableLength + bytes > 8 * 1024 * 1024) throw Error("Candidate input exceeded its 8 MiB queue");
        input.write(Buffer.concat(chunks), error => {
          if (error && !closed) failure = error.message;
          if (!error) written++;
        });
        received++;
        response.writeHead(204).end();
      } else {
        response.writeHead(503).end(failure || "Candidate unavailable");
      }
    } catch (error) {
      failure ||= error.message;
      if (!response.headersSent) response.writeHead(503);
      response.end(failure);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`, token,
    stats: () => ({received, written, encoded, inputQueuedBytes:input?.writableLength, failure, stderr:stderr.trim()}),
    async close() {
      closed = true;
      output?.destroy();
      for (const child of processes.toReversed()) child.kill();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

// Installed by the test harness in the extension iframe. The page gets only a private message port.
export function installInterpolationBenchTransport({url, token, nonce, parentOrigin}) {
  const headers = {Authorization:`Bearer ${token}`};
  window.addEventListener("message", function connect(event) {
    if (event.source !== parent || event.origin !== parentOrigin || event.data?.candidateNonce !== nonce ||
        event.ports.length !== 1) return;
    window.removeEventListener("message", connect);
    const port = event.ports[0];
    const controller = new AbortController();
    const signal = controller.signal;
    const stream = fetch(url + "/output", {headers, signal}).then(async response => {
      if (!response.ok) throw Error((await response.text()) || `Candidate stream HTTP ${response.status}`);
      return response;
    });
    port.onmessage = async ({data}) => {
      if (data === "close") { controller.abort(); port.close(); return; }
      try {
        await stream;
        const response = await fetch(url + "/input", {method:"POST", body:data, headers, signal});
        if (!response.ok) throw Error(await response.text());
        port.postMessage({written:true});
      } catch (error) {
        if (!signal.aborted) port.postMessage({error:error.message});
      }
    };
    stream.then(async response => {
      for await (const chunk of response.body) port.postMessage({chunk}, [chunk.buffer]);
      if (!signal.aborted) port.postMessage({error:"Candidate stream ended"});
    }).catch(error => { if (!signal.aborted) port.postMessage({error:error.message}); });
  });
}

// Called in the Chrome test extension's isolated world. Ordinary DLSS keeps decoding its base pictures.
export function attachInterpolationBench({url, token, nonce, bridgeOrigin}) {
  const headers = {Authorization:`Bearer ${token}`};
  const controller = new AbortController();
  const picture = document.createElement("canvas");
  picture.width = 3840;
  picture.height = 2160;
  picture.hidden = true;
  processedLayer.append(picture);
  const context = picture.getContext("2d", {alpha:false});
  const queued = [];
  const arrivals = [];
  const sourceTimes = [];
  const sourceIds = [];
  let startMedia;
  let lastInput;
  let pendingUploads = 0;
  let uploads = Promise.resolve();
  let drops = 0;
  let decoded = 0;
  let drawn = 0;
  let media;
  let lastDraw;
  let start;
  let error;
  let inspector;
  let tick;
  let delay = 170;
  let remainder = new Uint8Array(0);
  const outputLags = [];
  let baseline = {drawn:0, decoded:0, drops:0};
  let transport;
  let ack;
  const decoder = new VideoDecoder({ output: frame => {
    if (startMedia === undefined) { frame.close(); return; }
    const coordinate = frame.timestamp / 1000000 * (24000 / 1001);
    const before = Math.floor(coordinate);
    const from = sourceTimes[before] ?? startMedia + before * (1001 / 24000);
    const to = sourceTimes[before + 1] ?? from + (1001 / 24000);
    const pts = from + (coordinate - before) * (to - from);
    if (frame.displayWidth !== 3840 || frame.displayHeight !== 2160) {
      error = `Wrong candidate size: ${frame.displayWidth} × ${frame.displayHeight}`;
      frame.close();
      return;
    }
    inspector?.(frame, pts, coordinate - before, sourceIds[before], sourceIds[before + 1]);
    decoded++;
    arrivals.push((video.currentTime - pts) * 1000);
    if (arrivals.length > 90) arrivals.shift();
    if (decoded % 16 === 0) delay = Math.min(350, Math.max(100, summary(arrivals).p95 + 15));
    queued.push({frame, pts});
    if (queued.length > 16) { queued.shift().frame.close(); drops++; }
  }, error: failure => { error = failure.message; } });
  decoder.configure({codec:"avc1.640034", codedWidth:3840, codedHeight:2160, optimizeForLatency:true,
    hardwareAcceleration:"prefer-hardware"});

  function decodeChunk(chunk) {
    const buffer = new Uint8Array(remainder.length + chunk.length);
    buffer.set(remainder);
    buffer.set(chunk, remainder.length);
    const view = new DataView(buffer.buffer);
    let offset = 0;
    while (offset + 8 <= buffer.length) {
      const length = view.getUint32(offset, true);
      const index = view.getUint32(offset + 4, true);
      if (offset + 8 + length > buffer.length) break;
      const data = buffer.subarray(offset + 8, offset + 8 + length);
      let key = false;
      for (let i = 0; i + 3 < data.length; i++) {
        if (!data[i] && !data[i + 1] && data[i + 2] === 1 && (data[i + 3] & 31) === 5) { key = true; break; }
      }
      decoder.decode(new EncodedVideoChunk({type:key ? "key" : "delta", data, timestamp:Math.round(index * 1000000 / 60)}));
      offset += 8 + length;
    }
    remainder = buffer.slice(offset);
  }

  if (nonce) {
    const channel = new MessageChannel();
    transport = channel.port1;
    transport.onmessage = ({data}) => {
      try {
        if (data.chunk) decodeChunk(data.chunk);
        if (data.error) error ||= data.error;
      } catch (failure) { error ||= failure.message; }
      if (data.written || data.error) ack?.();
    };
    session.frame.contentWindow.postMessage({candidateNonce:nonce}, bridgeOrigin, [channel.port2]);
  } else {
    start = fetch(url + "/output", {headers, signal:controller.signal});
    start.then(async response => {
      if (!response.ok) throw Error(await response.text());
      for await (const chunk of response.body) decodeChunk(chunk);
      if (!controller.signal.aborted) error ||= "Candidate stream ended";
    }).catch(failure => { if (!controller.signal.aborted) error ||= failure.message; });
  }

  const submit = StreamDecoder.prototype.submit;
  StreamDecoder.prototype.submit = function (packet, output, type) {
    const job = pending.get(packet.id);
    if (job && packet.reference !== undefined && output === "2160p" && !error) {
      if (startMedia === undefined && packet.reference === 0) startMedia = job.mediaTime;
      if (startMedia !== undefined) {
        if (pendingUploads >= 8 || (lastInput !== undefined && packet.reference !== 0 && packet.reference !== lastInput)) {
          error = `Candidate feed stalled (queued ${pendingUploads}, last ${lastInput}, next ${packet.id}, reference ${packet.reference})`;
        } else {
          lastInput = packet.id;
          sourceTimes.push(job.mediaTime);
          sourceIds.push(job.id);
          pendingUploads++;
          uploads = uploads.then(async () => {
            if (error) return;
            if (transport) {
              await new Promise(resolve => {
                ack = resolve;
                transport.postMessage(packet.pixels);
              });
            } else {
              await start;
              const response = await fetch(url + "/input", {method:"POST", body:packet.pixels, headers,
                signal:controller.signal});
              if (!response.ok) throw Error(await response.text());
            }
          }).catch(failure => { error ||= failure.message; }).finally(() => { pendingUploads--; });
        }
      }
    }
    return submit.call(this, packet, output, type);
  };
  if (session) session.forceKey = true;

  function show(now) {
    const clock = video.currentTime;
    const target = clock - delay / 1000;
    while (queued[0]?.pts < clock - 0.35 || queued[1]?.pts <= target) {
      queued.shift().frame.close();
      drops++;
    }
    if (!overlay.hidden && queued[0]?.pts <= target) {
      const {frame, pts} = queued.shift();
      try {
        if (media === undefined || pts > media) {
          context.drawImage(frame, 0, 0);
          picture.hidden = false;
          media = pts;
          lastDraw = now;
          drawn++;
          outputLags.push((video.currentTime - media) * 1000);
        }
      } finally {
        frame.close();
      }
    }
    if (lastDraw !== undefined && now - lastDraw > 150) picture.hidden = true;
    tick = requestAnimationFrame(show);
  }
  tick = requestAnimationFrame(show);
  return {
    presentation: () => picture.hidden ? undefined : media,
    setInspector(inspect) { inspector = inspect; },
    clearSample() {
      baseline = {drawn, decoded, drops};
      outputLags.length = 0;
    },
    stats: () => ({drawn:drawn - baseline.drawn, decoded:decoded - baseline.decoded, drops:drops - baseline.drops,
      delay, error, arrivalMs:summary(arrivals), displayMs:summary(outputLags)}),
    close() {
      StreamDecoder.prototype.submit = submit;
      error ||= "Candidate closed";
      if (transport) { transport.postMessage("close"); transport.close(); ack?.(); }
      controller.abort();
      cancelAnimationFrame(tick);
      decoder.close();
      for (const {frame} of queued) frame.close();
      picture.remove();
    }
  };
}
