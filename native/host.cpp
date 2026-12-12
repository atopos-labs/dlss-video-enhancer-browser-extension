#define CPPHTTPLIB_RECV_BUFSIZ size_t(64 * 1024)
#include <httplib.h>
#include <windows.h>
#include <bcrypt.h>
#include <fcntl.h>
#include <io.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <nvsdk_ngx_helpers_d3d.h>
#include <lz4.h>
#include "nvenc.h"
#include "video_shaders.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;
constexpr UINT defaultWidth = 1920, defaultHeight = 1080;
constexpr UINT defaultYuvBytes = defaultWidth * defaultHeight * 3 / 2;
constexpr UINT maxInputBytes = 2560 * 1440 * 3 / 2;

static bool supportedInput(uint64_t width, uint64_t height) {
    if (height != 144 && height != 240 && height != 360 && height != 480 && height != 720 && height != 1080 && height != 1440) return false;
    return width <= 2560 && width % 2 == 0 && width * 9 + 18 >= height * 16 && width * 9 <= height * 16 + 18;
}
constexpr const char* backend = "NGX DLSS Super Resolution (D3D11 SuperSampling)";

struct OutputProfile {
    UINT width;
    UINT height;
    NVSDK_NGX_PerfQuality_Value mode;
    UINT nv12Bytes() const { return width * height * 3 / 2; }
};

struct FrameTime {
    uint64_t generation;
    uint64_t microseconds;
};

constexpr OutputProfile fhd{1920, 1080, NVSDK_NGX_PerfQuality_Value_MaxQuality};
constexpr OutputProfile qhd{2560, 1440, NVSDK_NGX_PerfQuality_Value_MaxQuality};
constexpr OutputProfile intermediate{3200, 1800, NVSDK_NGX_PerfQuality_Value_Balanced};
constexpr OutputProfile uhd{3840, 2160, NVSDK_NGX_PerfQuality_Value_MaxPerf};
constexpr UINT videoKeyInterval = 30;

static const OutputProfile* outputProfile(std::string_view name) {
    if (name == "1080p") return &fhd;
    if (name == "1440p") return &qhd;
    if (name == "1800p") return &intermediate;
    if (name == "2160p" || name.empty()) return &uhd;
    return nullptr;
}

static double elapsed(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}

static void checkCode(const char* action, unsigned long code) {
    char message[192];
    std::snprintf(message, sizeof(message), "%s failed (0x%08lx)", action, code);
    throw std::runtime_error(message);
}

static void check(HRESULT result, const char* action) {
    if (FAILED(result)) checkCode(action, result);
}

static void checkNgx(NVSDK_NGX_Result result, const char* action) {
    if (NVSDK_NGX_FAILED(result)) checkCode(action, result);
}

class Dlss {
public:
    explicit Dlss(UINT width = defaultWidth, UINT height = defaultHeight)
        : inputWidth(width), inputHeight(height), inputYuvBytes(width * height * 3 / 2),
          sceneSamples(((width + 7) / 16) * ((height + 7) / 16)) {}
    ~Dlss() {
        encoder.reset();
        if (feature) NVSDK_NGX_D3D11_ReleaseFeature(feature);
        if (params) NVSDK_NGX_D3D11_DestroyParameters(params);
        if (initialized) NVSDK_NGX_D3D11_Shutdown1(device.Get());
    }

