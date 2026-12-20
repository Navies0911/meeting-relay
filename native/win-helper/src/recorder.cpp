#include "recorder.h"
#include "resampler.h"
#include "util.h"
#include "wav_writer.h"

#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <avrt.h>
#include <mmdeviceapi.h>

#include <atomic>
#include <cmath>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace mr {

namespace {

class MmThreadGuard {
public:
    explicit MmThreadGuard(const wchar_t* taskName) {
        DWORD taskIndex = 0;
        handle_ = AvSetMmThreadCharacteristicsW(taskName, &taskIndex);
    }
    ~MmThreadGuard() {
        if (handle_) {
            AvRevertMmThreadCharacteristics(handle_);
        }
    }
    MmThreadGuard(const MmThreadGuard&) = delete;
    MmThreadGuard& operator=(const MmThreadGuard&) = delete;

private:
    HANDLE handle_ = nullptr;
};

// Agile COM completion handler for ActivateAudioInterfaceAsync (Windows 11 Process Loopback).
class ProcessLoopbackActivator final
    : public IActivateAudioInterfaceCompletionHandler,
      public IAgileObject {
public:
    ProcessLoopbackActivator()
        : doneEvent_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}

    IFACEMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        *ppv = nullptr;
        if (riid == __uuidof(IUnknown) ||
            riid == __uuidof(IActivateAudioInterfaceCompletionHandler)) {
            *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == __uuidof(IAgileObject)) {
            *ppv = static_cast<IAgileObject*>(this);
            AddRef();
            return S_OK;
        }
        return E_NOINTERFACE;
    }

    IFACEMETHODIMP_(ULONG) AddRef() override {
        return static_cast<ULONG>(refCount_.fetch_add(1, std::memory_order_relaxed) + 1);
    }

    IFACEMETHODIMP_(ULONG) Release() override {
        ULONG remaining = static_cast<ULONG>(refCount_.fetch_sub(1, std::memory_order_acq_rel) - 1);
        if (remaining == 0) {
            delete this;
        }
        return remaining;
    }

    IFACEMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
        if (!operation) {
            resultHr_ = E_INVALIDARG;
        } else {
            HRESULT hrActivate = E_FAIL;
            ComPtr<IUnknown> unk;
            HRESULT hr = operation->GetActivateResult(&hrActivate, unk.put());
            if (SUCCEEDED(hr) && SUCCEEDED(hrActivate) && unk) {
                resultHr_ = unk->QueryInterface(__uuidof(IAudioClient), client_.putVoid());
            } else {
                resultHr_ = FAILED(hr) ? hr : hrActivate;
            }
        }
        if (doneEvent_.valid()) {
            SetEvent(doneEvent_.get());
        }
        return S_OK;
    }

    bool wait(DWORD timeoutMs) const {
        return doneEvent_.valid() && WaitForSingleObject(doneEvent_.get(), timeoutMs) == WAIT_OBJECT_0;
    }

    HRESULT resultHr() const { return resultHr_; }
    ComPtr<IAudioClient> takeClient() { return std::move(client_); }

private:
    ~ProcessLoopbackActivator() = default;

    std::atomic<long> refCount_{1};
    HandleGuard doneEvent_;
    HRESULT resultHr_ = E_FAIL;
    ComPtr<IAudioClient> client_;
};

