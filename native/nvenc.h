#pragma once
#include <nvEncodeAPI.h>
#include <d3d11_4.h>
#include <wrl/client.h>
#include <array>
#include <bit>
#include <condition_variable>
#include <future>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>

class Nvenc {
public:
    struct Packet {
        std::string bytes;
        bool idr = false;
    };

    Nvenc() = default;
    Nvenc(const Nvenc&) = delete;
    Nvenc& operator=(const Nvenc&) = delete;

    ~Nvenc() {
        if (worker.joinable()) {
            {
                std::lock_guard lock(mutex);
                stopping = true;
            }
            changed.notify_one();
            worker.join();
        }
        for (auto& slot : slots) {
            if (slot.registeredEvent) {
                NV_ENC_EVENT_PARAMS event{NV_ENC_EVENT_PARAMS_VER};
                event.completionEvent = slot.event;
                api.nvEncUnregisterAsyncEvent(session, &event);
            }
            if (slot.event) CloseHandle(slot.event);
            if (slot.input) api.nvEncUnregisterResource(session, slot.input);
            if (slot.bitstream) api.nvEncDestroyBitstreamBuffer(session, slot.bitstream);
        }
        if (session) api.nvEncDestroyEncoder(session);
        if (library) FreeLibrary(library);
    }

    void initialize(ID3D11Device* device, ID3D11Texture2D* texture, UINT width, UINT height, UINT keyInterval, UINT qp,
        bool requestAsync = false) {
        library = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!library) throw std::runtime_error("NVENC driver library unavailable");
        using CreateInstance = NVENCSTATUS(NVENCAPI*)(NV_ENCODE_API_FUNCTION_LIST*);
        const auto symbol = GetProcAddress(library, "NvEncodeAPICreateInstance");
        if (!symbol) throw std::runtime_error("NVENC API unavailable");
        api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        check(std::bit_cast<CreateInstance>(symbol)(&api), "load API");

        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open{};
        open.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        open.device = device;
        open.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        open.apiVersion = NVENCAPI_VERSION;
        check(api.nvEncOpenEncodeSessionEx(&open, &session), "open D3D11 session");
        if (requestAsync) {
            NV_ENC_CAPS_PARAM caps{NV_ENC_CAPS_PARAM_VER};
            caps.capsToQuery = NV_ENC_CAPS_ASYNC_ENCODE_SUPPORT;
            int supported = 0;
            asynchronous = api.nvEncGetEncodeCaps(session, NV_ENC_CODEC_H264_GUID, &caps, &supported) == NV_ENC_SUCCESS
                && supported != 0;
            if (asynchronous) {
                // NVENC's completion calls can access the same Direct3D device
                // as the producer. Protect its immediate context before sharing it.
                Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
                Microsoft::WRL::ComPtr<ID3D11Multithread> multithread;
                device->GetImmediateContext(&context);
                asynchronous = SUCCEEDED(context.As(&multithread));
                if (asynchronous) multithread->SetMultithreadProtected(TRUE);
            }
        }

        NV_ENC_PRESET_CONFIG preset{};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        check(api.nvEncGetEncodePresetConfigEx(session, NV_ENC_CODEC_H264_GUID, NV_ENC_PRESET_P1_GUID,
            NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY, &preset), "get low-latency preset");
        auto& config = preset.presetCfg;
        config.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
        config.gopLength = keyInterval;
        config.frameIntervalP = 1;
        config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
        config.rcParams.constQP = {qp, qp, qp};
        config.rcParams.enableLookahead = 0;
        config.rcParams.zeroReorderDelay = keyInterval > 1;
        config.rcParams.multiPass = NV_ENC_MULTI_PASS_DISABLED;
        auto& h264 = config.encodeCodecConfig.h264Config;
        h264.level = NV_ENC_LEVEL_H264_52;
        h264.idrPeriod = keyInterval;
        h264.repeatSPSPPS = 1;
        h264.maxNumRefFrames = 1;
        auto& vui = h264.h264VUIParameters;
        vui.videoSignalTypePresentFlag = 1;
        vui.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
        vui.videoFullRangeFlag = 0;
        vui.colourDescriptionPresentFlag = 1;
        vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
        vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
        vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
        vui.bitstreamRestrictionFlag = 1;

        NV_ENC_INITIALIZE_PARAMS init{};
        init.version = NV_ENC_INITIALIZE_PARAMS_VER;
        init.encodeGUID = NV_ENC_CODEC_H264_GUID;
        init.presetGUID = NV_ENC_PRESET_P1_GUID;
        init.tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
        init.encodeWidth = init.darWidth = width;
        init.encodeHeight = init.darHeight = height;
        init.frameRateNum = 60;
        init.frameRateDen = 1;
        init.enablePTD = 1;
        init.enableEncodeAsync = asynchronous;
        init.encodeConfig = &config;
        check(api.nvEncInitializeEncoder(session, &init), "initialize H.264");

        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        const size_t count = asynchronous ? slots.size() : 1;
        for (size_t i = 0; i < count; ++i) {
            auto& slot = slots[i];
            slot.texture = texture;
            if (asynchronous) {
                if (FAILED(device->CreateTexture2D(&desc, nullptr, slot.texture.ReleaseAndGetAddressOf()))) {
                    throw std::runtime_error("NVENC could not allocate a queued input texture");
                }
                slot.event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
                if (!slot.event) throw std::runtime_error("NVENC could not create a completion event");
                NV_ENC_EVENT_PARAMS event{NV_ENC_EVENT_PARAMS_VER};
                event.completionEvent = slot.event;
                check(api.nvEncRegisterAsyncEvent(session, &event), "register completion event");
                slot.registeredEvent = true;
            }
            registerBuffers(slot, width, height);
        }
        if (asynchronous) worker = std::thread([this] { collectPackets(); });
    }

    bool isAsync() const { return asynchronous; }

    bool encode(UINT width, UINT height, std::string& output, bool forceKey) {
        auto& slot = slots.front();
        submitPicture(slot, width, height, forceKey);
        auto packet = readPacket(slot);
        output = std::move(packet.bytes);
        return packet.idr;
    }

    std::future<Packet> enqueue(ID3D11DeviceContext* context, ID3D11Texture2D* texture,
        UINT width, UINT height, bool forceKey) {
        // Submission is serialized by the caller. Only the completion thread
        // relinquishes slots, after NVENC has finished reading their textures.
        std::unique_lock lock(mutex);
        changed.wait(lock, [this] { return failure || submitted - collected < slots.size(); });
        if (failure) std::rethrow_exception(failure);
        auto& slot = slots[submitted % slots.size()];
        lock.unlock();

        slot.packet = std::promise<Packet>();
        auto result = slot.packet.get_future();
        context->CopyResource(slot.texture.Get(), texture);
        submitPicture(slot, width, height, forceKey);

        lock.lock();
        ++submitted;
        lock.unlock();
        changed.notify_all();
        return result;
    }

