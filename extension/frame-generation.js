const flowWidth = 512, flowHeight = 288;
const tileWidth = 64, tileHeight = 36;
const panRadius = 30;
const finePanRadius = 16;
const finePanSize = 2 * finePanRadius + 1;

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
  let texel = vec2f(1.0 / ${flowWidth}.0, 1.0 / ${flowHeight}.0);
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
  let delta = vec2i(in.position.xy) - vec2i(${panRadius});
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
  var winner = vec2i(${panRadius});
  var best = textureLoad(costs, winner, 0).r;
  for (var y = 0; y < ${2 * panRadius + 1}; y++) {
    for (var x = 0; x < ${2 * panRadius + 1}; x++) {
      let cost = textureLoad(costs, vec2i(x,y), 0).r;
      if (cost < best) { best = cost; winner = vec2i(x,y); }
    }
  }
  return vec4f(vec2f(winner - ${panRadius}), 0, 1);
}`;

// Check small whole-picture translations at source pixel spacing. The coarse
// guide can lose thin strokes and confuse adjacent periods of a fine texture.
const finePanSampling = `
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var previous: texture_external;
@group(0) @binding(2) var next: texture_external;
fn panError(shift: vec2f) -> f32 {
  var error = 0.0;
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      let jitter = fract(f32(x + 8 * y) * vec2f(0.75487766, 0.56984029));
      let uv = vec2f(0.1) + (vec2f(f32(x), f32(y)) + 0.2 + 0.6 * jitter) * 0.1;
      let a = textureSampleBaseClampToEdge(previous, linearSampler, uv).rgb;
      let b = textureSampleBaseClampToEdge(next, linearSampler, uv + shift).rgb;
      let diff = abs(a - b);
      error += min(0.12, max(diff.r, max(diff.g, diff.b)));
    }
  }
  return error / 64.0;
}`;

const interpolationFinePanCosts = finePanSampling + `
@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let shift = (floor(in.position.xy) - vec2f(${finePanRadius}.0)) / vec2f(textureDimensions(previous));
  return vec4f(panError(shift), 0, 0, 1);
}`;

const interpolationFinePan = finePanSampling + `
@group(0) @binding(3) var costs: texture_2d<f32>;

@fragment fn fragment() -> @location(0) vec4f {
  let center = vec2i(${finePanRadius});
  let stationary = textureLoad(costs, center, 0).r;
  var winner = center;
  var best = stationary;
  for (var y = 0; y < ${finePanSize}; y++) {
    for (var x = 0; x < ${finePanSize}; x++) {
      let p = vec2i(x, y);
      let cost = textureLoad(costs, p, 0).r;
      if (cost < best) { best = cost; winner = p; }
    }
  }
  // Require an almost exact match that beats the stationary picture. Reject
  // competing distant matches on strongly repeating patterns.
  if (best > 0.02 || stationary - best < 0.003) { return vec4f(0); }
  let integerShift = vec2f(winner - center);
  var shift = integerShift;
  if (best > 0.001) {
    let texel = 1.0 / vec2f(textureDimensions(previous));
    // Refine both axes together because diagonal edges couple their errors.
    for (var y = -3; y <= 3; y++) {
      for (var x = -3; x <= 3; x++) {
        let candidate = integerShift + 0.25 * vec2f(f32(x), f32(y));
        let cost = panError(candidate * texel);
        if (cost < best) { best = cost; shift = candidate; }
      }
    }
  }
  if (best > 0.008 || stationary - best < 0.003 || best > stationary * 0.5) { return vec4f(0); }
  for (var y = 0; y < ${finePanSize}; y++) {
    for (var x = 0; x < ${finePanSize}; x++) {
      let p = vec2i(x, y);
      let distance = abs(p - winner);
      if (max(distance.x, distance.y) > 2 && textureLoad(costs, p, 0).r < best + 0.001) {
        return vec4f(0);
      }
    }
  }
  return vec4f(shift, 1, 0);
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
@group(0) @binding(1) var previous: texture_2d<f32>;
@group(0) @binding(2) var next: texture_2d<f32>;

fn sampleLuma(image: texture_2d<f32>, p: vec2i, limit: vec2i) -> f32 {
  return textureLoad(image, clamp(p, vec2i(0), limit), 0).r;
}

fn tileCost(previous: texture_2d<f32>, next: texture_2d<f32>, center: vec2i, delta: vec2i, limit: vec2i) -> f32 {
  var error = 0.0;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let p = clamp(center + vec2i(x, y) * 2, vec2i(0), limit);
      error += abs(sampleLuma(previous, p, limit) - sampleLuma(next, clamp(p + delta, vec2i(0), limit), limit));
    }
  }
  return error / 25.0;
}