bool isProcessAlive(DWORD pid) {
    if (pid == 0) return false;
    HandleGuard h(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    if (!h.valid()) {
        return GetLastError() == ERROR_ACCESS_DENIED;
    }
    DWORD exitCode = 0;
    if (GetExitCodeProcess(h.get(), &exitCode)) {
        return exitCode == STILL_ACTIVE;
    }
    return false;
}

struct OpenedCaptureStream {
    ComPtr<IAudioClient> audioClient;
    ComPtr<IAudioCaptureClient> captureClient;
    HandleGuard sampleReadyEvent;
    InputAudioFormat inputFormat;
    bool eventDriven = false;
    bool isProcessLoopback = false;
};

WAVEFORMATEX makePcm16StereoFormat(uint32_t sampleRate) {
    WAVEFORMATEX wfx{};
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = 2;
    wfx.nSamplesPerSec = sampleRate;
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = static_cast<WORD>(wfx.nChannels * (wfx.wBitsPerSample / 8));
    wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;
    wfx.cbSize = 0;
    return wfx;
}

bool openProcessLoopbackStream(DWORD targetPid, OpenedCaptureStream& out, std::string& errorOut) {
    if (!isProcessAlive(targetPid)) {
        errorOut = "Target PID " + std::to_string(targetPid) + " is not running";
        return false;
    }

    AUDIOCLIENT_ACTIVATION_PARAMS activationParams{};
    activationParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    activationParams.ProcessLoopbackParams.TargetProcessId = targetPid;
    activationParams.ProcessLoopbackParams.ProcessLoopbackMode =
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

    PROPVARIANT activateProp{};
    activateProp.vt = VT_BLOB;
    activateProp.blob.cbSize = sizeof(activationParams);
    activateProp.blob.pBlobData = reinterpret_cast<BYTE*>(&activationParams);

    ComPtr<ProcessLoopbackActivator> handler;
    handler.attach(new ProcessLoopbackActivator());

    ComPtr<IActivateAudioInterfaceAsyncOperation> asyncOp;
    HRESULT hr = ActivateAudioInterfaceAsync(
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        __uuidof(IAudioClient),
        &activateProp,
        handler.get(),
        asyncOp.put());
    if (FAILED(hr)) {
        errorOut = "ActivateAudioInterfaceAsync failed: " + formatHResult(hr);
        return false;
    }

    if (!handler->wait(5000)) {
        errorOut = "ActivateAudioInterfaceAsync timed out waiting for completion";
        return false;
    }

    if (FAILED(handler->resultHr())) {
        errorOut = "Process loopback activation result failed: " + formatHResult(handler->resultHr());
        return false;
    }

    ComPtr<IAudioClient> client = handler->takeClient();
    if (!client) {
        errorOut = "Process loopback returned null IAudioClient";
        return false;
    }

    // Process loopback does not support GetMixFormat(); initialize with explicit PCM16 stereo.
    // Try 48 kHz first (exact 3:1 integer downsample to 16 kHz), then fall back to 44.1 kHz.
    WAVEFORMATEX wfx = makePcm16StereoFormat(48000);
    const DWORD streamFlags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
    hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, streamFlags, 0, 0, &wfx, nullptr);
    if (FAILED(hr)) {
        wfx = makePcm16StereoFormat(44100);
        hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, streamFlags, 0, 0, &wfx, nullptr);
    }
    if (FAILED(hr)) {
        errorOut = "Process loopback IAudioClient::Initialize failed: " + formatHResult(hr);
        return false;
    }

    HandleGuard readyEvent(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!readyEvent.valid()) {
        errorOut = "CreateEventW failed for process loopback";
        return false;
    }

    hr = client->SetEventHandle(readyEvent.get());
    if (FAILED(hr)) {
        errorOut = "Process loopback SetEventHandle failed: " + formatHResult(hr);
        return false;
    }

    ComPtr<IAudioCaptureClient> captureClient;
    hr = client->GetService(__uuidof(IAudioCaptureClient), captureClient.putVoid());
    if (FAILED(hr) || !captureClient) {
        errorOut = "Process loopback GetService(IAudioCaptureClient) failed: " + formatHResult(hr);
        return false;
    }

    InputAudioFormat parsed = parseWaveFormat(&wfx);
    if (!parsed.valid()) {
        errorOut = "Unsupported process loopback format";
        return false;
    }

    out.audioClient = std::move(client);
    out.captureClient = std::move(captureClient);
    out.sampleReadyEvent = std::move(readyEvent);
    out.inputFormat = parsed;
    out.eventDriven = true;
    out.isProcessLoopback = true;
    return true;
}

