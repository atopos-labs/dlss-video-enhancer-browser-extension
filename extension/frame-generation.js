const interpolationVertex = `
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}
@vertex fn vertex(@builtin(vertex_index) index: u32) -> VertexOutput {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return VertexOutput(vec4f(uv * vec2f(2, -2) + vec2f(-1, 1), 0, 1), uv);
}`;

const interpolationLuma = `
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var picture: texture_external;
@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  // Area-filter the source into the 512x288 flow image. Four taps near one
  // point aliased fine 4K detail, which made the motion search unreliable.
  let texel = vec2f(1.0 / 512.0, 1.0 / 288.0);
  var color = vec3f(0.0);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      let offset = (vec2f(f32(x) + 0.5, f32(y) + 0.5) * 0.25 - vec2f(0.5)) * texel;
      color += textureSampleBaseClampToEdge(picture, linearSampler, in.uv + offset).rgb;
    }
  }
  color *= 0.0625;
  return vec4f(dot(color, vec3f(0.2126, 0.7152, 0.0722)), 0, 0, 1);
}`;

// Score whole-picture translations once per pair. Local tile searches alone
// can settle on unrelated vectors during pans over repeating detail.
const interpolationPanCosts = `
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var next: texture_2d<f32>;
@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let delta = vec2i(in.position.xy) - vec2i(30);
  let size = vec2i(textureDimensions(previous));
  var cost = 0.0;
  for (var y = 0; y < 6; y++) {
    for (var x = 0; x < 8; x++) {
      let p = vec2i(16) + (size - 32) * vec2i(2*x+1, 2*y+1) / vec2i(16,12);
      cost += min(0.15, abs(textureLoad(previous, p, 0).r - textureLoad(next, p + delta, 0).r));
    }
  }
  return vec4f(cost / 48.0 + 0.0002 * length(vec2f(delta)), 0, 0, 1);
}`;

const interpolationPan = `
@group(0) @binding(0) var costs: texture_2d<f32>;
@fragment fn fragment() -> @location(0) vec4f {
  var winner = vec2i(30);
  var best = textureLoad(costs, winner, 0).r;
  for (var y = 0; y < 61; y++) {
    for (var x = 0; x < 61; x++) {
      let cost = textureLoad(costs, vec2i(x,y), 0).r;
      if (cost < best) { best = cost; winner = vec2i(x,y); }
    }
  }
  return vec4f(vec2f(winner - 30), 0, 1);
}`;

const interpolationMotion = `
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var next: texture_2d<f32>;
@group(0) @binding(2) var camera: texture_2d<f32>;

fn luma(image: texture_2d<f32>, p: vec2i) -> f32 {
  return textureLoad(image, clamp(p, vec2i(0), vec2i(textureDimensions(image)) - 1), 0).r;
}

fn matchCost(origin: texture_2d<f32>, destination: texture_2d<f32>, p: vec2i, delta: vec2i) -> f32 {
  var error = 0.0;
  // A 5x5 block at one-texel spacing resolves detail near the flow image's
  // Nyquist limit; the old 3x3 grid at three-texel spacing aliased fine pans.
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let point = p + vec2i(x, y);
      error += abs(luma(origin, point) - luma(destination, point + delta));
    }
  }
  // Prefer small vectors in flat or ambiguous areas.
  return error / 25.0 + 0.0015 * length(vec2f(delta));
}

fn refine(origin: texture_2d<f32>, destination: texture_2d<f32>, p: vec2i, base: vec2i, baseCost: f32) -> vec2f {
  let left = matchCost(origin, destination, p, base - vec2i(1, 0));
  let right = matchCost(origin, destination, p, base + vec2i(1, 0));
  let up = matchCost(origin, destination, p, base - vec2i(0, 1));
  let down = matchCost(origin, destination, p, base + vec2i(0, 1));
  let curvatureX = left + right - 2.0 * baseCost;
  let curvatureY = up + down - 2.0 * baseCost;
  var offset = vec2f(0.0);
  if (curvatureX > 0.0001) {
    offset.x = clamp((left - right) / (2.0 * curvatureX), -0.5, 0.5);
  }
  if (curvatureY > 0.0001) {
    offset.y = clamp((up - down) / (2.0 * curvatureY), -0.5, 0.5);
  }
  return vec2f(base) + offset;
}

fn search(origin: texture_2d<f32>, destination: texture_2d<f32>, p: vec2i, pan: vec2i) -> vec2f {
  var winner = vec2i(0);
  var score = matchCost(origin, destination, p, winner);
  if (score == 0.0) { return vec2f(0); }
  let panCost = matchCost(origin, destination, p, pan);
  if (panCost < score) { winner = pan; score = panCost; }
  for (var radius = 8; radius >= 1; radius /= 2) {
    let center = winner;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        if (x == 0 && y == 0) { continue; }
        let candidate = center + vec2i(x, y) * radius;
        let cost = matchCost(origin, destination, p, candidate);
        if (cost < score) { winner = candidate; score = cost; }
      }
    }
  }
  return refine(origin, destination, p, winner, score) / vec2f(textureDimensions(origin));
}

@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let p = vec2i(in.uv * vec2f(textureDimensions(previous)));
  let pan = vec2i(textureLoad(camera, vec2i(0), 0).xy);
  return vec4f(search(previous, next, p, pan), search(next, previous, p, -pan));
}`;