    void initialize(const std::filesystem::path& runtime, const std::filesystem::path& data) {
        ComPtr<IDXGIFactory1> factory;
        check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "CreateDXGIFactory1");
        ComPtr<IDXGIAdapter1> adapter;
        for (UINT i = 0; factory->EnumAdapters1(i, adapter.ReleaseAndGetAddressOf()) != DXGI_ERROR_NOT_FOUND; ++i) {
            DXGI_ADAPTER_DESC1 description{};
            check(adapter->GetDesc1(&description), "GetDesc1");
            if (description.VendorId != 0x10DE || (description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) continue;
            if (SUCCEEDED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                0, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context))) {
                std::fwprintf(stderr, L"Adapter: %ls\n", description.Description);
                break;
            }
        }
        if (!device) throw std::runtime_error("No usable NVIDIA D3D11 hardware adapter");
        const wchar_t* paths[] = {runtime.c_str()};
        NVSDK_NGX_FeatureCommonInfo info{};
        info.PathListInfo = {paths, 1};
        std::filesystem::create_directories(data);
        checkNgx(NVSDK_NGX_D3D11_Init_with_ProjectID("84305d1d-8949-44df-84c1-571c8c6bb8af",
            NVSDK_NGX_ENGINE_TYPE_CUSTOM, "1.0", data.c_str(), device.Get(), &info), "NGX D3D11 Init");
        initialized = true;
        checkNgx(NVSDK_NGX_D3D11_GetCapabilityParameters(&params), "NGX GetCapabilityParameters");
        int available = 0;
        checkNgx(NVSDK_NGX_Parameter_GetI(params, NVSDK_NGX_Parameter_SuperSampling_Available, &available),
            "NGX SuperSampling.Available");
        if (!available) throw std::runtime_error("NGX reports SuperSampling.Available=0");

        color = texture(inputWidth, inputHeight, DXGI_FORMAT_R8G8B8A8_UNORM,
            D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS);

        // Decoded video has a fixed sample grid and no renderer-provided depth or motion.
        const std::vector<float> uniformDepth(inputWidth * inputHeight, 1.0f);
        const std::vector<float> zeroMotion(inputWidth * inputHeight * 2, 0.0f);
        depth = texture(inputWidth, inputHeight, DXGI_FORMAT_R32_FLOAT, D3D11_BIND_SHADER_RESOURCE,
            false, uniformDepth.data(), inputWidth * 4);
        motion = texture(inputWidth, inputHeight, DXGI_FORMAT_R32G32_FLOAT, D3D11_BIND_SHADER_RESOURCE,
            false, zeroMotion.data(), inputWidth * 8);
    }

    void configure(const OutputProfile& output, NVSDK_NGX_DLSS_Hint_Render_Preset preset = NVSDK_NGX_DLSS_Hint_Render_Preset_Default) {
        encoder.reset();
        encoderTexture = nullptr;
        encoderUnavailable = false;
        if (feature) {
            checkNgx(NVSDK_NGX_D3D11_ReleaseFeature(feature), "NGX Release SuperSampling");
            feature = nullptr;
        }
        context->ClearState();
        resultView.Reset();
        detailView.Reset();
        detailOutput.Reset();
        detailTexture.Reset();
        packedView.Reset();
        yuvOut.Reset();
        yuvStaging.Reset();
        staging.Reset();
        result.Reset();
        outputWidth = output.width;
        outputHeight = output.height;
        outputYuvBytes = output.nv12Bytes();
        result = texture(outputWidth, outputHeight, DXGI_FORMAT_R8G8B8A8_UNORM,
            D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS);

        NVSDK_NGX_DLSS_Create_Params create{};
        create.Feature.InWidth = inputWidth;
        create.Feature.InHeight = inputHeight;
        create.Feature.InTargetWidth = outputWidth;
        create.Feature.InTargetHeight = outputHeight;
        auto mode = output.mode;
        if (inputHeight != defaultHeight) {
            const float ratio = static_cast<float>(inputHeight) / outputHeight;
            mode = ratio <= 0.4f ? NVSDK_NGX_PerfQuality_Value_UltraPerformance :
                ratio <= 0.54f ? NVSDK_NGX_PerfQuality_Value_MaxPerf :
                ratio < 0.64f ? NVSDK_NGX_PerfQuality_Value_Balanced : NVSDK_NGX_PerfQuality_Value_MaxQuality;
        }
        create.Feature.InPerfQualityValue = mode;
        create.InFeatureCreateFlags = NVSDK_NGX_DLSS_Feature_Flags_MVLowRes;
        const auto* presetParameter = mode == NVSDK_NGX_PerfQuality_Value_UltraPerformance ?
            NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_UltraPerformance : mode == NVSDK_NGX_PerfQuality_Value_MaxPerf ?
            NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_Performance : mode == NVSDK_NGX_PerfQuality_Value_Balanced ?
            NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_Balanced : NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_Quality;
        NVSDK_NGX_Parameter_SetUI(params, presetParameter, preset);
        checkNgx(NGX_D3D11_CREATE_DLSS_EXT(context.Get(), &feature, params, &create), "NGX Create SuperSampling");
        evaluations = 0;
        historyValid = false;
        std::fprintf(stderr, "Initialized %s: %ux%u -> %ux%u\n",
            backend, inputWidth, inputHeight, outputWidth, outputHeight);
    }

    void evaluate(const char* input, char* output) {
        if (!staging) staging = texture(outputWidth, outputHeight, DXGI_FORMAT_R8G8B8A8_UNORM, 0, true);
        context->UpdateSubresource(color.Get(), 0, nullptr, input, inputWidth * 4, 0);
        evaluateGpu();
        context->CopyResource(staging.Get(), result.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read back DLSS output");
        for (unsigned y = 0; y < outputHeight; ++y) {
            const auto* source = reinterpret_cast<const uint32_t*>(static_cast<const char*>(mapped.pData) + y * mapped.RowPitch);
            auto* row = reinterpret_cast<uint32_t*>(output + y * outputWidth * 4);
            for (unsigned x = 0; x < outputWidth; ++x) row[x] = source[x] | 0xff000000u;
        }
        context->Unmap(staging.Get(), 0);
        logEvaluation();
    }

    bool renderVideo(const char* input, bool nv12, bool fullRange, bool bt601, const FrameTime* time = nullptr,
        bool restoreDetail = false) {
        frameHasDetail = false;
        if (!resultView) initializeVideo();
        const Layout layout{nv12, fullRange, bt601 ? 0.299f : 0.2126f, bt601 ? 0.114f : 0.0722f,
            inputWidth, inputHeight, outputWidth, outputHeight, restoreDetail, {}};
        // Alternate upload targets so the GPU can finish sampling the previous frame.
        uploadIndex ^= 1;
        context->UpdateSubresource(yuvIn[uploadIndex].Get(), 0, nullptr, input, 0, 0);
        if (!hasLayout || !(layout == lastLayout)) {
            context->UpdateSubresource(layoutBuffer.Get(), 0, nullptr, &layout, 0, 0);
            lastLayout = layout;
            hasLayout = true;
        }
        context->CSSetConstantBuffers(0, 1, layoutBuffer.GetAddressOf());
        dispatch(decode.Get(), 0, yuvView[uploadIndex].Get(), colorView.Get(), (inputWidth + 15) / 16, (inputHeight + 15) / 16);
        if (!time) {
            historyValid = false;
            evaluateGpu();
            return false;
        }
        return evaluateTemporal(input, *time, fullRange, bt601);
    }

    void applyDetail(unsigned level) {
        auto& shader = level == 3 ? sharpenAdaptive : level == 2 ? sharpenStrong : sharpen;
        if (!shader) shader = compileShader(level == 3 ? "SharpenAdaptive" : level == 2 ? "SharpenStrong" : "Sharpen");
        if (!detailTexture) {
            auto surface = textureViews(outputWidth, outputHeight, DXGI_FORMAT_R8G8B8A8_UNORM);
            detailTexture = std::move(surface.texture);
            detailView = std::move(surface.input);
            detailOutput = std::move(surface.output);
        }
        context->CSSetConstantBuffers(0, 1, layoutBuffer.GetAddressOf());
        dispatch(shader.Get(), 1, resultView.Get(), detailOutput.Get(), (outputWidth + 15) / 16, (outputHeight + 15) / 16);
        frameHasDetail = true;
    }

    bool encodeVideo(std::string& output, UINT keyInterval = 1, bool forceKey = true, bool* key = nullptr, UINT qp = 19,
        std::future<Nvenc::Packet>* pending = nullptr) {
        if (encoderUnavailable) return false;
        try {
            auto* frame = frameHasDetail ? detailTexture.Get() : result.Get();
            if (!encoder || encoderTexture != frame || encoderKeyInterval != keyInterval || encoderQp != qp ||
                (!pending && encoder->isAsync())) {
                encoder.reset();
                auto initializedEncoder = std::make_unique<Nvenc>();
                try {
                    initializedEncoder->initialize(device.Get(), frame, outputWidth, outputHeight, keyInterval, qp, pending != nullptr);
                } catch (const std::exception& error) {
                    if (!pending) throw;
                    std::fprintf(stderr, "%s; retrying with synchronous NVENC\n", error.what());
                    initializedEncoder = std::make_unique<Nvenc>();
                    initializedEncoder->initialize(device.Get(), frame, outputWidth, outputHeight, keyInterval, qp);
                }
                encoder = std::move(initializedEncoder);
                encoderKeyInterval = keyInterval;
                encoderQp = qp;
                encoderTexture = frame;
                forceKey = true;
            }
            if (encoder->isAsync()) {
                *pending = encoder->enqueue(context.Get(), frame, outputWidth, outputHeight, forceKey);
                if (++evaluations == 1) std::fprintf(stderr, "DLSS evaluated; NVENC queued %ux%u H.264 asynchronously\n",
                    outputWidth, outputHeight);
                return true;
            }
            const bool idr = encoder->encode(outputWidth, outputHeight, output, forceKey);
            if (key) *key = idr;
            if (++evaluations == 1) std::fprintf(stderr, "DLSS evaluated; NVENC encoded %ux%u H.264\n", outputWidth, outputHeight);
            return true;
        } catch (const std::exception& error) {
            encoder.reset();
            encoderUnavailable = true;
            std::fprintf(stderr, "%s; using NV12 transport\n", error.what());
            return false;
        }
    }

    void readVideo(char* output) {
        if (!packedView) initializeReadback();
        dispatch(encode.Get(), 1, frameHasDetail ? detailView.Get() : resultView.Get(), packedView.Get(), (outputWidth / 4 + 15) / 16,
            (outputHeight / 2 + 15) / 16);
        context->CopyResource(yuvStaging.Get(), yuvOut.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check(context->Map(yuvStaging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read back DLSS NV12");
        std::memcpy(output, mapped.pData, outputYuvBytes);
        context->Unmap(yuvStaging.Get(), 0);
        logEvaluation();
    }

private:
    struct Layout {
        UINT nv12, fullRange;
        float kr, kb;
        UINT sourceWidth, sourceHeight, targetWidth, targetHeight;
        UINT restoreDetail, padding[3];
        bool operator==(const Layout&) const = default;
    };

    void dispatch(ID3D11ComputeShader* shader, UINT slot, ID3D11ShaderResourceView* input,
        ID3D11UnorderedAccessView* output, UINT x, UINT y) {
        context->CSSetShader(shader, nullptr, 0);
        context->CSSetShaderResources(slot, 1, &input);
        context->CSSetUnorderedAccessViews(slot, 1, &output, nullptr);
        context->Dispatch(x, y, 1);
        input = nullptr;
        output = nullptr;
        context->CSSetShaderResources(slot, 1, &input);
        context->CSSetUnorderedAccessViews(slot, 1, &output, nullptr);
    }

    ComPtr<ID3D11Buffer> buffer(UINT bytes, UINT bind, UINT misc = 0, bool readback = false) {
        D3D11_BUFFER_DESC desc{};
        desc.ByteWidth = bytes;
        desc.BindFlags = bind;
        desc.MiscFlags = misc;
        desc.Usage = readback ? D3D11_USAGE_STAGING : D3D11_USAGE_DEFAULT;
        desc.CPUAccessFlags = readback ? D3D11_CPU_ACCESS_READ : 0;
        ComPtr<ID3D11Buffer> resource;
        check(device->CreateBuffer(&desc, nullptr, &resource), "CreateBuffer");
        return resource;
    }

    void initializeVideo() {
        if (!decode) decode = compileShader("Decode");
        if (!yuvView[0]) {
            layoutBuffer = buffer(sizeof(Layout), D3D11_BIND_CONSTANT_BUFFER);
            D3D11_SHADER_RESOURCE_VIEW_DESC input{};
            input.Format = DXGI_FORMAT_R32_TYPELESS;
            input.ViewDimension = D3D11_SRV_DIMENSION_BUFFEREX;
            input.BufferEx.NumElements = inputYuvBytes / 4;
            input.BufferEx.Flags = D3D11_BUFFEREX_SRV_FLAG_RAW;
            check(device->CreateUnorderedAccessView(color.Get(), nullptr, &colorView), "Create RGB output view");
            for (unsigned i = 0; i < 2; ++i) {
                yuvIn[i] = buffer(inputYuvBytes, D3D11_BIND_SHADER_RESOURCE, D3D11_RESOURCE_MISC_BUFFER_ALLOW_RAW_VIEWS);
                check(device->CreateShaderResourceView(yuvIn[i].Get(), &input, &yuvView[i]), "Create YUV input view");
            }
        }
        check(device->CreateShaderResourceView(result.Get(), nullptr, &resultView), "Create RGB input view");
    }

    void initializeReadback() {
        if (!encode) encode = compileShader("Encode");
        yuvOut = buffer(outputYuvBytes, D3D11_BIND_UNORDERED_ACCESS, D3D11_RESOURCE_MISC_BUFFER_ALLOW_RAW_VIEWS);
        yuvStaging = buffer(outputYuvBytes, 0, 0, true);
        D3D11_UNORDERED_ACCESS_VIEW_DESC packed{};
        packed.Format = DXGI_FORMAT_R32_TYPELESS;
        packed.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
        packed.Buffer.NumElements = outputYuvBytes / 4;
        packed.Buffer.Flags = D3D11_BUFFER_UAV_FLAG_RAW;
        check(device->CreateUnorderedAccessView(yuvOut.Get(), &packed, &packedView), "Create YUV output view");
    }

    ComPtr<ID3D11ComputeShader> compileShader(const char* name) {
        ComPtr<ID3DBlob> bytecode, errors;
        const auto hr = D3DCompile(videoShaders, sizeof(videoShaders) - 1, "video_shaders", nullptr, nullptr,
            name, "cs_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &bytecode, &errors);
        if (FAILED(hr) && errors) throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
        check(hr, "Compile video shader");
        ComPtr<ID3D11ComputeShader> shader;
        check(device->CreateComputeShader(bytecode->GetBufferPointer(), bytecode->GetBufferSize(),
            nullptr, &shader), "Create video shader");
        return shader;
    }

    struct TextureViews {
        ComPtr<ID3D11Texture2D> texture;
        ComPtr<ID3D11ShaderResourceView> input;
        ComPtr<ID3D11UnorderedAccessView> output;
    };

    TextureViews textureViews(UINT width, UINT height, DXGI_FORMAT format) {
        TextureViews surface;
        surface.texture = texture(width, height, format, D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS);
        check(device->CreateShaderResourceView(surface.texture.Get(), nullptr, &surface.input), "Create texture input view");
        check(device->CreateUnorderedAccessView(surface.texture.Get(), nullptr, &surface.output), "Create texture output view");
        return surface;
    }

    bool evaluateTemporal(const char* input, const FrameTime& time, bool fullRange, bool bt601) {
        const UINT blocksX = (inputWidth + 15) / 16, blocksY = (inputHeight + 15) / 16;
        if (!expandMotion) {
            downsampleLuma = compileShader("DownsampleLuma");
            estimateCameraMotion = compileShader("EstimateCameraMotion");
            estimateMotion = compileShader("EstimateMotion");
            currentLuma = textureViews(inputWidth / 4, inputHeight / 4, DXGI_FORMAT_R32_FLOAT);
            previousLuma = textureViews(inputWidth / 4, inputHeight / 4, DXGI_FORMAT_R32_FLOAT);
            blockMotion = textureViews(blocksX, blocksY, DXGI_FORMAT_R32G32_FLOAT);
            cameraMotion = textureViews(1, 1, DXGI_FORMAT_R32G32_FLOAT);
            pixelMotion = textureViews(inputWidth, inputHeight, DXGI_FORMAT_R32G32_FLOAT);
            D3D11_SAMPLER_DESC sampler{};
            sampler.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
            sampler.AddressU = sampler.AddressV = sampler.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
            sampler.MaxAnisotropy = 1;
            sampler.ComparisonFunc = D3D11_COMPARISON_NEVER;
            check(device->CreateSamplerState(&sampler, lumaSampler.ReleaseAndGetAddressOf()), "Create luma sampler");
            expandMotion = compileShader("ExpandMotion");
            std::fprintf(stderr, "Initialized temporal video motion estimation\n");
        }
        const bool continuous = historyValid && time.generation == previousTime.generation &&
            time.microseconds > previousTime.microseconds && time.microseconds - previousTime.microseconds <= 100000 &&
            fullRange == previousFullRange && bt601 == previousBt601;
        const bool cut = updateSceneSamples(reinterpret_cast<const unsigned char*>(input), lastLayout.nv12 != 0);
        const bool reuse = continuous && !cut;
        historyValid = false;
        dispatch(downsampleLuma.Get(), 0, yuvView[uploadIndex].Get(), currentLuma.output.Get(), (inputWidth / 4 + 7) / 8,
            (inputHeight / 4 + 7) / 8);
        if (reuse) {
            ID3D11ShaderResourceView* previous = previousLuma.input.Get();
            context->CSSetShaderResources(3, 1, &previous);
            context->CSSetSamplers(0, 1, lumaSampler.GetAddressOf());
            dispatch(estimateCameraMotion.Get(), 2, currentLuma.input.Get(), cameraMotion.output.Get(), 1, 1);
            context->CSSetShaderResources(4, 1, cameraMotion.input.GetAddressOf());
            dispatch(estimateMotion.Get(), 2, currentLuma.input.Get(), blockMotion.output.Get(), (blocksX + 7) / 8,
                (blocksY + 7) / 8);
            ID3D11ShaderResourceView* empty[2]{};
            context->CSSetShaderResources(3, 2, empty);
            ID3D11SamplerState* noSampler = nullptr;
            context->CSSetSamplers(0, 1, &noSampler);
            dispatch(expandMotion.Get(), 2, blockMotion.input.Get(), pixelMotion.output.Get(), blocksX, blocksY);
        }
        const float frameMs = reuse ? static_cast<float>(time.microseconds - previousTime.microseconds) / 1000 : 1000.0f / 30;
        evaluateGpu(reuse ? pixelMotion.texture.Get() : nullptr, frameMs);
        std::swap(currentLuma, previousLuma);
        previousTime = time;
        previousFullRange = fullRange;
        previousBt601 = bt601;
        historyValid = true;
        return reuse;
    }

    bool updateSceneSamples(const unsigned char* luma, bool interleaved) {
        size_t index = 0;
        unsigned largeChanges = 0, totalChange = 0;
        // A cut between similarly lit scenes may change few samples by 36
        // levels. Compare the distribution too, which stays stable on pans.
        int histogramDelta[16]{};
        const auto* chroma = luma + inputWidth * inputHeight;
        unsigned sumU = 0, sumV = 0;
        for (UINT y = 8; y < inputHeight; y += 16) {
            for (UINT x = 8; x < inputWidth; x += 16) {
                const auto value = luma[y * inputWidth + x];
                const UINT uv = (y / 2) * (inputWidth / 2) + x / 2;
                sumU += chroma[interleaved ? 2 * uv : uv];
                sumV += chroma[interleaved ? 2 * uv + 1 : inputWidth * inputHeight / 4 + uv];
                const auto change = static_cast<unsigned>(std::abs(value - sceneSamples[index]));
                ++histogramDelta[value >> 4];
                --histogramDelta[sceneSamples[index] >> 4];
                largeChanges += change > 36;
                totalChange += change;
                sceneSamples[index++] = value;
            }
        }
        unsigned changedMass = 0;
        for (int delta : histogramDelta) changedMass += std::max(0, delta);
        const int meanU = static_cast<int>(sumU / index), meanV = static_cast<int>(sumV / index);
        const bool colorCut = std::abs(meanU - previousU) + std::abs(meanV - previousV) > 48;
        previousU = meanU;
        previousV = meanV;
        return colorCut || (largeChanges * 2 > index && totalChange > 38 * index) ||
            (changedMass * 3 > index && totalChange > 16 * index);
    }

    void evaluateGpu(ID3D11Texture2D* estimatedMotion = nullptr, float frameMs = 1000.0f / 30) {
        NVSDK_NGX_D3D11_DLSS_Eval_Params eval{};
        eval.Feature.pInColor = color.Get();
        eval.Feature.pInOutput = result.Get();
        eval.pInDepth = depth.Get();
        eval.pInMotionVectors = estimatedMotion ? estimatedMotion : motion.Get();
        eval.InRenderSubrectDimensions = {inputWidth, inputHeight};
        eval.InReset = estimatedMotion ? 0 : 1;
        eval.InMVScaleX = eval.InMVScaleY = 1.0f;
        eval.InPreExposure = eval.InExposureScale = 1.0f;
        eval.InFrameTimeDeltaInMsec = frameMs;
        checkNgx(NGX_D3D11_EVALUATE_DLSS_EXT(context.Get(), feature, params, &eval), "NGX Evaluate SuperSampling");
    }

    void logEvaluation() {
        if (++evaluations == 1) {
            std::fprintf(stderr, "NGX Evaluate SuperSampling and %ux%u readback succeeded\n", outputWidth, outputHeight);
        }
    }

    ComPtr<ID3D11Texture2D> texture(unsigned width, unsigned height, DXGI_FORMAT format, UINT bind,
        bool readback = false, const void* pixels = nullptr, UINT pitch = 0) {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = format;
        desc.Usage = readback ? D3D11_USAGE_STAGING : D3D11_USAGE_DEFAULT;
        desc.BindFlags = bind;
        desc.CPUAccessFlags = readback ? D3D11_CPU_ACCESS_READ : 0;
        D3D11_SUBRESOURCE_DATA data{pixels, pitch, 0};
        ComPtr<ID3D11Texture2D> tex;
        check(device->CreateTexture2D(&desc, pixels ? &data : nullptr, &tex), "CreateTexture2D");
        return tex;
    }

    UINT outputWidth = 0, outputHeight = 0, outputYuvBytes = 0;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11Texture2D> color, result, staging, depth, motion;
    ComPtr<ID3D11Buffer> yuvIn[2], yuvOut, yuvStaging, layoutBuffer;
    ComPtr<ID3D11ShaderResourceView> yuvView[2], resultView;
    unsigned uploadIndex = 0;
    Layout lastLayout{};
    bool hasLayout = false;
    ComPtr<ID3D11UnorderedAccessView> colorView, packedView;
    ComPtr<ID3D11ComputeShader> decode, encode;
    ComPtr<ID3D11ComputeShader> downsampleLuma, estimateCameraMotion, estimateMotion, expandMotion;
    ComPtr<ID3D11SamplerState> lumaSampler;
    TextureViews currentLuma, previousLuma, cameraMotion, blockMotion, pixelMotion;
    const UINT inputWidth, inputHeight, inputYuvBytes;
    std::vector<unsigned char> sceneSamples;
    int previousU = 0, previousV = 0;
    FrameTime previousTime{};
    bool historyValid = false, previousFullRange = false, previousBt601 = false;
    std::unique_ptr<Nvenc> encoder;
    bool encoderUnavailable = false;
    UINT encoderKeyInterval = 0;
    UINT encoderQp = 0;
    ID3D11Texture2D* encoderTexture = nullptr;
    ComPtr<ID3D11Texture2D> detailTexture;
    ComPtr<ID3D11ShaderResourceView> detailView;
    ComPtr<ID3D11UnorderedAccessView> detailOutput;
    ComPtr<ID3D11ComputeShader> sharpen, sharpenStrong, sharpenAdaptive;
    bool frameHasDetail = false;
    NVSDK_NGX_Parameter* params = nullptr;
    NVSDK_NGX_Handle* feature = nullptr;
    bool initialized = false;
    unsigned evaluations = 0;
};

static int proof(Dlss& dlss, const OutputProfile& profile, const wchar_t* inputPath, const wchar_t* outputPath) {
    std::ifstream input(inputPath, std::ios::binary);
    std::ofstream output(outputPath, std::ios::binary);
    if (!input || !output) throw std::runtime_error("Cannot open proof input or output");
    std::vector<char> source(defaultWidth * defaultHeight * 4), result(profile.width * profile.height * 4);
    unsigned frames = 0;
    double total = 0;
    while (input.read(source.data(), source.size())) {
        const auto start = Clock::now();
        dlss.evaluate(source.data(), result.data());
        total += elapsed(start);
        if (!output.write(result.data(), result.size())) throw std::runtime_error("Proof output write failed");
        ++frames;
    }
    if (!input.eof() || input.gcount() || !frames) throw std::runtime_error("Expected complete 1080p RGBA input frames");
    output.flush();
    if (!output) throw std::runtime_error("Proof output flush failed");
    std::fprintf(stderr, "Result: %u DLSS frames, %.2f ms/frame (upload, evaluate, readback; excludes file I/O)\n",
        frames, total / frames);
    return 0;
}

static int streamProof(Dlss& dlss, const wchar_t* inputPath, const wchar_t* outputPath, int count) {
    std::ifstream input(inputPath, std::ios::binary);
    std::ofstream output(outputPath, std::ios::binary);
    std::vector<char> frame(defaultYuvBytes);
    if (!input.read(frame.data(), frame.size()) || !output || count < 1 || count > 300) {
        throw std::runtime_error("Expected one or more 1080p I420 frames and a test count from 1 to 300");
    }
    std::string encoded;
    double total = 0;
    for (int i = 0; i < count + 5; ++i) {
        const auto start = Clock::now();
        dlss.renderVideo(frame.data(), false, false, false);
        if (!dlss.encodeVideo(encoded)) throw std::runtime_error("Hardware bitstream unavailable");
        if (i < 5) continue;
        total += elapsed(start);
        if (!output.write(encoded.data(), encoded.size())) throw std::runtime_error("Bitstream output write failed");
    }
    std::fprintf(stderr, "Result: %d H.264 frames, %.2f ms/frame, %.1f FPS (DLSS and NVENC; excludes file I/O)\n",
        count, total / count, 1000.0 * count / total);
    return 0;
}

// Preserve fine detail when the enhanced picture is encoded for Chrome.
// Limit the larger packets to slow, inter-coded material.
static UINT streamQp(bool highFidelity, unsigned detail) {
    return highFidelity ? (detail == 3 ? 13 : 16) : 19;
}

static int videoProof(Dlss& dlss, const OutputProfile& profile, const wchar_t* inputPath, const wchar_t* outputPath,
    unsigned fps, bool temporal, UINT keyInterval, unsigned detail) {
    if (fps != 30 && fps != 60) throw std::runtime_error("Proof input must have a 30 or 60 FPS cadence");
    std::ifstream input(inputPath, std::ios::binary);
    std::ofstream output(outputPath, std::ios::binary);
    if (!input || !output) throw std::runtime_error("Cannot open proof input or output");
    std::vector<char> source(defaultYuvBytes);
    std::string result(keyInterval ? 0 : profile.nv12Bytes(), '\0');
    unsigned frames = 0, reused = 0;
    double total = 0;
    while (input.read(source.data(), source.size())) {
        const FrameTime time{0, frames * 1000000ull / fps};
        const auto start = Clock::now();
        const bool retained = dlss.renderVideo(source.data(), false, false, false, temporal ? &time : nullptr, detail == 3);
        if (detail) dlss.applyDetail(detail);
        if (keyInterval) {
            const UINT qp = streamQp(keyInterval > 1 && fps <= 30, detail);
            if (!dlss.encodeVideo(result, keyInterval, frames % keyInterval == 0 || (temporal && !retained), nullptr, qp)) {
                throw std::runtime_error("Hardware bitstream unavailable");
            }
        } else {
            dlss.readVideo(result.data());
        }
        // Exclude shader compilation and encoder initialization from the steady-state rate.
        if (frames >= 5) total += elapsed(start);
        if (!output.write(result.data(), result.size())) throw std::runtime_error("Proof output write failed");
        reused += retained;
        ++frames;
    }
    if (!input.eof() || input.gcount() || !frames) throw std::runtime_error("Expected complete 1080p I420 input frames");
    output.flush();
    if (!output) throw std::runtime_error("Proof output flush failed");
    std::fprintf(stderr, "Result: %u DLSS frames, %u reused history, %u reset\n", frames, reused, frames - reused);
    if (total > 0) std::fprintf(stderr, "Steady state: %.2f ms/frame, %.1f FPS (%s, no file I/O)\n",
        total / (frames - 5), 1000 * (frames - 5) / total, keyInterval ? "DLSS + NVENC" : "DLSS + NV12 readback");
    return 0;
}

static bool unsignedParam(const httplib::Request& request, const char* name, uint64_t& result) {
    const auto text = request.get_param_value(name);
    const auto end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, result);
    return parsed.ec == std::errc{} && parsed.ptr == end;
}

static void nativeMessage(const std::string& json) {
    const auto length = static_cast<uint32_t>(json.size());
    if (std::fwrite(&length, sizeof(length), 1, stdout) != 1 ||
        std::fwrite(json.data(), 1, json.size(), stdout) != json.size() ||
        std::fflush(stdout) != 0) throw std::runtime_error("Native Messaging output closed");
}

static bool validOrigin(std::string_view origin) {
    constexpr std::string_view prefix = "chrome-extension://";
    if (!origin.starts_with(prefix) || origin.size() != prefix.size() + 32) return false;
    return std::ranges::all_of(origin.substr(prefix.size()), [](char ch) { return ch >= 'a' && ch <= 'p'; });
}

static std::string sessionToken() {
    std::array<unsigned char, 32> bytes{};
    if (BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()),
        BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) throw std::runtime_error("BCryptGenRandom failed");
    std::string token;
    constexpr char hex[] = "0123456789abcdef";
    for (const auto byte : bytes) {
        token.push_back(hex[byte >> 4]);
        token.push_back(hex[byte & 15]);
    }
    return token;
}

static bool matchesSecret(std::string_view supplied, std::string_view expected) {
    if (supplied.size() != expected.size()) return false;
    unsigned difference = 0;
    for (size_t i = 0; i < supplied.size(); ++i) difference |= supplied[i] ^ expected[i];
    return difference == 0;
}

// Several loopback uploads may finish during one GPU evaluation. Admit the
// oldest waiting capture first so a newer request cannot invalidate its history.
class FrameQueue {
public:
    bool acquire(uint64_t id) {
        std::unique_lock lock(mutex);
        const auto entry = waiting.insert(id);
        const bool granted = available.wait_for(lock, std::chrono::milliseconds(35),
            [&] { return !busy && waiting.begin() == entry; });
        waiting.erase(entry);
        if (granted) busy = true;
        else available.notify_all();
        return granted;
    }

    void unlock() {
        {
            std::lock_guard lock(mutex);
            busy = false;
        }
        available.notify_all();
    }

private:
    std::mutex mutex;
    std::condition_variable available;
    std::multiset<uint64_t> waiting;
    bool busy = false;
};

static int serve(std::string origin, const std::filesystem::path& runtime, const std::filesystem::path& data) {
    if (origin.ends_with('/')) origin.pop_back();
    if (!validOrigin(origin)) throw std::runtime_error("Expected a Chrome extension origin");
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);

    const auto lock = CreateMutexW(nullptr, FALSE, L"Local\\DLSSForYouTube.NGX");
    if (!lock) throw std::runtime_error("Cannot create native session mutex");
    const auto status = GetLastError();
    const auto closeHandle = [](void* handle) { CloseHandle(handle); };
    const std::unique_ptr<void, decltype(closeHandle)> session(lock, closeHandle);
    if (status == ERROR_ALREADY_EXISTS) {
        nativeMessage(R"({"error":"Another browser session owns the DLSS helper"})");
        return 1;
    }

    const std::string authorization = "Bearer " + sessionToken();
    std::unique_ptr<Dlss> dlss;
    const OutputProfile* currentProfile = nullptr;
    UINT currentWidth = 0, currentHeight = 0;
    bool configured = false;
    std::string backendError;
    FrameQueue evaluation;
    uint64_t lastFrameId = 0;
    uint64_t lastEncodedId = 0, lastStreamEpoch = 0;
    bool lastUsedTemporal = false;
    unsigned lastUsedDetail = 0;
    auto currentPreset = NVSDK_NGX_DLSS_Hint_Render_Preset_Default;
    httplib::Server server;
    server.new_task_queue = [] { return new httplib::ThreadPool(8, 4); };
    server.set_tcp_nodelay(true);
    server.set_keep_alive_max_count(300);
    server.set_keep_alive_timeout(2);
    server.set_read_timeout(2);
    server.set_write_timeout(2);
    server.set_payload_max_length(maxInputBytes);
    const int port = server.bind_to_any_port("127.0.0.1");
    if (port <= 0) throw std::runtime_error("Cannot bind authenticated loopback transport");

    const auto host = "127.0.0.1:" + std::to_string(port);
    const auto allowedOrigin = [&](const httplib::Request& request) {
        return request.get_header_value("Host") == host && request.get_header_value("Origin") == origin;
    };
    const auto headers = [&](httplib::Response& response) {
        response.set_header("Access-Control-Allow-Origin", origin);
        response.set_header("Vary", "Origin");
        response.set_header("Cache-Control", "no-store");
        response.set_header("Access-Control-Expose-Headers", "Server-Timing, X-DLSS-History, X-DLSS-Reference, X-DLSS-Detail, X-DLSS-Drop, X-DLSS-QP, X-DLSS-Preset");
    };
    server.Options("/frame", [&](const httplib::Request& request, httplib::Response& response) {
        if (!allowedOrigin(request)) { response.status = 403; return; }
        headers(response);
        response.set_header("Access-Control-Allow-Methods", "POST");
        response.set_header("Access-Control-Allow-Headers", "authorization, content-type");
        response.set_header("Access-Control-Max-Age", "300");
        response.status = 204;
    });
    server.Post("/frame", [&](const httplib::Request& request, httplib::Response& response,
            const httplib::ContentReader& readBody) {
        // Drain even rejected requests so keep-alive connections remain on a frame boundary.
        // Each worker reuses its upload allocation across requests.
        thread_local std::string pixels;
        pixels.clear();
        if (!readBody([&](const char* chunk, size_t size) {
            if (size > maxInputBytes - pixels.size()) return false;
            pixels.append(chunk, size);
            return true;
        })) return;
        if (!allowedOrigin(request)) { response.status = 403; return; }
        headers(response);
        if (!matchesSecret(request.get_header_value("Authorization"), authorization)) {
            response.status = 401;
            return;
        }
        const auto layout = request.get_param_value("layout");
        const auto matrix = request.get_param_value("matrix");
        const auto range = request.get_param_value("range");
        const auto packing = request.get_param_value("packing");
        const bool interframe = packing == "avc-p";
        const auto* profile = outputProfile(request.get_param_value("output"));
        const bool temporal = request.get_param_value("temporal") == "1";
        const auto detailParam = request.get_param_value("detail");
        const unsigned detail = detailParam == "3" ? 3 : detailParam == "2" ? 2 : detailParam == "1" ? 1 : 0;
        const auto model = request.get_param_value("model");
        uint64_t frameId = 0, streamEpoch = 0;
        FrameTime time{};
        uint64_t width = defaultWidth, height = defaultHeight;
        const bool hasSize = request.has_param("width") || request.has_param("height");
        if ((hasSize && (!unsignedParam(request, "width", width) || !unsignedParam(request, "height", height))) ||
            !supportedInput(width, height) || pixels.size() != width * height * 3 / 2 ||
            (profile && height >= profile->height) || request.get_header_value("Content-Type") != "application/octet-stream" ||
            (layout != "i420" && layout != "nv12") || (matrix != "709" && matrix != "601") ||
            (range != "full" && range != "limited") || !profile ||
            (!detailParam.empty() && detail == 0) ||
            (!model.empty() && model != "4.5") ||
            (request.has_param("id") && (!unsignedParam(request, "id", frameId) || !frameId)) ||
            (interframe && (!frameId || !unsignedParam(request, "epoch", streamEpoch))) ||
            (temporal && (!frameId || !unsignedParam(request, "generation", time.generation) ||
                !unsignedParam(request, "time", time.microseconds)))) {
            response.status = 400;
            return;
        }
        const auto preset = model.empty() ? NVSDK_NGX_DLSS_Hint_Render_Preset_Default :
            height * 5 <= profile->height * 2 ? NVSDK_NGX_DLSS_Hint_Render_Preset_L : NVSDK_NGX_DLSS_Hint_Render_Preset_M;
        const auto queued = Clock::now();
        if (!evaluation.acquire(frameId)) {
            response.set_header("X-DLSS-Drop", "busy");
            response.status = 429;
            return;
        }
        std::unique_lock gate(evaluation, std::adopt_lock);
        // Concurrent HTTP uploads can reach the GPU out of capture order.
        if (frameId && frameId <= lastFrameId && (interframe || temporal || lastUsedTemporal ||
            detail != lastUsedDetail || profile != currentProfile || preset != currentPreset ||
            width != currentWidth || height != currentHeight)) {
            response.set_header("X-DLSS-Drop", "superseded");
            response.status = 429;
            return;
        }
        lastFrameId = std::max(frameId, lastFrameId);
        lastUsedTemporal = temporal;
        lastUsedDetail = detail;
        const auto start = Clock::now();
        bool encoded = false;
        std::future<Nvenc::Packet> pendingPacket;
        uint64_t reference = 0;
        bool idr = false;
        try {
            if (width != currentWidth || height != currentHeight) {
                dlss.reset();
                currentWidth = static_cast<UINT>(width);
                currentHeight = static_cast<UINT>(height);
                currentProfile = nullptr;
            }
            if (currentProfile != profile || currentPreset != preset) {
                currentPreset = preset;
                backendError.clear();
                currentProfile = profile;
                configured = false;
                lastEncodedId = 0;
            }
            if (!backendError.empty()) throw std::runtime_error(backendError);
            if (!dlss) {
                auto replacement = std::make_unique<Dlss>(currentWidth, currentHeight);
                replacement->initialize(runtime, data);
                dlss = std::move(replacement);
            }
            if (!configured) {
                dlss->configure(*profile, currentPreset);
                configured = true;
            }
            const bool reused = dlss->renderVideo(pixels.data(), layout == "nv12", range == "full", matrix == "601",
                temporal ? &time : nullptr, detail == 3);
            if (!model.empty()) response.set_header("X-DLSS-Preset", preset == NVSDK_NGX_DLSS_Hint_Render_Preset_L ? "L" : "M");
            if (temporal) response.set_header("X-DLSS-History", reused ? "reused" : "reset");
            if (detail) {
                dlss->applyDetail(detail);
                response.set_header("X-DLSS-Detail", std::to_string(detail));
            }
            if (interframe) {
                const bool restart = !lastEncodedId || streamEpoch != lastStreamEpoch || (temporal && !reused) ||
                    request.get_param_value("key") == "1";
                const UINT qp = streamQp(request.get_param_value("fidelity") == "high", detail);
                reference = lastEncodedId;
                encoded = dlss->encodeVideo(response.body, videoKeyInterval, restart, &idr, qp, &pendingPacket);
                if (encoded) {
                    response.set_header("X-DLSS-QP", std::to_string(qp));
                }
                lastEncodedId = encoded ? frameId : 0;
                lastStreamEpoch = streamEpoch;
            } else if (packing == "avc") {
                encoded = dlss->encodeVideo(response.body);
                lastEncodedId = 0;
            }
            if (!encoded) {
                response.body.resize(profile->nv12Bytes());
                dlss->readVideo(response.body.data());
            }
        } catch (const std::exception& error) {
            if (!temporal && !detail) backendError = error.what();
            std::fprintf(stderr, "%s\n", error.what());
            response.status = 503;
            response.set_content(error.what(), "text/plain");
            return;
        }
        const double submitMs = elapsed(start);
        gate.unlock();
        const bool asyncEncode = pendingPacket.valid();
        if (asyncEncode) {
            try {
                auto packet = pendingPacket.get();
                response.body = std::move(packet.bytes);
                idr = packet.idr;
            } catch (const std::exception& error) {
                // A missing encoded reference invalidates later P frames. The
                // client restarts the stream on an error rather than decoding them.
                std::fprintf(stderr, "%s\n", error.what());
                response.status = 503;
                response.set_content(error.what(), "text/plain");
                return;
            }
        }
        const double queueMs = std::chrono::duration<double, std::milli>(start - queued).count();
        response.set_header("Server-Timing", "dlss;dur=" + std::to_string(asyncEncode ? elapsed(start) : submitMs) +
            ", gpuqueue;dur=" + std::to_string(queueMs) + (asyncEncode ? ", nvenc-async" : ""));
        if (encoded) {
            if (interframe) response.set_header("X-DLSS-Reference", std::to_string(idr ? 0 : reference));
            response.set_header("Content-Type", "video/h264");
            return;
        }
        if (request.get_param_value("verify") == "1") {
            uint32_t checksum = 2166136261u;
            for (unsigned char byte : response.body) checksum = (checksum ^ byte) * 16777619u;
            response.set_header("X-Frame-Checksum", std::to_string(checksum));
        }
        if (packing == "lz4" || packing == "avc" || interframe) {
            // Only use a compressed block when it saves at least one eighth of the payload.
            const auto bytes = static_cast<int>(response.body.size());
            thread_local std::string compressed;
            compressed.resize(bytes - bytes / 8);
            const int written = LZ4_compress_fast(response.body.data(), compressed.data(),
                bytes, static_cast<int>(compressed.size()), 2);
            if (written > 0) {
                compressed.resize(written);
                response.body.swap(compressed);
                response.set_header("Content-Type", "application/vnd.dlss.nv12-lz4");
                return;
            }
        }
        response.set_header("Content-Type", "application/octet-stream");
    });

    std::thread listener([&] { server.listen_after_bind(); });
    try {
        server.wait_until_ready();
        nativeMessage("{\"port\":" + std::to_string(port) +
            ",\"token\":\"" + authorization.substr(7) +
            "\",\"inFlightLimit\":2,\"streamingInFlightLimit\":6,\"avc\":true,\"avcInter\":true,\"temporal\":true,\"detail\":true,"
            "\"strongDetail\":true,\"adaptiveDetail\":true,\"dlss45\":true,\"variableInput\":true}");
        // Chrome owns the control channel. Closing the Native Messaging port ends the session.
        (void)std::getc(stdin);
    } catch (...) {
        server.stop();
        listener.join();
        throw;
    }
    server.stop();
    listener.join();
    return 0;
}

int wmain(int argc, wchar_t** argv) {
    try {
        wchar_t module[MAX_PATH]{};
        const auto length = GetModuleFileNameW(nullptr, module, MAX_PATH);
        if (!length || length == MAX_PATH) throw std::runtime_error("Cannot resolve helper directory");
        const auto runtime = std::filesystem::path(module).parent_path();
        const auto data = std::filesystem::temp_directory_path() / L"DLSSForYouTube";
        if (argc >= 2 && std::wstring_view(argv[1]).starts_with(L"chrome-extension://")) {
            const std::wstring_view origin(argv[1]);
            std::string asciiOrigin;
            for (wchar_t ch : origin) {
                if (ch > 127) throw std::runtime_error("Invalid Chrome extension origin");
                asciiOrigin.push_back(static_cast<char>(ch));
            }
            return serve(std::move(asciiOrigin), runtime, data);
        }
        if (argc == 6 && std::wstring_view(argv[1]) == L"--stream-proof") {
            const std::wstring_view name(argv[4]);
            const auto* profile = name == L"1440p" ? &qhd : name == L"1800p" ? &intermediate :
                name == L"2160p" ? &uhd : nullptr;
            if (!profile) throw std::runtime_error("Unknown DLSS output resolution");
            Dlss dlss;
            dlss.initialize(runtime, data);
            dlss.configure(*profile);
            return streamProof(dlss, argv[2], argv[3], std::stoi(argv[5]));
        }
        if ((argc == 8 || argc == 9) && std::wstring_view(argv[1]) == L"--video-proof") {
            const std::wstring_view name(argv[4]), mode(argv[6]), format(argv[7]);
            const auto split = mode.find(L'-');
            const auto historyMode = mode.substr(0, split);
            const auto suffix = mode.substr(historyMode.size());
            const unsigned detail = suffix == L"-adaptive" ? 3 : suffix == L"-detail-strong" ? 2 : suffix == L"-detail" ? 1 : 0;
            const std::wstring_view presetName = argc == 9 ? argv[8] : L"auto";
            const auto* profile = name == L"1440p" ? &qhd : name == L"1800p" ? &intermediate :
                name == L"2160p" ? &uhd : nullptr;
            if (!profile || (!suffix.empty() && !detail) || (historyMode != L"frame" && historyMode != L"temporal") ||
                (format != L"nv12" && format != L"avc" && format != L"avc-p") ||
                (presetName != L"auto" && presetName != L"J" && presetName != L"K" && presetName != L"M")) {
                throw std::runtime_error("Usage: --video-proof input.i420 output 1440p|1800p|2160p 30|60 frame|temporal [-adaptive, -detail or -detail-strong suffix] nv12|avc|avc-p [auto|J|K|M]");
            }
            const auto preset = presetName == L"J" ? NVSDK_NGX_DLSS_Hint_Render_Preset_J :
                presetName == L"K" ? NVSDK_NGX_DLSS_Hint_Render_Preset_K :
                presetName == L"M" ? NVSDK_NGX_DLSS_Hint_Render_Preset_M : NVSDK_NGX_DLSS_Hint_Render_Preset_Default;
            Dlss dlss;
            dlss.initialize(runtime, data);
            dlss.configure(*profile, preset);
            return videoProof(dlss, *profile, argv[2], argv[3], std::stoul(argv[5]), historyMode == L"temporal",
                format == L"avc-p" ? videoKeyInterval : format == L"avc" ? 1 : 0, detail);
        }
        if ((argc != 4 && argc != 5) || std::wstring_view(argv[1]) != L"--proof") {
            throw std::runtime_error("Usage: dlss-host.exe --proof input-1080p.rgba output.rgba [1440p|1800p|2160p]");
        }
        const auto name = argc == 5 ? std::wstring_view(argv[4]) : L"2160p";
        const auto* profile = name == L"1440p" ? &qhd : name == L"1800p" ? &intermediate :
            name == L"2160p" ? &uhd : nullptr;
        if (!profile) throw std::runtime_error("Unknown DLSS output resolution");
        Dlss dlss;
        dlss.initialize(runtime, data);
        dlss.configure(*profile);
        return proof(dlss, *profile, argv[2], argv[3]);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
