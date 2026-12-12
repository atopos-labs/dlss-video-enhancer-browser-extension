// The transport carries packed 8-bit 4:2:0, with no row padding.
static constexpr char videoShaders[] = R"hlsl(
ByteAddressBuffer YuvInput : register(t0);
RWTexture2D<float4> RgbOutput : register(u0);
Texture2D<float4> RgbInput : register(t1);
RWByteAddressBuffer YuvOutput : register(u1);
cbuffer VideoLayout : register(b0) {
    uint interleaved;
    uint fullRange;
    float kr;
    float kb;
    uint sourceWidth;
    uint sourceHeight;
    uint targetWidth;
    uint targetHeight;
    uint restoreDetail;
};
uint ReadByte(uint address) {
    return (YuvInput.Load(address & ~3u) >> ((address & 3u) * 8u)) & 255u;
}
RWTexture2D<float> SmallLuma : register(u0);
Texture2D<float> CurrentLuma : register(t2);
Texture2D<float> PreviousLuma : register(t3);
RWTexture2D<float2> BlockMotion : register(u2);
Texture2D<float2> MotionInput : register(t2);
RWTexture2D<float2> PixelMotion : register(u2);
RWTexture2D<float2> CameraMotion : register(u2);
Texture2D<float2> CameraMotionInput : register(t4);
SamplerState LumaSampler : register(s0);

[numthreads(8, 8, 1)]
void DownsampleLuma(uint3 id : SV_DispatchThreadID) {
    if (any(id.xy >= uint2(sourceWidth, sourceHeight) / 4)) return;
    uint sum = 0;
    [unroll] for (uint y = 0; y < 4; ++y) {
        uint addr = (id.y * 4 + y) * sourceWidth + id.x * 4;
        if ((addr & 3u) == 0) {
            uint row = YuvInput.Load(addr);
            sum += (row & 255u) + ((row >> 8) & 255u) + ((row >> 16) & 255u) + (row >> 24);
        } else {
            sum += ReadByte(addr) + ReadByte(addr + 1) + ReadByte(addr + 2) + ReadByte(addr + 3);
        }
    }
    SmallLuma[id.xy] = sum / 16.0;
}

float SamplePrevious(float2 position) {
    return PreviousLuma.SampleLevel(LumaSampler, (position + 0.5) / float2(uint2(sourceWidth, sourceHeight) / 4), 0);
}

float CameraCost(float2 shift) {
    int2 extent = int2(sourceWidth, sourceHeight) / 4 - 20;
    float cost = 0.09 * dot(abs(shift), float2(1, 1));
    [loop] for (int i = 0; i < 96; ++i) {
        int2 pixel = 10 + (int2(i % 12, i / 12) * extent + extent / 2) / int2(12, 8);
        float delta = abs(CurrentLuma[pixel] - SamplePrevious(pixel + shift));
        // Limit the vote of subjects moving independently of the camera.
        cost += min(delta, 12.0);
    }
    return cost;
}

groupshared float cameraCosts[256];
groupshared uint cameraWinners[256];
groupshared float2 cameraShift;

[numthreads(256, 1, 1)]
void EstimateCameraMotion(uint lane : SV_GroupIndex) {
    if (lane == 0) cameraShift = 0;
    GroupMemoryBarrierWithGroupSync();
    [unroll] for (uint level = 0; level < 3; ++level) {
        int side = level == 0 ? 15 : 9;
        float step = level == 0 ? 1.0 : level == 1 ? 0.25 : 0.0625;
        float2 candidate = cameraShift + (int2(lane % side, lane / side) - side / 2) * step;
        cameraCosts[lane] = lane < side * side ? CameraCost(candidate) : 1e9;
        cameraWinners[lane] = lane;
        GroupMemoryBarrierWithGroupSync();
        [unroll] for (uint stride = 128; stride > 0; stride /= 2) {
            if (lane < stride && cameraCosts[lane + stride] < cameraCosts[lane]) {
                cameraCosts[lane] = cameraCosts[lane + stride];
                cameraWinners[lane] = cameraWinners[lane + stride];
            }
            GroupMemoryBarrierWithGroupSync();
        }
        if (lane == 0) {
            int winner = cameraWinners[0];
            cameraShift += (int2(winner % side, winner / side) - side / 2) * step;
        }
        GroupMemoryBarrierWithGroupSync();
    }
    if (lane == 0) CameraMotion[uint2(0, 0)] = cameraShift;
}

float MatchCost(int2 center, int2 shift, int2 limit) {
    float cost = 0.35 * (abs(shift.x) + abs(shift.y));
    [unroll] for (int y = -2; y <= 2; y += 2) {
        [unroll] for (int x = -2; x <= 2; x += 2) {
            int2 sample = center + int2(x, y);
            cost += abs(CurrentLuma[clamp(sample, 0, limit)] - PreviousLuma[clamp(sample + shift, 0, limit)]);
        }
    }
    return cost;
}

float Refine(float left, float center, float right) {
    float curvature = left + right - 2 * center;
    return curvature > 0.1 ? clamp((left - right) / (2 * curvature), -0.5, 0.5) : 0.0;
}

