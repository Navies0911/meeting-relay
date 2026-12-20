#pragma once

#include <windows.h>
#include <mmreg.h>

#include <cstdint>
#include <mutex>
#include <vector>

namespace mr {

constexpr uint32_t kTargetSampleRate = 16000;
constexpr uint16_t kTargetChannels = 1;
constexpr uint16_t kTargetBitsPerSample = 16;

struct LevelSnapshot {
    double rms = 0.0;
    double peak = 0.0;
};

// Thread-safe audio level meter for ~150ms telemetry windows.
class LevelMeter {
public:
    void feed(const int16_t* samples, size_t count);
    LevelSnapshot takeSnapshot();

private:
    std::mutex mutex_;
    double sumSq_ = 0.0;
    double peak_ = 0.0;
    uint64_t count_ = 0;
};

enum class SampleEncoding {
    Unsupported,
    Float32,
    Pcm8,
    Pcm16,
    Pcm24,
    Pcm32,
};

struct InputAudioFormat {
    SampleEncoding encoding = SampleEncoding::Unsupported;
    uint32_t sampleRate = 0;
    uint16_t channels = 0;
    uint16_t blockAlign = 0;
    uint16_t bitsPerSample = 0;

    bool valid() const {
        return encoding != SampleEncoding::Unsupported && sampleRate > 0 && channels > 0;
    }
};

// Inspects a WASAPI WAVEFORMATEX (including WAVEFORMATEXTENSIBLE) into InputAudioFormat.
InputAudioFormat parseWaveFormat(const WAVEFORMATEX* wfx);

// Stateful mono downmixer + linear resampler to 16 kHz int16 PCM.
class LinearResampler16k {
public:
    void configure(const InputAudioFormat& format);
    void reset();

    // Decodes `numFrames` from `data` (or silence if `isSilent`), downmixes to mono,
    // resamples to 16 kHz, and appends resulting int16 samples to `outPcm16`.
    void process(
        const BYTE* data,
        uint32_t numFrames,
        bool isSilent,
        std::vector<int16_t>& outPcm16);

private:
    InputAudioFormat fmt_{};
    double step_ = 1.0;
    double srcPos_ = 0.0;
    float prevSample_ = 0.0f;
    bool hasPrev_ = false;
    std::vector<float> monoScratch_;
};

}  // namespace mr
