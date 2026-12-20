#pragma once

#include <cstdint>
#include <string>

namespace mr {

enum class CaptureScopeRequest {
    Auto,
    App,
    System,
};

struct RecordOptions {
    std::wstring micOutPath;
    std::wstring sysOutPath;
    uint32_t targetPid = 0;
    std::wstring micDeviceId;
    CaptureScopeRequest scope = CaptureScopeRequest::Auto;
};

// Executes the `record` subcommand (synchronized dual-track 16 kHz mono PCM16 WAV + NDJSON telemetry).
int runRecordCommand(const RecordOptions& options);

}  // namespace mr
