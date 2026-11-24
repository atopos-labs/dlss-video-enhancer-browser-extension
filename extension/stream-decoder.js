class StreamDecoder {
  constructor(deliver, fallback) {
    this.deliver = deliver;
    this.fallback = fallback;
    this.waiting = new Map();
  }

  decode(response, output) {
    if (this.submit(response, output, "key")) this.scheduleDrain();
  }

  submit(response, output, type) {
    this.waiting.set(response.id, response);
    try {
      if (this.output !== output) {
        this.decoder?.close();
        const { width, height } = outputProfiles.get(output);
        this.decoder = new VideoDecoder({
          output: frame => {
            const request = this.waiting.get(frame.timestamp);
            if (!request) { frame.close(); return; }
            this.waiting.delete(frame.timestamp);
            this.deliver({ ...request, avcPacket: false, pixels: undefined, decodedFrame: frame });
          },
          error: error => this.fail(error.message)
        });
        this.decoder.configure({ codec: "avc1.640034", codedWidth: width, codedHeight: height,
          optimizeForLatency: true, hardwareAcceleration: "prefer-hardware" });
        this.output = output;
      }
      this.decoder.decode(new EncodedVideoChunk({ type, timestamp: response.id, data: response.pixels }));
      return true;
    } catch (error) {
      this.fail(error.message);
      return false;
    }
  }

  scheduleDrain() {
    if (this.timer !== undefined || this.draining) return;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      if (!this.waiting.size || this.decoder?.state !== "configured") return;
      this.draining = true;
      const deadline = setTimeout(() => this.fail("Timed out waiting for decoded video"), 600);
      try {
        // Some hardware decoders retain output during startup. Each packet is
        // an independent keyframe, so a drain doesn't invalidate the next one.
        await this.decoder.flush();
      } catch (error) {
        if (this.waiting.size) this.fail(error.message);
      } finally {
        clearTimeout(deadline);
        this.draining = false;
        if (this.waiting.size) this.scheduleDrain();
      }
    }, 38);
  }

  fail(reason) {
    if (!this.closed) this.fallback(reason, this.close());
  }

  close() {
    this.closed = true;
    const ids = [...this.waiting.keys()];
    clearTimeout(this.timer);
    this.timer = undefined;
    this.waiting.clear();
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = undefined;
    this.output = undefined;
    return ids;
  }
}

class InterframeDecoder extends StreamDecoder {
  constructor(deliver, fallback, requestKey, gapDeadline) {
    super(deliver, fallback);
    this.requestKey = requestKey;
    this.gapDeadline = gapDeadline;
    this.packets = new Map();
    this.lastInput = 0;
    this.awaitingKey = true;
  }

  decode(response, output) {
    const { id, reference } = response;
    if (id <= this.lastInput || (reference && reference < this.lastInput)) {
      this.drop(id);
      return;
    }
    if (!reference) {
      for (const older of this.packets.keys()) {
        if (older >= id) continue;
        this.packets.delete(older);
        this.drop(older);
      }
      this.awaitingKey = false;
      this.lastInput = id;
      if (!this.submit(response, output, "key")) return;
    } else {
      this.packets.set(id, response);
    }
    while (!this.awaitingKey) {
      const next = [...this.packets.values()].find(packet => packet.reference === this.lastInput);
      if (!next) break;
      this.packets.delete(next.id);
      this.lastInput = next.id;
      if (!this.submit(next, output, "delta")) return;
    }
    this.watchGap();
    this.watchDecoder();
  }

  drop(id) {
    this.deliver({ id, dropped: true, dependency: true });
  }

  watchGap() {
    if (this.gapTimer !== undefined && this.packets.size && this.gapAfterInput === this.lastInput) return;
    clearTimeout(this.gapTimer);
    this.gapTimer = undefined;
    if (!this.packets.size) return;
    // Once a reference arrives, any remaining hole is a different gap.
    this.gapAfterInput = this.lastInput;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = undefined;
      for (const id of this.packets.keys()) this.drop(id);
      this.packets.clear();
      this.awaitingKey = true;
      this.requestKey();
    }, this.gapDeadline);
  }

  watchDecoder() {
    if (this.stallTimer !== undefined || !this.waiting.size) return;
    const oldest = this.waiting.keys().next().value;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      if (this.waiting.has(oldest)) this.fail("Inter-frame decoder stopped producing frames.");
      else this.watchDecoder();
    }, 220);
  }

  close() {
    clearTimeout(this.gapTimer);
    clearTimeout(this.stallTimer);
    this.gapTimer = this.stallTimer = undefined;
    const ids = [...this.packets.keys(), ...super.close()];
    this.packets.clear();
    return ids;
  }
}