@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let flow = vec2f(${flowWidth}.0, ${flowHeight}.0);
  let size = vec2i(textureDimensions(motion));
  let limit = vec2i(flow) - 1;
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
          score += length((candidate.xy - other.xy) * flow) + length((candidate.zw - other.zw) * flow);
        }
      }
      if (score < bestScore) { bestScore = score; best = candidate; }
    }
  }
  var spread = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      if (i == 0 && j == 0) { continue; }
      let other = textureLoad(motion, clamp(p + vec2i(i, j), vec2i(0), size - 1), 0);
      spread = max(spread, length((best.xy - other.xy) * flow) + length((best.zw - other.zw) * flow));
    }
  }
  let deviation = length((center.xy - best.xy) * flow) + length((center.zw - best.zw) * flow);
  // Also require the medoid to match both endpoints better than the centre.
  // A small moving subject keeps its own vector because the centre has the lower cost.
  let c = clamp(vec2i((vec2f(p) + vec2f(0.5)) * flow / vec2f(size)), vec2i(0), limit);
  let centerCost = tileCost(previous, next, c, vec2i(round(center.xy * flow)), limit) +
    tileCost(next, previous, c, vec2i(round(center.zw * flow)), limit);
  let medoidCost = tileCost(previous, next, c, vec2i(round(best.xy * flow)), limit) +
    tileCost(next, previous, c, vec2i(round(best.zw * flow)), limit);
  let better = select(0.0, 1.0, medoidCost + 0.002 < centerCost);
  let replace = smoothstep(2.0, 4.0, deviation) * (1.0 - smoothstep(2.0, 4.0, spread)) * better;
  return mix(center, best, replace);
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
  var bothUncovered = 0u;
  var positive = 0.0;
  var negative = 0.0;
  // Include adjoining tiles so that a stroke and its nearby background use the same endpoint.
  for (var y = -8; y <= 8; y += 2) {
    for (var x = -8; x <= 8; x += 2) {
      let p = clamp(center + vec2i(x, y), vec2i(0), size - 1);
      let a = sampleLuma(previous, p, size);
      let b = sampleLuma(next, p, size);
      let change = a - b;
      if (change > 0.04) { positive += change; }
      if (change < -0.04) { negative -= change; }
      if (abs(change) > 0.105) {
        let flow = textureLoad(motion, p * tiles / size, 0) * vec4f(vec2f(size), vec2f(size));
        let errorA = abs(a - sampleLuma(next, p + vec2i(round(flow.xy)), size));
        let errorB = abs(b - sampleLuma(previous, p + vec2i(round(flow.zw)), size));
        uncovered += select(0u, 1u, max(errorA, errorB) > 0.115);
        bothUncovered += select(0u, 1u, min(errorA, errorB) > 0.115);
      }
    }
  }
  // A translating stroke loses luma on one side and gains it on the other.
  // Count only failures in both directions as coverage there; a one-sided
  // appearance or disappearance keeps the original vote.
  let balanced = min(positive, negative) > 0.04 &&
    min(positive, negative) > 0.45 * max(positive, negative);
  let votes = select(uncovered, bothUncovered, balanced);
  return vec4f(smoothstep(3.0, 8.0, f32(votes)), 0, 0, 1);
}`;

const interpolationDraw = `
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var previous: texture_external;
@group(0) @binding(2) var next: texture_external;
@group(0) @binding(3) var motion: texture_2d<f32>;
@group(0) @binding(4) var cut: texture_2d<f32>;
@group(0) @binding(5) var<uniform> time: vec4f;
@group(0) @binding(6) var disocclusion: texture_2d<f32>;
@group(0) @binding(7) var finePan: texture_2d<f32>;

fn endpoint(uv: vec2f, alpha: f32) -> vec4f {
  if (alpha < 0.5) { return textureSampleBaseClampToEdge(previous, linearSampler, uv); }
  return textureSampleBaseClampToEdge(next, linearSampler, uv);
}

fn reprojectThroughPixelGrid(picture: texture_external, uv: vec2f, shift: vec2f, texel: vec2f) -> vec3f {
  let pixel = uv / texel - 0.5;
  let fraction = fract(pixel);
  let source = (floor(pixel) + 0.5) * texel - shift;
  let a = textureSampleBaseClampToEdge(picture, linearSampler, source).rgb;
  let b = textureSampleBaseClampToEdge(picture, linearSampler, source + vec2f(texel.x, 0)).rgb;
  let c = textureSampleBaseClampToEdge(picture, linearSampler, source + vec2f(0, texel.y)).rgb;
  let d = textureSampleBaseClampToEdge(picture, linearSampler, source + texel).rgb;
  return mix(mix(a, b, fraction.x), mix(c, d, fraction.x), fraction.y);
}