const interpolationFilter = `
@group(0) @binding(0) var motion: texture_2d<f32>;
@group(0) @binding(1) var history: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: vec4f;
@group(0) @binding(3) var cutMask: texture_2d<f32>;
@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(motion));
  let p = clamp(vec2i(in.uv * vec2f(size)), vec2i(0), size - 1);
  let center = textureLoad(motion, p, 0);
  var best = center;
  var bestScore = 1e9;
  // Replace a tile vector only when it disagrees with its local majority.
  // Component-wise medians blur real motion boundaries; a medoid keeps vectors intact.
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let candidate = textureLoad(motion, clamp(p + vec2i(x, y), vec2i(0), size - 1), 0);
      var score = 0.0;
      for (var j = -1; j <= 1; j++) {
        for (var i = -1; i <= 1; i++) {
          let other = textureLoad(motion, clamp(p + vec2i(i, j), vec2i(0), size - 1), 0);
          score += length(candidate.xy - other.xy) + length(candidate.zw - other.zw);
        }
      }
      if (score < bestScore) { bestScore = score; best = candidate; }
    }
  }
  let deviation = length(center.xy - best.xy) + length(center.zw - best.zw);
  let filtered = mix(center, best, smoothstep(1.5, 3.0, deviation));
  // Blend with the previous pair so a one-pair estimate wobble cannot flicker.
  // Reset the history on a cut, where the two pairs describe unrelated scenes.
  let weight = params.x * (1.0 - textureLoad(cutMask, vec2i(0), 0).r);
  return mix(filtered, textureLoad(history, p, 0), weight);
}`;

const interpolationCut = `
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var next: texture_2d<f32>;
@group(0) @binding(2) var motion: texture_2d<f32>;
@fragment fn fragment() -> @location(0) vec4f {
  let size = vec2i(textureDimensions(previous));
  let flowSize = vec2i(textureDimensions(motion));
  var mean = 0.0;
  var changed = 0.0;
  for (var y = 0; y < 9; y++) {
    for (var x = 0; x < 16; x++) {
      let uv = (vec2f(f32(x), f32(y)) + 0.5) / vec2f(16, 9);
      let displacement = textureLoad(motion, vec2i(uv * vec2f(flowSize)), 0).xy;
      let offset = clamp(vec2i((uv + displacement) * vec2f(size)), vec2i(0), size - 1);
      let diff = abs(textureLoad(previous, vec2i(uv * vec2f(size)), 0).r - textureLoad(next, offset, 0).r);
      mean += diff;
      changed += select(0.0, 1.0, diff > 0.16);
    }
  }
  return vec4f(select(0.0, 1.0, mean / 144.0 > 0.16 && changed > 64.0), 0, 0, 1);
}`;

const interpolationDisocclusion = `
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var next: texture_2d<f32>;
@group(0) @binding(2) var motion: texture_2d<f32>;

fn sampleLuma(image: texture_2d<f32>, p: vec2i, size: vec2i) -> f32 {
  return textureLoad(image, clamp(p, vec2i(0), size - 1), 0).r;
}

@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(previous));
  let tiles = vec2i(textureDimensions(motion));
  let center = vec2i(in.uv * vec2f(size));
  var uncovered = 0u;
  // Include adjoining tiles so that a stroke and its nearby background use the same endpoint.
  for (var y = -8; y <= 8; y += 2) {
    for (var x = -8; x <= 8; x += 2) {
      let p = clamp(center + vec2i(x, y), vec2i(0), size - 1);
      let a = sampleLuma(previous, p, size);
      let b = sampleLuma(next, p, size);
      if (abs(a - b) > 0.105) {
        let flow = textureLoad(motion, p * tiles / size, 0) * vec4f(vec2f(size), vec2f(size));
        let errorA = abs(a - sampleLuma(next, p + vec2i(round(flow.xy)), size));
        let errorB = abs(b - sampleLuma(previous, p + vec2i(round(flow.zw)), size));
        uncovered += select(0u, 1u, max(errorA, errorB) > 0.115);
      }
    }
  }
  return vec4f(smoothstep(3.0, 8.0, f32(uncovered)), 0, 0, 1);
}`;

