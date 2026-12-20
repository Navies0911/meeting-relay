#include "resampler.h"

#include <ks.h>
#include <ksmedia.h>

#include <algorithm>
#include <cmath>
#include <cstring>

namespace mr {

namespace {

inline int16_t floatToPcm16(float v) {
    if (!std::isfinite(v)) return 0;
    if (v > 1.0f) v = 1.0f;
    if (v < -1.0f) v = -1.0f;
    long scaled = std::lround(v * 32767.0f);
    if (scaled > 32767) scaled = 32767;
    if (scaled < -32768) scaled = -32768;
    return static_cast<int16_t>(scaled);
}

inline float decodeSample(const BYTE* ptr, SampleEncoding enc) {
    switch (enc) {
        case SampleEncoding::Float32: {
            float v = 0.0f;
            std::memcpy(&v, ptr, sizeof(float));
            return std::isfinite(v) ? v : 0.0f;
        }
        case SampleEncoding::Pcm16: {
            int16_t v = 0;
            std::memcpy(&v, ptr, sizeof(int16_t));
            return static_cast<float>(v) / 32768.0f;
        }
        case SampleEncoding::Pcm24: {
            int32_t v = (static_cast<int32_t>(ptr[0])) |
                        (static_cast<int32_t>(ptr[1]) << 8) |
                        (static_cast<int32_t>(ptr[2]) << 16);
            if (v & 0x00800000) {
                v |= ~0x00FFFFFF;  // Sign-extend 24-bit signed integer.
            }
            return static_cast<float>(v) / 8388608.0f;
        }
        case SampleEncoding::Pcm32: {
            int32_t v = 0;
            std::memcpy(&v, ptr, sizeof(int32_t));
            return static_cast<float>(static_cast<double>(v) / 2147483648.0);
        }
        case SampleEncoding::Pcm8: {
            uint8_t v = *ptr;
            return (static_cast<float>(v) - 128.0f) / 128.0f;
        }
        default:
            return 0.0f;
    }
}

inline size_t bytesPerSample(SampleEncoding enc) {
    switch (enc) {
        case SampleEncoding::Float32: return 4;
        case SampleEncoding::Pcm32:   return 4;
        case SampleEncoding::Pcm24:   return 3;
        case SampleEncoding::Pcm16:   return 2;
        case SampleEncoding::Pcm8:    return 1;
        default:                      return 0;
    }
}

}  // namespace

void LevelMeter::feed(const int16_t* samples, size_t count) {
    if (!samples || count == 0) return;

    double localSumSq = 0.0;
    double localPeak = 0.0;
    for (size_t i = 0; i < count; ++i) {
        double v = static_cast<double>(samples[i]) / 32768.0;
        double av = std::fabs(v);
        if (av > localPeak) localPeak = av;
        localSumSq += v * v;
    }

    std::lock_guard<std::mutex> lock(mutex_);
    sumSq_ += localSumSq;
    if (localPeak > peak_) peak_ = localPeak;
    count_ += count;
}

LevelSnapshot LevelMeter::takeSnapshot() {
    double sumSq = 0.0;
    double peak = 0.0;
    uint64_t count = 0;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sumSq = sumSq_;
        peak = peak_;
        count = count_;
        sumSq_ = 0.0;
        peak_ = 0.0;
        count_ = 0;
    }

    LevelSnapshot snap;
    if (count > 0) {
        snap.rms = std::clamp(std::sqrt(sumSq / static_cast<double>(count)), 0.0, 1.0);
        snap.peak = std::clamp(peak, 0.0, 1.0);
    }
    return snap;
}

