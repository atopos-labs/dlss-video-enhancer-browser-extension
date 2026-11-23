#pragma once
#include <nvEncodeAPI.h>
#include <bit>
#include <stdexcept>
#include <string>

class Nvenc {
public:
    Nvenc() = default;
    Nvenc(const Nvenc&) = delete;
    Nvenc& operator=(const Nvenc&) = delete;

    ~Nvenc() {
        if (input) api.nvEncUnregisterResource(session, input);
        if (bitstream) api.nvEncDestroyBitstreamBuffer(session, bitstream);
        if (session) api.nvEncDestroyEncoder(session);
        if (library) FreeLibrary(library);
    }

    void initialize(ID3D11Device* device, ID3D11Texture2D* texture, UINT width, UINT height, UINT keyInterval, UINT qp) {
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
        init.encodeConfig = &config;
        check(api.nvEncInitializeEncoder(session, &init), "initialize H.264");

        NV_ENC_REGISTER_RESOURCE resource{};
        resource.version = NV_ENC_REGISTER_RESOURCE_VER;
        resource.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        resource.resourceToRegister = texture;
        resource.width = width;
        resource.height = height;
        resource.bufferFormat = NV_ENC_BUFFER_FORMAT_ABGR;
        check(api.nvEncRegisterResource(session, &resource), "register DLSS texture");
        input = resource.registeredResource;
        NV_ENC_CREATE_BITSTREAM_BUFFER output{};
        output.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        check(api.nvEncCreateBitstreamBuffer(session, &output), "create bitstream buffer");
        bitstream = output.bitstreamBuffer;
    }

    bool encode(UINT width, UINT height, std::string& output, bool forceKey) {
        NV_ENC_MAP_INPUT_RESOURCE map{};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = input;
        check(api.nvEncMapInputResource(session, &map), "map DLSS texture");
        bool key = false;
        try {
            NV_ENC_PIC_PARAMS picture{};
            picture.version = NV_ENC_PIC_PARAMS_VER;
            picture.inputBuffer = map.mappedResource;
            picture.bufferFmt = map.mappedBufferFmt;
            picture.inputWidth = width;
            picture.inputHeight = height;
            picture.outputBitstream = bitstream;
            picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
            if (forceKey) picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
            check(api.nvEncEncodePicture(session, &picture), "encode DLSS frame");

            NV_ENC_LOCK_BITSTREAM locked{};
            locked.version = NV_ENC_LOCK_BITSTREAM_VER;
            locked.outputBitstream = bitstream;
            check(api.nvEncLockBitstream(session, &locked), "read encoded frame");
            key = locked.pictureType == NV_ENC_PIC_TYPE_IDR;
            try {
                output.assign(static_cast<const char*>(locked.bitstreamBufferPtr), locked.bitstreamSizeInBytes);
            } catch (...) {
                api.nvEncUnlockBitstream(session, bitstream);
                throw;
            }
            api.nvEncUnlockBitstream(session, bitstream);
        } catch (...) {
            api.nvEncUnmapInputResource(session, map.mappedResource);
            throw;
        }
        api.nvEncUnmapInputResource(session, map.mappedResource);
        return key;
    }

private:
    static void check(NVENCSTATUS status, const char* action) {
        if (status != NV_ENC_SUCCESS) {
            throw std::runtime_error(std::string("NVENC ") + action + " failed (" + std::to_string(status) + ")");
        }
    }

    HMODULE library = nullptr;
    NV_ENCODE_API_FUNCTION_LIST api{};
    void* session = nullptr;
    NV_ENC_REGISTERED_PTR input = nullptr;
    NV_ENC_OUTPUT_PTR bitstream = nullptr;
};