const interpolationDraw = `
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var previous: texture_external;
@group(0) @binding(2) var next: texture_external;
@group(0) @binding(3) var motion: texture_2d<f32>;
@group(0) @binding(4) var cut: texture_2d<f32>;
@group(0) @binding(5) var<uniform> time: vec4f;
@group(0) @binding(6) var disocclusion: texture_2d<f32>;

fn endpoint(uv: vec2f, alpha: f32) -> vec4f {
  if (alpha < 0.5) { return textureSampleBaseClampToEdge(previous, linearSampler, uv); }
  return textureSampleBaseClampToEdge(next, linearSampler, uv);
}

@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let alpha = time.x;
  let uv = in.uv;
  // Retain the approaching endpoint on hard edits and flashes.
  if (textureLoad(cut, vec2i(0), 0).r > 0.5) {
    return endpoint(uv, alpha);
  }
  let hold = textureSampleLevel(disocclusion, linearSampler, uv, 0).r;
  if (hold > 0.98) { return endpoint(uv, alpha); }
  let flow = textureSampleLevel(motion, linearSampler, uv, 0);
  let forward = textureSampleLevel(motion, linearSampler, uv - flow.xy * alpha, 0).xy;
  let backward = textureSampleLevel(motion, linearSampler, uv - flow.zw * (1.0 - alpha), 0).zw;
  let a = textureSampleBaseClampToEdge(previous, linearSampler, uv - forward * alpha);
  let b = textureSampleBaseClampToEdge(next, linearSampler, uv - backward * (1.0 - alpha));
  // Avoid averaging strongly different colors at occlusion boundaries.
  let mismatch = length(a.rgb - b.rgb);
  let weight = mix(alpha, smoothstep(0.35, 0.65, alpha), smoothstep(0.13, 0.38, mismatch));
  if (hold < 0.02) { return mix(a, b, weight); }
  return mix(mix(a, b, weight), endpoint(uv, alpha), hold);
}`;