bool openWholeOutputLoopbackStream(
    IMMDeviceEnumerator* enumerator,
    OpenedCaptureStream& out,
    std::string& errorOut) {
    ComPtr<IMMDevice> device;
    HRESULT hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, device.put());
    if (FAILED(hr) || !device) {
        hr = enumerator->GetDefaultAudioEndpoint(eRender, eCommunications, device.put());
    }
    if (FAILED(hr) || !device) {
        errorOut = "No default audio render endpoint available: " + formatHResult(hr);
        return false;
    }

    ComPtr<IAudioClient> client;
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, client.putVoid());
    if (FAILED(hr) || !client) {
        errorOut = "Render endpoint Activate(IAudioClient) failed: " + formatHResult(hr);
        return false;
    }

    CoTaskMemPtr<WAVEFORMATEX> mixFormat;
    hr = client->GetMixFormat(mixFormat.put());
    if (FAILED(hr) || !mixFormat) {
        errorOut = "Render endpoint GetMixFormat failed: " + formatHResult(hr);
        return false;
    }

    InputAudioFormat parsed = parseWaveFormat(mixFormat.get());
    if (!parsed.valid()) {
        errorOut = "Unsupported render endpoint mix format";
        return false;
    }

    // Whole-output WASAPI loopback uses polling (EVENTCALLBACK is not supported on physical render loopback).
    constexpr REFERENCE_TIME kBufferDuration = 1000000;  // 100 ms
    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK,
        kBufferDuration,
        0,
        mixFormat.get(),
        nullptr);
    if (FAILED(hr)) {
        errorOut = "Whole-output loopback Initialize failed: " + formatHResult(hr);
        return false;
    }

    ComPtr<IAudioCaptureClient> captureClient;
    hr = client->GetService(__uuidof(IAudioCaptureClient), captureClient.putVoid());
    if (FAILED(hr) || !captureClient) {
        errorOut = "Whole-output loopback GetService(IAudioCaptureClient) failed: " + formatHResult(hr);
        return false;
    }

    out.audioClient = std::move(client);
    out.captureClient = std::move(captureClient);
    out.sampleReadyEvent.reset();
    out.inputFormat = parsed;
    out.eventDriven = false;
    out.isProcessLoopback = false;
    return true;
}

bool openMicrophoneStream(
    IMMDeviceEnumerator* enumerator,
    const std::wstring& requestedDeviceId,
    OpenedCaptureStream& out,
    std::string& errorOut,
    bool& fellBackFromRequested) {
    fellBackFromRequested = false;

    ComPtr<IMMDevice> device;
    HRESULT hr = E_FAIL;

    if (!requestedDeviceId.empty()) {
        hr = enumerator->GetDevice(requestedDeviceId.c_str(), device.put());
        if (FAILED(hr) || !device) {
            fellBackFromRequested = true;
            device.reset();
        }
    }

    if (!device) {
        hr = enumerator->GetDefaultAudioEndpoint(eCapture, eCommunications, device.put());
        if (FAILED(hr) || !device) {
            hr = enumerator->GetDefaultAudioEndpoint(eCapture, eConsole, device.put());
        }
    }

    if (FAILED(hr) || !device) {
        errorOut = "No active microphone capture endpoint available: " + formatHResult(hr);
        return false;
    }

    ComPtr<IAudioClient> client;
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, client.putVoid());
    if (FAILED(hr) || !client) {
        errorOut = "Microphone Activate(IAudioClient) failed: " + formatHResult(hr);
        return false;
    }

    CoTaskMemPtr<WAVEFORMATEX> mixFormat;
    hr = client->GetMixFormat(mixFormat.put());
    if (FAILED(hr) || !mixFormat) {
        errorOut = "Microphone GetMixFormat failed: " + formatHResult(hr);
        return false;
    }

    InputAudioFormat parsed = parseWaveFormat(mixFormat.get());
    if (!parsed.valid()) {
        errorOut = "Unsupported microphone mix format";
        return false;
    }

    // Prefer event-driven capture; fall back to polling if a virtual mic rejects EVENTCALLBACK.
    constexpr REFERENCE_TIME kBufferDuration = 400000;  // 40 ms
    HandleGuard readyEvent(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    bool eventDriven = false;

    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
        kBufferDuration,
        0,
        mixFormat.get(),
        nullptr);
    if (SUCCEEDED(hr) && readyEvent.valid() && SUCCEEDED(client->SetEventHandle(readyEvent.get()))) {
        eventDriven = true;
    } else {
        // Recreate client cleanly and open in polling mode.
        client.reset();
        hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, client.putVoid());
        if (FAILED(hr) || !client) {
            errorOut = "Microphone polling Activate(IAudioClient) failed: " + formatHResult(hr);
            return false;
        }
        hr = client->Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            0,
            1000000,  // 100 ms
            0,
            mixFormat.get(),
            nullptr);
        if (FAILED(hr)) {
            errorOut = "Microphone Initialize failed: " + formatHResult(hr);
            return false;
        }
        readyEvent.reset();
        eventDriven = false;
    }

    ComPtr<IAudioCaptureClient> captureClient;
    hr = client->GetService(__uuidof(IAudioCaptureClient), captureClient.putVoid());
    if (FAILED(hr) || !captureClient) {
        errorOut = "Microphone GetService(IAudioCaptureClient) failed: " + formatHResult(hr);
        return false;
    }

    out.audioClient = std::move(client);
    out.captureClient = std::move(captureClient);
    out.sampleReadyEvent = std::move(readyEvent);
    out.inputFormat = parsed;
    out.eventDriven = eventDriven;
    out.isProcessLoopback = false;
    return true;
}

