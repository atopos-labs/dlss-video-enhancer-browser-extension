// WebGPU port of the AMD FidelityFX Super Resolution 1 EASU and RCAS shaders.
// https://github.com/GPUOpen-Effects/FidelityFX-FSR/blob/master/ffx-fsr/ffx_fsr1.h
//
// Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

const fsrVertex = `
@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

const fsrEasu = `
@group(0) @binding(0) var videoSampler: sampler;
@group(0) @binding(1) var videoTexture: texture_external;
@group(0) @binding(2) var<uniform> dimensions: vec4f;

// External texture sampling applies the visible rectangle and browser color conversion.
fn pixel(location: vec2f) -> vec3f {
  let uv = (clamp(location, vec2f(0.0), dimensions.xy - 1.0) + 0.5) / dimensions.xy;
  return textureSampleBaseClampToEdge(videoTexture, videoSampler, uv).rgb;
}

fn luma(rgb: vec3f) -> f32 {
  return dot(rgb, vec3f(0.5, 1.0, 0.5));
}

fn edge(a: f32, b: f32, c: f32, d: f32, e: f32, weight: f32) -> vec3f {
  let gradient = vec2f(d - b, e - a);
  let magnitude = max(abs(vec2f(d, e) - c), abs(c - vec2f(b, a)));
  let coherence = clamp(abs(gradient) / max(magnitude, vec2f(1e-10)), vec2f(0.0), vec2f(1.0));
  return vec3f(gradient, dot(coherence, coherence)) * weight;
}

fn tap(offset: vec2f, direction: vec2f, axisScale: vec2f, lobe: f32, clip: f32, color: vec3f) -> vec4f {
  let perpendicular = vec2f(-direction.y, direction.x);
  let rotated = vec2f(dot(offset, direction), dot(offset, perpendicular)) * axisScale;
  let distanceSquared = min(dot(rotated, rotated), clip);
  let base = 0.4 * distanceSquared - 1.0;
  let window = lobe * distanceSquared - 1.0;
  let weight = (25.0 / 16.0 * base * base - 9.0 / 16.0) * window * window;
  return vec4f(color, 1.0) * weight;
}

@fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let source = position.xy * dimensions.xy / dimensions.zw - 0.5;
  let origin = floor(source);
  let fraction = source - origin;
  let inverse = 1.0 - fraction;

  // Twelve source taps, with f, g, j and k nearest to the result.
  //   b c
  // e f g h
  // i j k l
  //   n o
  let b = pixel(origin + vec2f(0.0, -1.0));
  let c = pixel(origin + vec2f(1.0, -1.0));
  let e = pixel(origin + vec2f(-1.0, 0.0));
  let f = pixel(origin);
  let g = pixel(origin + vec2f(1.0, 0.0));
  let h = pixel(origin + vec2f(2.0, 0.0));
  let i = pixel(origin + vec2f(-1.0, 1.0));
  let j = pixel(origin + vec2f(0.0, 1.0));
  let k = pixel(origin + vec2f(1.0, 1.0));
  let l = pixel(origin + vec2f(2.0, 1.0));
  let n = pixel(origin + vec2f(0.0, 2.0));
  let o = pixel(origin + vec2f(1.0, 2.0));

  let estimate =
    edge(luma(b), luma(e), luma(f), luma(g), luma(j), inverse.x * inverse.y) +
    edge(luma(c), luma(f), luma(g), luma(h), luma(k), fraction.x * inverse.y) +
    edge(luma(f), luma(i), luma(j), luma(k), luma(n), inverse.x * fraction.y) +
    edge(luma(g), luma(j), luma(k), luma(l), luma(o), fraction.x * fraction.y);
  let directionSquared = dot(estimate.xy, estimate.xy);
  let direction = select(
    estimate.xy * inverseSqrt(max(directionSquared, 1.0 / 32768.0)),
    vec2f(1.0, estimate.y),
    directionSquared < 1.0 / 32768.0
  );
  let strength = estimate.z * estimate.z * 0.25;
  let stretch = dot(direction, direction) / max(abs(direction.x), abs(direction.y));
  let axisScale = vec2f(1.0 + (stretch - 1.0) * strength, 1.0 - 0.5 * strength);
  let lobe = 0.5 + ((0.25 - 0.04) - 0.5) * strength;
  let clip = 1.0 / lobe;

  let sum =
    tap(vec2f(0.0, -1.0) - fraction, direction, axisScale, lobe, clip, b) +
    tap(vec2f(1.0, -1.0) - fraction, direction, axisScale, lobe, clip, c) +
    tap(vec2f(-1.0, 0.0) - fraction, direction, axisScale, lobe, clip, e) +
    tap(-fraction, direction, axisScale, lobe, clip, f) +
    tap(vec2f(1.0, 0.0) - fraction, direction, axisScale, lobe, clip, g) +
    tap(vec2f(2.0, 0.0) - fraction, direction, axisScale, lobe, clip, h) +
    tap(vec2f(-1.0, 1.0) - fraction, direction, axisScale, lobe, clip, i) +
    tap(vec2f(0.0, 1.0) - fraction, direction, axisScale, lobe, clip, j) +
    tap(vec2f(1.0, 1.0) - fraction, direction, axisScale, lobe, clip, k) +
    tap(vec2f(2.0, 1.0) - fraction, direction, axisScale, lobe, clip, l) +
    tap(vec2f(0.0, 2.0) - fraction, direction, axisScale, lobe, clip, n) +
    tap(vec2f(1.0, 2.0) - fraction, direction, axisScale, lobe, clip, o);
  let minimum = min(min(f, g), min(j, k));
  let maximum = max(max(f, g), max(j, k));
  return vec4f(clamp(sum.rgb / sum.a, minimum, maximum), 1.0);
}
`;

const fsrRcas = `
@group(0) @binding(0) var easuTexture: texture_2d<f32>;

