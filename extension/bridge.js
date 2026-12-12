let connected = false;

window.addEventListener("message", async event => {
  if (connected || event.source !== parent || event.data?.type !== "dlss-connect" ||
      typeof event.data.ticket !== "string" ||
      event.ports.length !== 1) return;
  // Only the extension worker can authorize a loopback endpoint. A website
  // embedding this public resource cannot provide a port or bearer token.
  const transport = await chrome.runtime.sendMessage({type:"claim-frame-bridge", ticket:event.data.ticket}).catch(() => null);
  if (!transport || connected || event.origin !== transport.parentOrigin) return;
  const {token, port, avc, inFlightLimit} = transport;
  connected = true;
  const channel = event.ports[0];
  const url = "http://127.0.0.1:" + port + "/frame";
  let inFlight = 0;
  let initializedConfiguration;
  let streaming = avc && event.data.avc === true;
  channel.onmessage = async ({ data: { id, pixels, width = 1920, height = 1080, still, layout, matrix, range, output, disableAvc, history, stream, detail, dlss45 } }) => {
    if (disableAvc) { streaming = false; return; }
    if (!Number.isSafeInteger(id)) return;
    if (inFlight >= (streaming ? inFlightLimit : 2)) { channel.postMessage({ id, dropped: true }); return; }
    const size = pixels instanceof Blob ? pixels.size : pixels instanceof ArrayBuffer ? pixels.byteLength : 0;
    if (!supportedInput(width, height) || size !== width * height * 3 / 2) {
      channel.postMessage({ id, error: "Invalid input frame." });
      return;
    }
    const profile = outputProfiles.get(output);
    if (!profile) {
      channel.postMessage({ id, error: "Unknown DLSS output resolution." });
      return;
    }
    inFlight++;
    const useAvc = streaming && !still;
    const configuration = width + "x" + height + ":" + output + (dlss45 ? ":4.5" : "");
    try {
      const query = new URLSearchParams({ id, width, height, layout, matrix, range, output, packing: useAvc ? (stream ? "avc-p" : "avc") : "lz4" });
      if (detail) query.set("detail", String(detail));
      if (dlss45) query.set("model", "4.5");
      if (useAvc && stream) {
        query.set("epoch", stream.epoch);
        if (stream.highFidelity) query.set("fidelity", "high");
        if (stream.key) query.set("key", "1");
      }
      if (history) {
        query.set("temporal", "1");
        query.set("generation", history.generation);
        query.set("time", history.time);
      }
      const bridgeStart = performance.timeOrigin + performance.now();
      const response = await fetch(url + "?" + query, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
        body: pixels,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(configuration === initializedConfiguration ? 4000 : 30000)
      });
      if (response.status === 429) {
        channel.postMessage({ id, dropped: true, dropReason: response.headers.get("X-DLSS-Drop") });
        return;
      }
      if (!response.ok) {
        throw new Error(response.status === 503 ? (await response.text()).slice(0, 200) :
          "Local frame transport returned HTTP " + response.status);
      }
      const wire = await response.arrayBuffer();
      const expected = profile.width * profile.height * 3 / 2;
      const type = response.headers.get("Content-Type");
      const avcPacket = type === "video/h264";
      const compressed = type === "application/vnd.dlss.nv12-lz4";
      let reference;
      if (stream && avcPacket) {
        const header = response.headers.get("X-DLSS-Reference");
        reference = Number(header);
        if (header === null || !Number.isSafeInteger(reference) || reference < 0 || reference >= id) {
          throw new Error("Invalid H.264 frame reference.");
        }
      }
      if (!wire.byteLength || (avcPacket || compressed ? wire.byteLength >= expected : wire.byteLength !== expected)) {
        throw new Error("Unexpected DLSS frame size. Rebuild the native helper for this extension version.");
      }
      if (useAvc && !avcPacket) streaming = false;
      initializedConfiguration = configuration;
      const timing = response.headers.get("Server-Timing") ?? "";
      const nativeMs = Number(/dlss;dur=([\d.]+)/.exec(timing)?.[1]);
      const queueMs = Number(/gpuqueue;dur=([\d.]+)/.exec(timing)?.[1] ?? 0);
      channel.postMessage({ id, pixels: wire, avcPacket, compressed, nativeMs, queueMs, wireBytes: wire.byteLength,
        bridgeStart, bridgeEnd: performance.timeOrigin + performance.now(),
        asyncNvenc: avcPacket ? timing.includes("nvenc-async") : undefined,
        qp: Number(response.headers.get("X-DLSS-QP")) || undefined,
        presetHint: response.headers.get("X-DLSS-Preset"),
        history: response.headers.get("X-DLSS-History"), reference, detail: detailLevel(Number(response.headers.get("X-DLSS-Detail"))) }, [wire]);
    } catch (error) {
      if (error instanceof TypeError && useAvc && configuration === initializedConfiguration) {
        // A broken HTTP connection can lose an already encoded reference.
        // Report the gap instead of resending that frame into the helper.
        channel.postMessage({ id, dropped: true, transportFailure: true });
      } else {
        channel.postMessage({ id, error: error.name === "TimeoutError" ?
          "Local frame transport timed out. Showing the original." : error.message });
      }
    } finally {
      inFlight--;
    }
  };
  channel.postMessage({ ready: true, blobUpload: true });
});