InputAudioFormat parseWaveFormat(const WAVEFORMATEX* wfx) {
    InputAudioFormat out;
    if (!wfx || wfx->nSamplesPerSec == 0 || wfx->nChannels == 0) {
        return out;
    }

    out.sampleRate = wfx->nSamplesPerSec;
    out.channels = wfx->nChannels;
    out.blockAlign = wfx->nBlockAlign;
    out.bitsPerSample = wfx->wBitsPerSample;

    bool isFloat = false;
    bool isPcm = false;

    if (wfx->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) {
        isFloat = true;
    } else if (wfx->wFormatTag == WAVE_FORMAT_PCM) {
        isPcm = true;
    } else if (wfx->wFormatTag == WAVE_FORMAT_EXTENSIBLE && wfx->cbSize >= 22) {
        const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wfx);
        if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT)) {
            isFloat = true;
        } else if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_PCM)) {
            isPcm = true;
        }
    }

    if (isFloat && wfx->wBitsPerSample == 32) {
        out.encoding = SampleEncoding::Float32;
    } else if (isPcm) {
        if (wfx->wBitsPerSample == 16) {
            out.encoding = SampleEncoding::Pcm16;
        } else if (wfx->wBitsPerSample == 24) {
            out.encoding = SampleEncoding::Pcm24;
        } else if (wfx->wBitsPerSample == 32) {
            out.encoding = SampleEncoding::Pcm32;
        } else if (wfx->wBitsPerSample == 8) {
            out.encoding = SampleEncoding::Pcm8;
        }
    }

    return out;
}

void LinearResampler16k::configure(const InputAudioFormat& format) {
    fmt_ = format;
    step_ = (fmt_.sampleRate > 0)
        ? (static_cast<double>(fmt_.sampleRate) / static_cast<double>(kTargetSampleRate))
        : 1.0;
    reset();
}

void LinearResampler16k::reset() {
    srcPos_ = 0.0;
    prevSample_ = 0.0f;
    hasPrev_ = false;
}

void LinearResampler16k::process(
    const BYTE* data,
    uint32_t numFrames,
    bool isSilent,
    std::vector<int16_t>& outPcm16) {
    if (numFrames == 0 || !fmt_.valid()) {
        return;
    }

    monoScratch_.resize(numFrames);

    if (isSilent || data == nullptr) {
        std::fill(monoScratch_.begin(), monoScratch_.end(), 0.0f);
    } else {
        const size_t sampleBytes = bytesPerSample(fmt_.encoding);
        const size_t stride = (fmt_.blockAlign >= sampleBytes * fmt_.channels)
            ? static_cast<size_t>(fmt_.blockAlign)
            : (sampleBytes * fmt_.channels);
        const float invCh = 1.0f / static_cast<float>(fmt_.channels);

        for (uint32_t f = 0; f < numFrames; ++f) {
            const BYTE* framePtr = data + static_cast<size_t>(f) * stride;
            float sum = 0.0f;
            for (uint16_t ch = 0; ch < fmt_.channels; ++ch) {
                sum += decodeSample(framePtr + static_cast<size_t>(ch) * sampleBytes, fmt_.encoding);
            }
            monoScratch_[f] = std::clamp(sum * invCh, -1.0f, 1.0f);
        }
    }

    // Fast path: already 16 kHz.
    if (fmt_.sampleRate == kTargetSampleRate) {
        outPcm16.reserve(outPcm16.size() + numFrames);
        for (uint32_t f = 0; f < numFrames; ++f) {
            outPcm16.push_back(floatToPcm16(monoScratch_[f]));
        }
        prevSample_ = monoScratch_.back();
        hasPrev_ = true;
        return;
    }

    if (!hasPrev_) {
        prevSample_ = monoScratch_[0];
        hasPrev_ = true;
        srcPos_ = 0.0;
    }

    const int64_t n = static_cast<int64_t>(numFrames);
    const double maxPos = static_cast<double>(n - 1);
    const size_t estOut = static_cast<size_t>(std::ceil(static_cast<double>(numFrames) / step_)) + 4;
    outPcm16.reserve(outPcm16.size() + estOut);

    while (srcPos_ <= maxPos) {
        const int64_t i0 = static_cast<int64_t>(std::floor(srcPos_));
        const double frac = srcPos_ - static_cast<double>(i0);

        const float s0 = (i0 < 0) ? prevSample_ : monoScratch_[static_cast<size_t>(i0)];
        float s1 = s0;
        if (i0 + 1 < 0) {
            s1 = prevSample_;
        } else if (i0 + 1 < n) {
            s1 = monoScratch_[static_cast<size_t>(i0 + 1)];
        }

        const float interp = static_cast<float>(static_cast<double>(s0) + (static_cast<double>(s1) - static_cast<double>(s0)) * frac);
        outPcm16.push_back(floatToPcm16(interp));
        srcPos_ += step_;
    }

    prevSample_ = monoScratch_[static_cast<size_t>(n - 1)];
    srcPos_ -= static_cast<double>(n);
}

}  // namespace mr
