#pragma once

#include "resampler.h"
#include "util.h"

#include <cstdint>
#include <mutex>
#include <string>

namespace mr {

// Crash-safe 16 kHz mono 16-bit PCM WAV writer.
// Writes the 44-byte RIFF/WAVE header immediately, refreshes header sizes & flushes
// every 2 seconds (64,000 bytes), and finalizes cleanly on close.
class CrashSafeWavWriter {
public:
    static constexpr uint64_t kHeaderRefreshBytes = 64000;  // 2s * 16000 Hz * 2 bytes

    CrashSafeWavWriter() = default;
    ~CrashSafeWavWriter();
    CrashSafeWavWriter(const CrashSafeWavWriter&) = delete;
    CrashSafeWavWriter& operator=(const CrashSafeWavWriter&) = delete;

    bool open(const std::wstring& path, std::string* errorOut = nullptr);
    bool writeSamples(const int16_t* samples, size_t count);
    bool writeSilence(size_t sampleCount);
    bool refreshHeaderAndFlush();
    bool finalize();

    bool isOpen() const { return file_.valid(); }
    uint64_t dataBytes() const { return dataBytes_; }
    int64_t totalSamples() const { return static_cast<int64_t>(dataBytes_ / sizeof(int16_t)); }

private:
    bool writeHeaderAtStart();

    HandleGuard file_;
    uint64_t dataBytes_ = 0;
    uint64_t bytesSinceRefresh_ = 0;
    bool finalized_ = false;
};

// Synchronizes a track's PCM stream to a shared monotonic QPC origin,
// padding silence for late starts, gaps, or quiet loopback periods.
class SyncTrackWriter {
public:
    SyncTrackWriter(const QpcClock& clock, int64_t originQpc);

    bool open(const std::wstring& path, std::string* errorOut = nullptr);

    // Writes a chunk of resampled 16 kHz PCM16 samples arriving at `nowQpc`.
    void writeAudioPacket(const int16_t* samples, size_t count, int64_t nowQpc);

    // Advances silence up to `nowQpc - marginMs` when no packets are arriving
    // (keeps silent loopback tracks aligned and triggers 2s crash-safe flushes).
    void advanceSilenceTo(int64_t nowQpc, int64_t marginMs = 120);

    // Finalizes WAV file; if `padToTarget` is true, pads trailing silence up to `finalTargetSamples`.
    void finalizeAt(int64_t finalTargetSamples, bool padToTarget);

    uint64_t dataBytes() const;
    bool isOpen() const;

private:
    const QpcClock& clock_;
    int64_t originQpc_ = 0;

    mutable std::mutex mutex_;
    CrashSafeWavWriter wav_;
    bool hasWrittenAudio_ = false;
};

}  // namespace mr