// Drains all queued packets from a WASAPI capture client, resampling & writing to SyncTrackWriter.
// Returns S_OK on normal drain, or the failing HRESULT (e.g. AUDCLNT_E_DEVICE_INVALIDATED).
HRESULT drainCapturePackets(
    IAudioCaptureClient* captureClient,
    LinearResampler16k& resampler,
    SyncTrackWriter& writer,
    LevelMeter& meter,
    const QpcClock& clock,
    std::vector<int16_t>& pcmScratch,
    bool& wroteAnyPacket) {
    wroteAnyPacket = false;

    while (true) {
        UINT32 packetFrames = 0;
        HRESULT hr = captureClient->GetNextPacketSize(&packetFrames);
        if (FAILED(hr)) {
            return hr;
        }
        if (packetFrames == 0) {
            return S_OK;
        }

        BYTE* data = nullptr;
        UINT32 numFrames = 0;
        DWORD flags = 0;
        hr = captureClient->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr);
        if (hr == AUDCLNT_S_BUFFER_EMPTY) {
            return S_OK;
        }
        if (FAILED(hr)) {
            return hr;
        }

        const int64_t nowQpc = clock.now();
        const bool isSilent = ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0) || (data == nullptr);

        pcmScratch.clear();
        resampler.process(data, numFrames, isSilent, pcmScratch);

        HRESULT releaseHr = captureClient->ReleaseBuffer(numFrames);
        if (!pcmScratch.empty()) {
            meter.feed(pcmScratch.data(), pcmScratch.size());
            writer.writeAudioPacket(pcmScratch.data(), pcmScratch.size(), nowQpc);
            wroteAnyPacket = true;
        }
        if (FAILED(releaseHr)) {
            return releaseHr;
        }
    }
}

struct StartupGate {
    HandleGuard readyEvent;
    std::atomic<bool> active{false};
    std::atomic<bool> isAppScope{false};
    std::string initWarningCode;
    std::string initWarningMessage;