class FrameInterpolator {
  static async create(canvas, unavailable) {
    // Chrome on Windows uses the adapter already selected for the browser.
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter || adapter.info.isFallbackAdapter) throw Error("Hardware WebGPU is unavailable");
    const device = await adapter.requestDevice();
    try {
      const format = navigator.gpu.getPreferredCanvasFormat();
      const shaders = [interpolationLuma, interpolationMotion, interpolationCut, interpolationDisocclusion, interpolationDraw,
        interpolationPanCosts, interpolationPan, interpolationFilter];
      const targetFormats = ["r8unorm", "rgba16float", "rgba8unorm", "r8unorm", format, "r16float", "rgba16float", "rgba16float"];
      const pipelines = await Promise.all(shaders.map(async (source, index) => {
        const module = device.createShaderModule({ code: interpolationVertex + "\n" + source });
        const compilation = await module.getCompilationInfo();
        const error = compilation.messages.find(message => message.type === "error");
        if (error) throw Error(error.message);
        return device.createRenderPipelineAsync({ layout: "auto", vertex: { module, entryPoint: "vertex" },
          fragment: { module, entryPoint: "fragment", targets: [{format:targetFormats[index]}] } });
      }));
      const context = canvas.getContext("webgpu");
      if (!context) throw Error("WebGPU canvas is unavailable");
      context.configure({ device, format, alphaMode: "opaque" });
      const renderer = new FrameInterpolator(canvas, context, device, pipelines);
      device.lost.then(info => { if (info.reason !== "destroyed") unavailable(info.message); });
      device.addEventListener("uncapturederror", event => unavailable(event.error.message));
      return renderer;
    } catch (error) {
      device.destroy();
      throw error;
    }
  }

  constructor(canvas, context, device, pipelines) {
    this.canvas = canvas;
    this.context = context;
    this.device = device;
    this.pipelines = pipelines;
    this.sampler = device.createSampler({ minFilter:"linear", magFilter:"linear" });
    const texture = (size, format, usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING) =>
      device.createTexture({ size, format, usage });
    this.luma = [texture([512,288], "r8unorm"), texture([512,288], "r8unorm")];
    this.panCosts = texture([61,61], "r16float");
    this.camera = texture([1,1], "rgba16float");
    this.motion = texture([64,36], "rgba16float");
    this.filteredMotion = texture([64,36], "rgba16float",
      GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC);
    this.motionHistory = texture([64,36], "rgba16float",
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    this.cut = texture([1,1], "rgba8unorm");
    this.disocclusion = texture([64,36], "r8unorm");
    this.uniforms = device.createBuffer({size:16, usage:GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.weights = new Float32Array(4);
    this.filterUniforms = device.createBuffer({size:16, usage:GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.filterWeights = new Float32Array(4);
    this.clearMotion = new Uint16Array(64 * 36 * 4);
    this.historyValid = false;
  }

  remember(frame, id) {
    this.previousLumaReady = this.nextId === id;
    if (this.previousLumaReady) this.luma.reverse();
    this.previous?.close();
    this.previous = frame.clone();
    this.previousId = id;
    this.nextId = undefined;
  }

  renderPass(encoder, pipeline, texture, resources) {
    const bindGroup = this.device.createBindGroup({ layout:pipeline.getBindGroupLayout(0),
      entries:resources.map((resource, binding) => ({binding, resource})) });
    const pass = encoder.beginRenderPass({ colorAttachments:[{ view:texture.createView(), loadOp:"clear", storeOp:"store",
      clearValue:{r:0,g:0,b:0,a:1} }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }

  draw(next, previousId, nextId, alpha) {
    if (previousId !== this.previousId || !this.previous) return false;
    const device = this.device;
    const previousTexture = device.importExternalTexture({source:this.previous});
    const nextTexture = device.importExternalTexture({source:next});
    const encoder = device.createCommandEncoder();
    if (nextId !== this.nextId) {
      const luma = this.luma.map(texture => texture.createView());
      if (!this.previousLumaReady) this.renderPass(encoder, this.pipelines[0], this.luma[0], [this.sampler, previousTexture]);
      this.renderPass(encoder, this.pipelines[0], this.luma[1], [this.sampler, nextTexture]);
      this.renderPass(encoder, this.pipelines[5], this.panCosts, luma);
      this.renderPass(encoder, this.pipelines[6], this.camera, [this.panCosts.createView()]);
      this.renderPass(encoder, this.pipelines[1], this.motion, [...luma, this.camera.createView()]);
      // Cut detection uses the raw field so the median cannot hide a scene change.
      this.renderPass(encoder, this.pipelines[2], this.cut, [...luma, this.motion.createView()]);
      this.filterWeights[0] = this.historyValid ? 0.35 : 0;
      device.queue.writeBuffer(this.filterUniforms, 0, this.filterWeights);
      this.renderPass(encoder, this.pipelines[7], this.filteredMotion,
        [this.motion.createView(), this.motionHistory.createView(), {buffer:this.filterUniforms}, this.cut.createView()]);
      encoder.copyTextureToTexture({texture:this.filteredMotion}, {texture:this.motionHistory}, [64,36]);
      this.historyValid = true;
      this.renderPass(encoder, this.pipelines[3], this.disocclusion, [...luma, this.filteredMotion.createView()]);
      this.nextId = nextId;
    }
    this.weights[0] = alpha;
    device.queue.writeBuffer(this.uniforms, 0, this.weights);
    this.renderPass(encoder, this.pipelines[4], this.context.getCurrentTexture(), [this.sampler, previousTexture,
      nextTexture, this.filteredMotion.createView(), this.cut.createView(), {buffer:this.uniforms}, this.disocclusion.createView()]);
    device.queue.submit([encoder.finish()]);
    return true;
  }

  reset() {
    this.previous?.close();
    this.previous = undefined;
    this.nextId = undefined;
    this.historyValid = false;
    this.device.queue.writeTexture({texture: this.motionHistory}, this.clearMotion,
      {bytesPerRow: 64 * 8, rowsPerImage: 36}, [64, 36]);
  }

  destroy() {
    this.reset();
    this.context.unconfigure();
    this.device.destroy();
  }
}