@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
  let alpha = time.x;
  let uv = in.uv;
  // Retain the approaching endpoint on hard edits and flashes.
  if (textureLoad(cut, vec2i(0), 0).r > 0.5) {
    return endpoint(uv, alpha);
  }
  if (time.y > 0.5) {
    let pan = textureLoad(finePan, vec2i(0), 0);
    if (pan.z > 0.5) {
      let texel = 1.0 / vec2f(textureDimensions(previous));
      let shift = pan.xy * texel;
      let previousUV = uv - shift * alpha;
      let nextUV = uv + shift * (1.0 - alpha);
      let a = textureSampleBaseClampToEdge(previous, linearSampler, previousUV);
      let b = textureSampleBaseClampToEdge(next, linearSampler, nextUV);
      if (length(a.rgb - b.rgb) < 0.06) { return mix(a, b, alpha); }
      if (any(abs(pan.xy - round(pan.xy)) > vec2f(0.05))) {
        // A fractional shift samples the two endpoints at different phases. Check
        // whether resampling through the other pixel grid explains the difference.
        let resamplingTolerance = 0.32;
        let expectedNext = reprojectThroughPixelGrid(previous, nextUV, shift, texel);
        if (length(expectedNext - b.rgb) < resamplingTolerance) { return mix(a, b, alpha); }
        let expectedPrevious = reprojectThroughPixelGrid(next, previousUV, -shift, texel);
        if (length(expectedPrevious - a.rgb) < resamplingTolerance) { return mix(a, b, alpha); }
      }
      // Independently moving or uncovered pixels still use the local motion field.
    }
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
        interpolationPanCosts, interpolationPan, interpolationFilter, interpolationFinePanCosts, interpolationFinePan];
      const targetFormats = ["r8unorm", "rgba16float", "rgba8unorm", "r8unorm", format,
        "r16float", "rgba16float", "rgba16float", "r16float", "rgba16float"];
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
    this.luma = [texture([flowWidth, flowHeight], "r8unorm"), texture([flowWidth, flowHeight], "r8unorm")];
    this.panCosts = texture([2 * panRadius + 1, 2 * panRadius + 1], "r16float");
    this.camera = texture([1,1], "rgba16float");
    this.finePanCosts = texture([finePanSize, finePanSize], "r16float");
    this.finePan = texture([1,1], "rgba16float");
    this.motion = texture([tileWidth, tileHeight], "rgba16float");
    this.filteredMotion = texture([tileWidth, tileHeight], "rgba16float");
    this.cut = texture([1,1], "rgba8unorm");
    this.disocclusion = texture([tileWidth, tileHeight], "r8unorm");
    this.uniforms = device.createBuffer({size:16, usage:GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.weights = new Float32Array(4);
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
    const refinePan = next.displayWidth >= 1920;
    if (nextId !== this.nextId) {
      const luma = this.luma.map(texture => texture.createView());
      if (!this.previousLumaReady) this.renderPass(encoder, this.pipelines[0], this.luma[0], [this.sampler, previousTexture]);
      this.renderPass(encoder, this.pipelines[0], this.luma[1], [this.sampler, nextTexture]);
      this.renderPass(encoder, this.pipelines[5], this.panCosts, luma);
      this.renderPass(encoder, this.pipelines[6], this.camera, [this.panCosts.createView()]);
      this.renderPass(encoder, this.pipelines[1], this.motion, [...luma, this.camera.createView()]);
      // Cut detection uses the raw field so the median cannot hide a scene change.
      this.renderPass(encoder, this.pipelines[2], this.cut, [...luma, this.motion.createView()]);
      this.renderPass(encoder, this.pipelines[7], this.filteredMotion,
        [this.motion.createView(), luma[0], luma[1]]);
      this.renderPass(encoder, this.pipelines[3], this.disocclusion, [...luma, this.filteredMotion.createView()]);
      if (refinePan) {
        this.renderPass(encoder, this.pipelines[8], this.finePanCosts, [this.sampler, previousTexture, nextTexture]);
        this.renderPass(encoder, this.pipelines[9], this.finePan,
          [this.sampler, previousTexture, nextTexture, this.finePanCosts.createView()]);
      }
      this.nextId = nextId;
    }
    this.weights[0] = alpha;
    this.weights[1] = Number(refinePan);
    device.queue.writeBuffer(this.uniforms, 0, this.weights);
    this.renderPass(encoder, this.pipelines[4], this.context.getCurrentTexture(), [this.sampler, previousTexture,
      nextTexture, this.filteredMotion.createView(), this.cut.createView(), {buffer:this.uniforms},
      this.disocclusion.createView(), this.finePan.createView()]);
    device.queue.submit([encoder.finish()]);
    return true;
  }

  reset() {
    this.previous?.close();
    this.previous = undefined;
    this.nextId = undefined;
  }

  destroy() {
    this.reset();
    this.context.unconfigure();
    this.device.destroy();
  }
}