    StartupGate() : readyEvent(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
};

void emitStartedEvent(
    std::string_view scope,
    uint32_t osBuild,
    bool micActive,
    bool sysActive) {
    std::string json;
    json.reserve(128);
    json.append("{\"type\":\"started\",\"scope\":");
    json.append(jsonQuote(scope));
    json.append(",\"osBuild\":");
    json.append(std::to_string(osBuild));
    json.append(",\"micActive\":");
    json.append(micActive ? "true" : "false");
    json.append(",\"sysActive\":");
    json.append(sysActive ? "true" : "false");
    json.push_back('}');
    writeStdoutLine(json);
}

void emitLevelEvent(
    const LevelSnapshot& mic,
    const LevelSnapshot& sys,
    int64_t durationMs,
    std::string_view scope) {
    std::string json;
    json.reserve(192);
    json.append("{\"type\":\"level\",\"micRms\":");
    json.append(formatDouble(mic.rms, 4));
    json.append(",\"micPeak\":");
    json.append(formatDouble(mic.peak, 4));
    json.append(",\"sysRms\":");
    json.append(formatDouble(sys.rms, 4));
    json.append(",\"sysPeak\":");
    json.append(formatDouble(sys.peak, 4));
    json.append(",\"durationMs\":");
    json.append(std::to_string(durationMs));
    json.append(",\"scope\":");
    json.append(jsonQuote(scope));
    json.push_back('}');
    writeStdoutLine(json);
}

void emitStoppedEvent(int64_t durationMs, uint64_t micBytes, uint64_t sysBytes) {
    std::string json;
    json.reserve(128);
    json.append("{\"type\":\"stopped\",\"durationMs\":");
    json.append(std::to_string(durationMs));
    json.append(",\"micBytes\":");
    json.append(std::to_string(micBytes));
    json.append(",\"sysBytes\":");
    json.append(std::to_string(sysBytes));
    json.push_back('}');
    writeStdoutLine(json);
}

}  // namespace