private:
    struct Slot {
        Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
        NV_ENC_REGISTERED_PTR input = nullptr;
        NV_ENC_OUTPUT_PTR bitstream = nullptr;
        NV_ENC_INPUT_PTR mapped = nullptr;
        HANDLE event = nullptr;
        bool registeredEvent = false;
        std::promise<Packet> packet;
    };

    void registerBuffers(Slot& slot, UINT width, UINT height) {
        NV_ENC_REGISTER_RESOURCE resource{};
        resource.version = NV_ENC_REGISTER_RESOURCE_VER;
        resource.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        resource.resourceToRegister = slot.texture.Get();
        resource.width = width;
        resource.height = height;
        resource.bufferFormat = NV_ENC_BUFFER_FORMAT_ABGR;
        check(api.nvEncRegisterResource(session, &resource), "register DLSS texture");
        slot.input = resource.registeredResource;
        NV_ENC_CREATE_BITSTREAM_BUFFER output{};
        output.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        check(api.nvEncCreateBitstreamBuffer(session, &output), "create bitstream buffer");
        slot.bitstream = output.bitstreamBuffer;
    }

    void submitPicture(Slot& slot, UINT width, UINT height, bool forceKey) {
        NV_ENC_MAP_INPUT_RESOURCE map{};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = slot.input;
        check(api.nvEncMapInputResource(session, &map), "map DLSS texture");
        slot.mapped = map.mappedResource;
        try {
            NV_ENC_PIC_PARAMS picture{};
            picture.version = NV_ENC_PIC_PARAMS_VER;
            picture.inputBuffer = map.mappedResource;
            picture.bufferFmt = map.mappedBufferFmt;
            picture.inputWidth = width;
            picture.inputHeight = height;
            picture.outputBitstream = slot.bitstream;
            picture.completionEvent = slot.event;
            picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
            if (forceKey) picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
            check(api.nvEncEncodePicture(session, &picture), "encode DLSS frame");
        } catch (...) {
            api.nvEncUnmapInputResource(session, slot.mapped);
            throw;
        }
    }

    Packet readPacket(Slot& slot) {
        Packet packet;
        try {
            if (slot.event && WaitForSingleObject(slot.event, INFINITE) != WAIT_OBJECT_0) {
                throw std::runtime_error("NVENC asynchronous completion wait failed");
            }
            NV_ENC_LOCK_BITSTREAM locked{};
            locked.version = NV_ENC_LOCK_BITSTREAM_VER;
            locked.outputBitstream = slot.bitstream;
            locked.doNotWait = slot.event != nullptr;
            check(api.nvEncLockBitstream(session, &locked), "read encoded frame");
            packet.idr = locked.pictureType == NV_ENC_PIC_TYPE_IDR;
            try {
                packet.bytes.assign(static_cast<const char*>(locked.bitstreamBufferPtr), locked.bitstreamSizeInBytes);
            } catch (...) {
                api.nvEncUnlockBitstream(session, slot.bitstream);
                throw;
            }
            api.nvEncUnlockBitstream(session, slot.bitstream);
        } catch (...) {
            api.nvEncUnmapInputResource(session, slot.mapped);
            throw;
        }
        api.nvEncUnmapInputResource(session, slot.mapped);
        return packet;
    }

    void collectPackets() {
        std::unique_lock lock(mutex);
        while (true) {
            changed.wait(lock, [this] { return stopping || collected < submitted; });
            if (collected == submitted) return;
            auto& slot = slots[collected % slots.size()];
            lock.unlock();
            Packet packet;
            std::exception_ptr error;
            try {
                packet = readPacket(slot);
            } catch (...) {
                error = std::current_exception();
            }
            lock.lock();
            if (error && !failure) failure = error;
            if (failure) slot.packet.set_exception(failure);
            else slot.packet.set_value(std::move(packet));
            ++collected;
            changed.notify_all();
        }
    }

    static void check(NVENCSTATUS status, const char* action) {
        if (status != NV_ENC_SUCCESS) {
            throw std::runtime_error(std::string("NVENC ") + action + " failed (" + std::to_string(status) + ")");
        }
    }

    HMODULE library = nullptr;
    NV_ENCODE_API_FUNCTION_LIST api{};
    void* session = nullptr;
    bool asynchronous = false;
    std::array<Slot, 4> slots;
    std::mutex mutex;
    std::condition_variable changed;
    size_t submitted = 0, collected = 0;
    bool stopping = false;
    std::exception_ptr failure;
    std::thread worker;
};