[numthreads(8, 8, 1)]
void EstimateMotion(uint3 id : SV_DispatchThreadID) {
    if (any(id.xy >= (uint2(sourceWidth, sourceHeight) + 15) / 16)) return;
    int2 limit = int2(sourceWidth, sourceHeight) / 4 - 1;
    int2 center = min(int2(id.xy) * 4 + 2, limit);
    float2 camera = CameraMotionInput[uint2(0, 0)];
    float cameraCost = 0;
    [unroll] for (int cy = -2; cy <= 2; cy += 2) {
        [unroll] for (int cx = -2; cx <= 2; cx += 2) {
            int2 pixel = clamp(center + int2(cx, cy), 0, limit);
            cameraCost += abs(CurrentLuma[pixel] - SamplePrevious(pixel + camera));
        }
    }
    // Local error is nonnegative, so it cannot beat the 12-point margin here.
    if (cameraCost <= 12.0) {
        BlockMotion[id.xy] = camera * 4.0;
        return;
    }
    int2 best = 0;
    float cost = MatchCost(center, best, limit);
    [loop] for (int y = -4; y <= 4; y += 2) {
        [loop] for (int x = -4; x <= 4; x += 2) {
            int2 shift = int2(x, y);
            float candidate = MatchCost(center, shift, limit);
            if (candidate < cost) { cost = candidate; best = shift; }
        }
    }
    int2 coarse = best;
    [unroll] for (int dy = -1; dy <= 1; ++dy) {
        [unroll] for (int dx = -1; dx <= 1; ++dx) {
            int2 shift = coarse + int2(dx, dy);
            float candidate = MatchCost(center, shift, limit);
            if (candidate < cost) { cost = candidate; best = shift; }
        }
    }
    float2 fine = float2(
        Refine(MatchCost(center, best - int2(1, 0), limit), cost, MatchCost(center, best + int2(1, 0), limit)),
        Refine(MatchCost(center, best - int2(0, 1), limit), cost, MatchCost(center, best + int2(0, 1), limit)));
    float2 local = best + fine;
    float localCost = 0;
    [unroll] for (int py = -2; py <= 2; py += 2) {
        [unroll] for (int px = -2; px <= 2; px += 2) {
            int2 pixel = clamp(center + int2(px, py), 0, limit);
            float value = CurrentLuma[pixel];
            localCost += abs(value - SamplePrevious(pixel + local));
        }
    }
    // Keep a separate subject vector when it actually aligns the block better.
    bool betterLocal = cameraCost - localCost > max(12.0, 0.3 * cameraCost);
    BlockMotion[id.xy] = (betterLocal ? local : camera) * 4.0;
}

[numthreads(16, 16, 1)]
void ExpandMotion(uint3 id : SV_DispatchThreadID) {
    if (any(id.xy >= uint2(sourceWidth, sourceHeight))) return;
    // Smooth subpixel differences between neighbouring blocks on one
    // surface. Do not pull in motion from a different moving object.
    int2 block = int2(id.xy / 16);
    int2 limit = (int2(sourceWidth, sourceHeight) - 1) / 16;
    float2 center = MotionInput[block];
    float2 offset = (float2(id.xy % 16) + 0.5) / 16.0 - 0.5;
    int2 direction = int2(sign(offset));
    float2 x = MotionInput[clamp(block + int2(direction.x, 0), 0, limit)] - center;
    float2 y = MotionInput[clamp(block + int2(0, direction.y), 0, limit)] - center;
    float2 weight = abs(offset) * saturate(1.0 - float2(dot(x,x), dot(y,y)) * 0.25);
    PixelMotion[id.xy] = center + x * weight.x + y * weight.y;
}

[numthreads(16, 16, 1)]
void Decode(uint3 id : SV_DispatchThreadID) {
    if (id.x >= sourceWidth || id.y >= sourceHeight) return;
    uint lumaBytes = sourceWidth * sourceHeight;
    uint uv = (id.y / 2) * (sourceWidth / 2) + id.x / 2;
    uint uAddress = lumaBytes + (interleaved ? 2 * uv : uv);
    uint vAddress = interleaved ? uAddress + 1 : lumaBytes + lumaBytes / 4 + uv;
    float y = float(ReadByte(id.y * sourceWidth + id.x));
    // Soften weak steps at codec block boundaries only when both sides
    // are locally flat. Leave high-contrast edges and fine lines alone.
    if (restoreDetail) {
        float center = y;
        int addr = int(id.y * sourceWidth + id.x);
        [unroll] for (uint axis = 0; axis < 2; ++axis) {
            uint pos = id[axis];
            uint extent = axis ? sourceHeight : sourceWidth;
            if (pos >= 2 && pos + 2 < extent && ((pos + 1) & 7u) <= 1) {
                int stride = axis ? int(sourceWidth) : 1;
                int step = (pos & 7u) == 0 ? -stride : stride;
                float across = float(ReadByte(addr + step));
                float slope = max(abs(center - float(ReadByte(addr - step))),
                                  abs(across - float(ReadByte(addr + 2 * step))));
                float delta = across - center;
                float flat = 1.0 - smoothstep(1.0, 4.0, slope);
                y += delta * 0.25 * flat * (1.0 - smoothstep(5.0, 12.0, abs(delta)));
            }
        }
    }
    float u = float(ReadByte(uAddress)) - 128.0;
    float v = float(ReadByte(vAddress)) - 128.0;
    y = fullRange ? y / 255.0 : (y - 16.0) / 219.0;
    u /= fullRange ? 255.0 : 224.0;
    v /= fullRange ? 255.0 : 224.0;
    float r = y + 2.0 * (1.0 - kr) * v;
    float b = y + 2.0 * (1.0 - kb) * u;
    float g = (y - kr * r - kb * b) / (1.0 - kr - kb);
    RgbOutput[id.xy] = float4(saturate(float3(r, g, b)), 1.0);
}
float Luma(float3 rgb) {
    return dot(rgb, float3(0.2126, 0.7152, 0.0722));
}
RWTexture2D<float4> DetailOutput : register(u1);