int runRecordCommand(const RecordOptions& options) {
    if (options.micOutPath.empty() || options.sysOutPath.empty()) {
        emitEventError("invalid_args", "Both --mic-out and --sys-out are required");
        return 1;
    }

    const uint32_t osBuild = getRealOsBuild();
    const QpcClock clock;

    // Open WAV files right after audio device initialization so originQpc aligns
    // cleanly with stream start and bad paths still fail cleanly.
    std::string fileErr;

    StopController stopCtrl;
    stopCtrl.startStdinWatcher();

    HandleGuard goEvent(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    StartupGate micGate;
    StartupGate sysGate;

    LevelMeter micMeter;
    LevelMeter sysMeter;

    // Track writers live in main scope and are initialized right before goEvent is signaled.
    std::unique_ptr<SyncTrackWriter> micWriter;
    std::unique_ptr<SyncTrackWriter> sysWriter;

    std::atomic<bool> actualAppScope{false};

    // System audio capture thread (Process Loopback with automatic whole-output fallback).
    std::thread sysThread([&]() {
        ComInit com(COINIT_MULTITHREADED);
        MmThreadGuard mmGuard(L"Audio");

        if (!com.ok()) {
            sysGate.initWarningCode = "sys_unavailable";
            sysGate.initWarningMessage = "COM init failed on system audio thread: " + formatHResult(com.hr());
            SetEvent(sysGate.readyEvent.get());
            return;
        }

        ComPtr<IMMDeviceEnumerator> enumerator;
        HRESULT hr = CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator), enumerator.putVoid());
        if (FAILED(hr) || !enumerator) {
            sysGate.initWarningCode = "sys_unavailable";
            sysGate.initWarningMessage = "Failed to create IMMDeviceEnumerator: " + formatHResult(hr);
            SetEvent(sysGate.readyEvent.get());
            return;
        }

        OpenedCaptureStream stream;
        std::string err;
        bool opened = false;

        const bool wantProcessLoopback =
            (options.scope == CaptureScopeRequest::App || options.scope == CaptureScopeRequest::Auto) &&
            options.targetPid > 0;

        if (wantProcessLoopback) {
            if (osBuild >= 20348) {
                opened = openProcessLoopbackStream(options.targetPid, stream, err);
                if (!opened) {
                    emitEventWarning(
                        "process_loopback_fallback",
                        "Process loopback unavailable for PID " + std::to_string(options.targetPid) +
                            " (" + err + "); falling back to whole-output system loopback");
                }
            } else {
                emitEventWarning(
                    "process_loopback_unsupported",
                    "Windows build " + std::to_string(osBuild) +
                        " (< 20348) does not support process loopback; falling back to whole-output system loopback");
            }
        }

        if (!opened) {
            std::string fallbackErr;
            opened = openWholeOutputLoopbackStream(enumerator.get(), stream, fallbackErr);
            if (!opened) {
                sysGate.initWarningCode = "sys_unavailable";
                sysGate.initWarningMessage = fallbackErr;
                SetEvent(sysGate.readyEvent.get());
                return;
            }
        }

        sysGate.active.store(true, std::memory_order_release);
        sysGate.isAppScope.store(stream.isProcessLoopback, std::memory_order_release);
        actualAppScope.store(stream.isProcessLoopback, std::memory_order_release);
        SetEvent(sysGate.readyEvent.get());

        // Wait for coordinator to establish shared originQpc and open WAV files, or abort on stop.
        HANDLE startWaits[2] = {stopCtrl.eventHandle(), goEvent.get()};
        if (WaitForMultipleObjects(2, startWaits, FALSE, INFINITE) != WAIT_OBJECT_0 + 1) {
            return;
        }

        LinearResampler16k resampler;
        resampler.configure(stream.inputFormat);
        std::vector<int16_t> pcmScratch;
        pcmScratch.reserve(2048);

        if (FAILED(hr = stream.audioClient->Start())) {
            emitEventWarning("sys_start_failed", "System audio Start() failed: " + formatHResult(hr));
            return;
        }

        int consecutiveReopenFailures = 0;
        while (!stopCtrl.isStopped()) {
            if (stream.eventDriven && stream.sampleReadyEvent.valid()) {
                HANDLE waits[2] = {stopCtrl.eventHandle(), stream.sampleReadyEvent.get()};
                DWORD waitRes = WaitForMultipleObjects(2, waits, FALSE, 100);
                if (waitRes == WAIT_OBJECT_0) {
                    break;
                }
            } else {
                DWORD waitRes = WaitForSingleObject(stopCtrl.eventHandle(), 10);
                if (waitRes == WAIT_OBJECT_0) {
                    break;
                }
            }

            bool wroteAny = false;
            hr = drainCapturePackets(
                stream.captureClient.get(), resampler, *sysWriter, sysMeter, clock, pcmScratch, wroteAny);

            if (SUCCEEDED(hr)) {
                consecutiveReopenFailures = 0;
                if (!wroteAny) {
                    sysWriter->advanceSilenceTo(clock.now(), 120);
                }
                continue;
            }

            // Handle audio device change / stream invalidation cleanly.
            stream.audioClient->Stop();
            stream.captureClient.reset();
            stream.audioClient.reset();
            stream.sampleReadyEvent.reset();

            if (stopCtrl.isStopped()) break;

            if (WaitForSingleObject(stopCtrl.eventHandle(), 250) == WAIT_OBJECT_0) {
                break;
            }

            std::string reopenErr;
            OpenedCaptureStream replacement;
            bool reopened = false;

            if (stream.isProcessLoopback && isProcessAlive(options.targetPid)) {
                reopened = openProcessLoopbackStream(options.targetPid, replacement, reopenErr);
            }
            if (!reopened) {
                if (stream.isProcessLoopback) {
                    emitEventWarning(
                        "process_loopback_fallback",
                        "Process loopback stream ended; switching to whole-output system loopback");
                }
                reopened = openWholeOutputLoopbackStream(enumerator.get(), replacement, reopenErr);
            }

            if (reopened && SUCCEEDED(replacement.audioClient->Start())) {
                stream = std::move(replacement);
                actualAppScope.store(stream.isProcessLoopback, std::memory_order_release);
                resampler.configure(stream.inputFormat);
                consecutiveReopenFailures = 0;
                emitEventWarning("sys_device_recovered", "System audio stream recovered after device change");
            } else {
                ++consecutiveReopenFailures;
                sysWriter->advanceSilenceTo(clock.now(), 120);
                if (consecutiveReopenFailures >= 5) {
                    emitEventWarning("sys_stream_lost", "System audio capture lost: " + formatHResult(hr));
                    break;
                }
            }
        }

        if (stream.audioClient) {
            stream.audioClient->Stop();
        }
    });

    // Microphone capture thread.
    std::thread micThread([&]() {
        ComInit com(COINIT_MULTITHREADED);
        MmThreadGuard mmGuard(L"Audio");

        if (!com.ok()) {
            micGate.initWarningCode = "mic_unavailable";
            micGate.initWarningMessage = "COM init failed on microphone thread: " + formatHResult(com.hr());
            SetEvent(micGate.readyEvent.get());
            return;
        }

        ComPtr<IMMDeviceEnumerator> enumerator;
        HRESULT hr = CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator), enumerator.putVoid());
        if (FAILED(hr) || !enumerator) {
            micGate.initWarningCode = "mic_unavailable";
            micGate.initWarningMessage = "Failed to create IMMDeviceEnumerator: " + formatHResult(hr);
            SetEvent(micGate.readyEvent.get());
            return;
        }

        OpenedCaptureStream stream;
        std::string err;
        bool fellBack = false;
        if (!openMicrophoneStream(enumerator.get(), options.micDeviceId, stream, err, fellBack)) {
            micGate.initWarningCode = "mic_unavailable";
            micGate.initWarningMessage = err;
            SetEvent(micGate.readyEvent.get());
            return;
        }

        if (fellBack) {
            emitEventWarning(
                "mic_device_fallback",
                "Requested microphone device ID not found; using default capture device");
        }

        micGate.active.store(true, std::memory_order_release);
        SetEvent(micGate.readyEvent.get());

        HANDLE startWaits[2] = {stopCtrl.eventHandle(), goEvent.get()};
        if (WaitForMultipleObjects(2, startWaits, FALSE, INFINITE) != WAIT_OBJECT_0 + 1) {
            return;
        }

        LinearResampler16k resampler;
        resampler.configure(stream.inputFormat);
        std::vector<int16_t> pcmScratch;
        pcmScratch.reserve(2048);

        if (FAILED(hr = stream.audioClient->Start())) {
            emitEventWarning("mic_start_failed", "Microphone Start() failed: " + formatHResult(hr));
            return;
        }

        int consecutiveReopenFailures = 0;
        while (!stopCtrl.isStopped()) {
            if (stream.eventDriven && stream.sampleReadyEvent.valid()) {
                HANDLE waits[2] = {stopCtrl.eventHandle(), stream.sampleReadyEvent.get()};
                DWORD waitRes = WaitForMultipleObjects(2, waits, FALSE, 100);
                if (waitRes == WAIT_OBJECT_0) {
                    break;
                }
            } else {
                DWORD waitRes = WaitForSingleObject(stopCtrl.eventHandle(), 10);
                if (waitRes == WAIT_OBJECT_0) {
                    break;
                }
            }

            bool wroteAny = false;
            hr = drainCapturePackets(
                stream.captureClient.get(), resampler, *micWriter, micMeter, clock, pcmScratch, wroteAny);

            if (SUCCEEDED(hr)) {
                consecutiveReopenFailures = 0;
                if (!wroteAny) {
                    micWriter->advanceSilenceTo(clock.now(), 120);
                }
                continue;
            }

            stream.audioClient->Stop();
            stream.captureClient.reset();
            stream.audioClient.reset();
            stream.sampleReadyEvent.reset();

            if (stopCtrl.isStopped()) break;

            if (WaitForSingleObject(stopCtrl.eventHandle(), 250) == WAIT_OBJECT_0) {
                break;
            }

            std::string reopenErr;
            OpenedCaptureStream replacement;
            bool dummyFallback = false;
            if (openMicrophoneStream(enumerator.get(), options.micDeviceId, replacement, reopenErr, dummyFallback) &&
                SUCCEEDED(replacement.audioClient->Start())) {
                stream = std::move(replacement);
                resampler.configure(stream.inputFormat);
                consecutiveReopenFailures = 0;
                emitEventWarning("mic_device_recovered", "Microphone stream recovered after device change");
            } else {
                ++consecutiveReopenFailures;
                micWriter->advanceSilenceTo(clock.now(), 120);
                if (consecutiveReopenFailures >= 5) {
                    emitEventWarning("mic_stream_lost", "Microphone capture lost: " + formatHResult(hr));
                    break;
                }
            }
        }

        if (stream.audioClient) {
            stream.audioClient->Stop();
        }
    });

    // Wait for both capture threads to complete WASAPI initialization (bounded to 10s).
    HANDLE readyHandles[2] = {micGate.readyEvent.get(), sysGate.readyEvent.get()};
    WaitForMultipleObjects(2, readyHandles, TRUE, 10000);

    const bool micActive = micGate.active.load(std::memory_order_acquire);
    const bool sysActive = sysGate.active.load(std::memory_order_acquire);

    if (!micActive && !micGate.initWarningCode.empty()) {
        emitEventWarning(micGate.initWarningCode, micGate.initWarningMessage);
    }
    if (!sysActive && !sysGate.initWarningCode.empty()) {
        emitEventWarning(sysGate.initWarningCode, sysGate.initWarningMessage);
    }

    if (!micActive && !sysActive) {
        emitEventError("no_audio_sources", "Neither microphone nor system audio could be opened");
        stopCtrl.signalStop();
        if (micThread.joinable()) micThread.join();
        if (sysThread.joinable()) sysThread.join();
        stopCtrl.shutdown();
        return 1;
    }

    if (stopCtrl.isStopped()) {
        if (micThread.joinable()) micThread.join();
        if (sysThread.joinable()) sysThread.join();
        stopCtrl.shutdown();
        return 0;
    }

    // Establish shared monotonic origin and open crash-safe WAV files.
    const int64_t originQpc = clock.now();

    micWriter = std::make_unique<SyncTrackWriter>(clock, originQpc);
    sysWriter = std::make_unique<SyncTrackWriter>(clock, originQpc);

    if (!micWriter->open(options.micOutPath, &fileErr)) {
        emitEventError("mic_file_open_failed", "Failed to open --mic-out: " + fileErr);
        stopCtrl.signalStop();
        if (micThread.joinable()) micThread.join();
        if (sysThread.joinable()) sysThread.join();
        stopCtrl.shutdown();
        return 1;
    }

    if (!sysWriter->open(options.sysOutPath, &fileErr)) {
        emitEventError("sys_file_open_failed", "Failed to open --sys-out: " + fileErr);
        micWriter->finalizeAt(0, false);
        stopCtrl.signalStop();
        if (micThread.joinable()) micThread.join();
        if (sysThread.joinable()) sysThread.join();
        stopCtrl.shutdown();
        return 1;
    }

    // Start both capture streams simultaneously and emit `started`.
    SetEvent(goEvent.get());

    const char* initialScopeStr = actualAppScope.load(std::memory_order_acquire) ? "app" : "system";
    emitStartedEvent(initialScopeStr, osBuild, micActive, sysActive);

    // Telemetry loop (~150ms interval) until stop signal.
    constexpr DWORD kTelemetryIntervalMs = 150;
    while (!stopCtrl.isStopped()) {
        DWORD waitRes = WaitForSingleObject(stopCtrl.eventHandle(), kTelemetryIntervalMs);
        if (waitRes == WAIT_OBJECT_0) {
            break;
        }
        const int64_t nowQpc = clock.now();
        const int64_t durationMs = clock.elapsedMs(originQpc, nowQpc);
        const LevelSnapshot micSnap = micMeter.takeSnapshot();
        const LevelSnapshot sysSnap = sysMeter.takeSnapshot();
        const char* curScopeStr = actualAppScope.load(std::memory_order_acquire) ? "app" : "system";
        emitLevelEvent(micSnap, sysSnap, durationMs, curScopeStr);
    }

    // Clean teardown: stop & join capture threads, finalize both WAV headers synchronously.
    stopCtrl.signalStop();
    if (micThread.joinable()) micThread.join();
    if (sysThread.joinable()) sysThread.join();

    const int64_t endQpc = clock.now();
    const int64_t finalDurationMs = clock.elapsedMs(originQpc, endQpc);
    const int64_t finalTargetSamples = static_cast<int64_t>(
        std::llround(clock.elapsedSec(originQpc, endQpc) * static_cast<double>(kTargetSampleRate)));

    micWriter->finalizeAt(finalTargetSamples, micActive);
    sysWriter->finalizeAt(finalTargetSamples, sysActive);

    const uint64_t micBytes = micWriter->dataBytes();
    const uint64_t sysBytes = sysWriter->dataBytes();

    emitStoppedEvent(finalDurationMs, micBytes, sysBytes);
    stopCtrl.shutdown();
    return 0;
}

}  // namespace mr
