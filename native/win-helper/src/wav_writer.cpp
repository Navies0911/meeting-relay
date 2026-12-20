#include "wav_writer.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

namespace mr {

namespace {

#pragma pack(push, 1)
struct WavHeader44 {
    char riffId[4];        // "RIFF"
    uint32_t riffSize;     // 36 + dataSize
    char waveId[4];        // "WAVE"
    char fmtId[4];         // "fmt "
    uint32_t fmtSize;      // 16
    uint16_t audioFormat;  // 1 (PCM)
    uint16_t numChannels;  // 1
    uint32_t sampleRate;   // 16000
    uint32_t byteRate;     // 32000
    uint16_t blockAlign;   // 2
    uint16_t bitsPerSample;// 16
    char dataId[4];        // "data"
    uint32_t dataSize;     // PCM payload bytes
};
#pragma pack(pop)

static_assert(sizeof(WavHeader44) == 44, "WAV header must be exactly 44 bytes");

WavHeader44 makeWavHeader(uint64_t dataBytes) {
    WavHeader44 hdr{};
    std::memcpy(hdr.riffId, "RIFF", 4);
    std::memcpy(hdr.waveId, "WAVE", 4);
    std::memcpy(hdr.fmtId, "fmt ", 4);
    hdr.fmtSize = 16;
    hdr.audioFormat = 1;  // WAVE_FORMAT_PCM
    hdr.numChannels = kTargetChannels;
    hdr.sampleRate = kTargetSampleRate;
    hdr.bitsPerSample = kTargetBitsPerSample;
    hdr.blockAlign = static_cast<uint16_t>(kTargetChannels * (kTargetBitsPerSample / 8));
    hdr.byteRate = kTargetSampleRate * hdr.blockAlign;
    std::memcpy(hdr.dataId, "data", 4);

    // Clamp 32-bit RIFF fields safely if recording ever exceeds ~4 GB (~37 hours).
    constexpr uint64_t kMaxDataChunk = 0xFFFFFFFFULL - 36ULL;
    const uint32_t clampedData = static_cast<uint32_t>((std::min)(dataBytes, kMaxDataChunk));
    hdr.dataSize = clampedData;
    hdr.riffSize = clampedData + 36U;
    return hdr;
}

bool writeAll(HANDLE hFile, const void* data, size_t size) {
    const auto* ptr = static_cast<const BYTE*>(data);
    size_t remaining = size;
    while (remaining > 0) {
        DWORD chunk = static_cast<DWORD>((std::min)(remaining, static_cast<size_t>(1 << 20)));
        DWORD written = 0;
        if (!WriteFile(hFile, ptr, chunk, &written, nullptr) || written == 0) {
            return false;
        }
        ptr += written;
        remaining -= written;
    }
    return true;
}

}  // namespace

CrashSafeWavWriter::~CrashSafeWavWriter() {
    if (file_.valid() && !finalized_) {
        finalize();
    }
}

bool CrashSafeWavWriter::open(const std::wstring& path, std::string* errorOut) {
    finalize();
    dataBytes_ = 0;
    bytesSinceRefresh_ = 0;
    finalized_ = false;

    ensureParentDirectory(path);

    HANDLE h = CreateFileW(
        path.c_str(),
        GENERIC_WRITE,
        FILE_SHARE_READ,
        nullptr,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        if (errorOut) {
            *errorOut = "CreateFileW failed: " + formatHResult(HRESULT_FROM_WIN32(GetLastError()));
        }
        return false;
    }

    file_.reset(h);
    if (!writeHeaderAtStart()) {
        if (errorOut) {
            *errorOut = "Failed to write initial WAV header: " + formatHResult(HRESULT_FROM_WIN32(GetLastError()));
        }
        file_.reset();
        return false;
    }
    FlushFileBuffers(file_.get());
    return true;
}

bool CrashSafeWavWriter::writeHeaderAtStart() {
    if (!file_.valid()) return false;
    LARGE_INTEGER zero{};
    if (!SetFilePointerEx(file_.get(), zero, nullptr, FILE_BEGIN)) {
        return false;
    }
    WavHeader44 hdr = makeWavHeader(dataBytes_);
    return writeAll(file_.get(), &hdr, sizeof(hdr));
}

bool CrashSafeWavWriter::writeSamples(const int16_t* samples, size_t count) {
    if (!file_.valid() || finalized_) return false;
    if (!samples || count == 0) return true;

    const size_t byteCount = count * sizeof(int16_t);
    if (!writeAll(file_.get(), samples, byteCount)) {
        return false;
    }

    dataBytes_ += byteCount;
    bytesSinceRefresh_ += byteCount;

    if (bytesSinceRefresh_ >= kHeaderRefreshBytes) {
        refreshHeaderAndFlush();
    }
    return true;
}

bool CrashSafeWavWriter::writeSilence(size_t sampleCount) {
    if (!file_.valid() || finalized_) return false;
    if (sampleCount == 0) return true;

    static const std::array<int16_t, 4096> kZeros{};
    size_t remaining = sampleCount;
    while (remaining > 0) {
        size_t chunk = (std::min)(remaining, kZeros.size());
        if (!writeSamples(kZeros.data(), chunk)) {
            return false;
        }
        remaining -= chunk;
    }
    return true;
}

bool CrashSafeWavWriter::refreshHeaderAndFlush() {
    if (!file_.valid()) return false;
    if (!writeHeaderAtStart()) {
        return false;
    }
    LARGE_INTEGER zero{};
    if (!SetFilePointerEx(file_.get(), zero, nullptr, FILE_END)) {
        return false;
    }
    FlushFileBuffers(file_.get());
    bytesSinceRefresh_ = 0;
    return true;
}

bool CrashSafeWavWriter::finalize() {
    if (!file_.valid()) return true;
    bool ok = refreshHeaderAndFlush();
    finalized_ = true;
    file_.reset();
    return ok;
}

SyncTrackWriter::SyncTrackWriter(const QpcClock& clock, int64_t originQpc)
    : clock_(clock), originQpc_(originQpc) {}

bool SyncTrackWriter::open(const std::wstring& path, std::string* errorOut) {
    std::lock_guard<std::mutex> lock(mutex_);
    hasWrittenAudio_ = false;
    return wav_.open(path, errorOut);
}

void SyncTrackWriter::writeAudioPacket(const int16_t* samples, size_t count, int64_t nowQpc) {
    if (!samples || count == 0) return;

    std::lock_guard<std::mutex> lock(mutex_);
    if (!wav_.isOpen()) return;

    const double elapsed = clock_.elapsedSec(originQpc_, nowQpc);
    const int64_t expectedEnd = static_cast<int64_t>(std::llround(elapsed * static_cast<double>(kTargetSampleRate)));
    const int64_t expectedStart = (std::max)(static_cast<int64_t>(0), expectedEnd - static_cast<int64_t>(count));
    const int64_t written = wav_.totalSamples();

    // Tighter alignment on the very first packet (20ms), relaxed jitter tolerance (80ms) mid-stream.
    const int64_t gapThreshold = hasWrittenAudio_ ? 1280 : 320;
    if (expectedStart > written + gapThreshold) {
        const size_t pad = static_cast<size_t>(expectedStart - written);
        wav_.writeSilence(pad);
    }

    wav_.writeSamples(samples, count);
    hasWrittenAudio_ = true;
}

void SyncTrackWriter::advanceSilenceTo(int64_t nowQpc, int64_t marginMs) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!wav_.isOpen()) return;

    const double elapsed = clock_.elapsedSec(originQpc_, nowQpc);
    const int64_t expected = static_cast<int64_t>(std::llround(elapsed * static_cast<double>(kTargetSampleRate)));
    const int64_t marginSamples = (marginMs * static_cast<int64_t>(kTargetSampleRate)) / 1000;
    const int64_t target = expected - marginSamples;
    const int64_t written = wav_.totalSamples();

    if (target > written) {
        wav_.writeSilence(static_cast<size_t>(target - written));
    }
}

void SyncTrackWriter::finalizeAt(int64_t finalTargetSamples, bool padToTarget) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!wav_.isOpen()) return;

    if (padToTarget && finalTargetSamples > wav_.totalSamples()) {
        wav_.writeSilence(static_cast<size_t>(finalTargetSamples - wav_.totalSamples()));
    }
    wav_.finalize();
}

uint64_t SyncTrackWriter::dataBytes() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return wav_.dataBytes();
}

bool SyncTrackWriter::isOpen() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return wav_.isOpen();
}

}  // namespace mr