fn pixel(location: vec2i) -> vec3f {
  let limit = vec2i(textureDimensions(easuTexture)) - 1;
  return textureLoad(easuTexture, clamp(location, vec2i(0), limit), 0).rgb;
}

@fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let location = vec2i(position.xy);
  let b = pixel(location + vec2i(0, -1));
  let d = pixel(location + vec2i(-1, 0));
  let e = pixel(location);
  let f = pixel(location + vec2i(1, 0));
  let h = pixel(location + vec2i(0, 1));
  let minimum = min(min(b, d), min(f, h));
  let maximum = max(max(b, d), max(f, h));

  // These denominators vanish in flat black or white channels.
  let epsilon = vec3f(1e-10);
  let hitMin = min(minimum, e) / max(4.0 * maximum, epsilon);
  let hitMax = -(1.0 - max(maximum, e)) / max(4.0 * (1.0 - minimum), epsilon);
  let channel = max(-hitMin, hitMax);
  // Suppress RCAS gain on small isolated deviations, where sharpening
  // amplifies codec noise between frames. Keep directional edges sharp.
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let range = dot(max(maximum, e) - min(minimum, e), luma);
  let residual = abs(dot(e - 0.25 * (b + d + f + h), luma));
  let noise = smoothstep(0.35, 0.9, residual / max(range, 0.001)) *
    (1.0 - smoothstep(0.035, 0.10, range));
  let lobe = clamp(max(channel.r, max(channel.g, channel.b)), -0.1875, 0.0) * exp2(-0.5) * (1.0 - noise);
  return vec4f((e + lobe * (b + d + f + h)) / (1.0 + 4.0 * lobe), 1.0);
}
`;

class FsrUpscaler {
  static async create(canvas, onError) {
    const gpu = navigator.gpu;
    const adapter = await gpu?.requestAdapter();
    if (!adapter || adapter.info.isFallbackAdapter) throw Error("Hardware WebGPU is unavailable");
    const device = await adapter.requestDevice();
    try {
      const format = gpu.getPreferredCanvasFormat();
      const makePipeline = async (source, target) => {
        const module = device.createShaderModule({ code: fsrVertex + source });
        const compilation = await module.getCompilationInfo();
        const error = compilation.messages.find(message => message.type === "error");
        if (error) throw Error(error.message);
        return device.createRenderPipelineAsync({
          layout: "auto",
          vertex: { module, entryPoint: "vertex" },
          fragment: { module, entryPoint: "fragment", targets: [{ format: target }] }
        });
      };
      const [easu, rcas] = await Promise.all([
        makePipeline(fsrEasu, "rgba16float"),
        makePipeline(fsrRcas, format)
      ]);
      const context = canvas.getContext("webgpu");
      if (!context) throw Error("WebGPU canvas is unavailable");
      context.configure({ device, format, alphaMode: "opaque" });
      const renderer = new FsrUpscaler(canvas, context, device, easu, rcas);
      device.lost.then(info => {
        if (info.reason !== "destroyed") onError?.(info.message || "WebGPU device lost");
      });
      device.addEventListener("uncapturederror", event => onError?.(event.error.message));
      return renderer;
    } catch (error) {
      device.destroy();
      throw error;
    }
  }

  constructor(canvas, context, device, easu, rcas) {
    this.canvas = canvas;
    this.context = context;
    this.device = device;
    this.easu = easu;
    this.rcas = rcas;
    this.sampler = device.createSampler({ minFilter: "nearest", magFilter: "nearest" });
    this.dimensions = new Float32Array(4);
    this.inFlight = 0;
    this.uniforms = device.createBuffer({
      size: this.dimensions.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
  }

  render(encoder, pipeline, target, resources) {
    const bindGroup = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({ binding, resource }))
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }]
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }

  draw(frame) {
    // Keep slow adapters close to the video clock instead of queueing obsolete frames.
    if (this.inFlight >= 2) return false;
    const device = this.device;
    const { width, height } = this.canvas;
    const source = frame.visibleRect;
    if (!source || !width || !height) throw Error("FSR needs a valid video frame and canvas size");
    if (width > device.limits.maxTextureDimension2D || height > device.limits.maxTextureDimension2D) {
      throw Error("FSR output exceeds the WebGPU texture limit");
    }
    if (this.intermediate?.width !== width || this.intermediate.height !== height) {
      this.intermediate?.destroy();
      this.intermediate = device.createTexture({
        size: [width, height],
        format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      this.intermediateView = this.intermediate.createView();
    }
    this.dimensions[0] = source.width;
    this.dimensions[1] = source.height;
    this.dimensions[2] = width;
    this.dimensions[3] = height;
    device.queue.writeBuffer(this.uniforms, 0, this.dimensions);
    const input = device.importExternalTexture({ source: frame });
    const encoder = device.createCommandEncoder();
    this.render(encoder, this.easu, this.intermediateView, [this.sampler, input, { buffer: this.uniforms }]);
    this.render(encoder, this.rcas, this.context.getCurrentTexture().createView(), [this.intermediateView]);
    device.queue.submit([encoder.finish()]);
    this.inFlight++;
    const completed = () => { this.inFlight--; };
    device.queue.onSubmittedWorkDone().then(completed, completed);
    return true;
  }

  destroy() {
    this.intermediate?.destroy();
    this.uniforms.destroy();
    this.context.unconfigure();
    this.device.destroy();
  }
}
