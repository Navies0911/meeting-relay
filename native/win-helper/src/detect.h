#pragma once

#include <cstdint>

namespace mr {

struct DetectOptions {
    bool watch = false;
    uint32_t intervalMs = 2000;
};

// Executes the `detect [--watch <intervalMs>]` subcommand.
int runDetectCommand(const DetectOptions& options);

}  // namespace mr