void SharpenPixel(uint3 id, float amount, float maxDelta) {
    if (any(id.xy >= uint2(targetWidth, targetHeight))) return;
    int2 pixel = int2(id.xy);
    int2 edge = int2(targetWidth, targetHeight) - 1;
    float3 rgb = RgbInput[pixel].rgb;
    float center = Luma(rgb);
    float left = Luma(RgbInput[max(pixel - int2(1, 0), 0)].rgb);
    float right = Luma(RgbInput[min(pixel + int2(1, 0), edge)].rgb);
    float top = Luma(RgbInput[max(pixel - int2(0, 1), 0)].rgb);
    float bottom = Luma(RgbInput[min(pixel + int2(0, 1), edge)].rgb);
    float low = min(center, min(min(left, right), min(top, bottom)));
    float high = max(center, max(max(left, right), max(top, bottom)));
    float detail = center - (left + right + top + bottom) * 0.25;
    float weight = smoothstep(3.0 / 255.0, 15.0 / 255.0, high - low);
    if (restoreDetail) {
        // Prefer coherent edges to isolated peaks and alternating noise.
        float contrast = high - low;
        float gradient = max(abs(left - right), abs(top - bottom));
        weight *= smoothstep(0.2, 0.75, gradient / max(contrast, 1.0 / 255.0));
        weight *= 1.0 - smoothstep(0.25, 0.65, contrast);
    }
    float delta = clamp(detail * weight * amount, -maxDelta, maxDelta);
    // Keep sharpened luma inside the existing edge extrema to avoid halos.
    DetailOutput[id.xy] = float4(saturate(rgb + (clamp(center + delta, low, high) - center)), 1.0);
}

[numthreads(16, 16, 1)]
void Sharpen(uint3 id : SV_DispatchThreadID) {
    SharpenPixel(id, 0.65, 8.0 / 255.0);
}

[numthreads(16, 16, 1)]
void SharpenStrong(uint3 id : SV_DispatchThreadID) {
    SharpenPixel(id, 1.25, 14.0 / 255.0);
}

[numthreads(16, 16, 1)]
void SharpenAdaptive(uint3 id : SV_DispatchThreadID) {
    SharpenPixel(id, 0.32, 4.0 / 255.0);
}

uint LumaByte(float3 rgb) {
    return uint(round(16.0 + 219.0 * Luma(rgb)));
}
uint ChromaPair(float3 average) {
    float y = Luma(average);
    uint u = uint(round(clamp(128.0 + 224.0 * (average.b - y) / 1.8556, 16.0, 240.0)));
    uint v = uint(round(clamp(128.0 + 224.0 * (average.r - y) / 1.5748, 16.0, 240.0)));
    return u | (v << 8);
}
[numthreads(16, 16, 1)]
void Encode(uint3 id : SV_DispatchThreadID) {
    if (id.x >= targetWidth / 4 || id.y >= targetHeight / 2) return;
    int2 base = int2(id.x * 4, id.y * 2);
    uint y0 = 0;
    uint y1 = 0;
    float3 pairA = 0;
    float3 pairB = 0;
    [unroll] for (uint i = 0; i < 4; ++i) {
        float3 a = RgbInput.Load(int3(base + int2(i, 0), 0)).rgb;
        float3 b = RgbInput.Load(int3(base + int2(i, 1), 0)).rgb;
        y0 |= LumaByte(a) << (8 * i);
        y1 |= LumaByte(b) << (8 * i);
        if (i < 2) pairA += a + b;
        else pairB += a + b;
    }
    uint address = base.y * targetWidth + base.x;
    YuvOutput.Store(address, y0);
    YuvOutput.Store(address + targetWidth, y1);
    YuvOutput.Store(targetWidth * targetHeight + id.y * targetWidth + base.x,
        ChromaPair(pairA * 0.25) | (ChromaPair(pairB * 0.25) << 16));
}
)hlsl";
