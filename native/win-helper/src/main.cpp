#include "detect.h"
#include "devices.h"
#include "recorder.h"
#include "util.h"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

namespace {

void printUsage() {
    std::fprintf(
        stderr,
        "meeting-relay-win-helper (Windows native audio & detection helper)\n"
        "Usage:\n"
        "  meeting-relay-win-helper.exe devices\n"
        "  meeting-relay-win-helper.exe detect [--watch <intervalMs>]\n"
        "  meeting-relay-win-helper.exe record --mic-out <path> --sys-out <path> "
        "[--target-pid <pid>] [--mic-device <id>] [--scope auto|app|system]\n");
}

bool parseUint32(const std::wstring& text, uint32_t& out) {
    if (text.empty()) return false;
    wchar_t* endPtr = nullptr;
    unsigned long val = std::wcstoul(text.c_str(), &endPtr, 10);
    if (endPtr == text.c_str() || *endPtr != L'\0') {
        return false;
    }
    out = static_cast<uint32_t>(val);
    return true;
}

}  // namespace

int wmain(int argc, wchar_t* argv[]) {
    mr::initStdoutUtf8();

    if (argc < 2) {
        printUsage();
        return 2;
    }

    const std::string cmd = mr::toLowerAscii(mr::wideToUtf8(argv[1]));

    if (cmd == "--help" || cmd == "-h" || cmd == "help") {
        printUsage();
        return 0;
    }

    if (cmd == "devices") {
        return mr::runDevicesCommand();
    }

    if (cmd == "detect") {
        mr::DetectOptions opts;
        for (int i = 2; i < argc; ++i) {
            std::string arg = mr::toLowerAscii(mr::wideToUtf8(argv[i]));
            if (arg == "--watch") {
                opts.watch = true;
                if (i + 1 < argc) {
                    uint32_t parsedMs = 0;
                    if (parseUint32(argv[i + 1], parsedMs)) {
                        opts.intervalMs = parsedMs;
                        ++i;
                    }
                }
            } else if (arg.rfind("--watch=", 0) == 0) {
                opts.watch = true;
                uint32_t parsedMs = 0;
                if (parseUint32(mr::utf8ToWide(arg.substr(8)), parsedMs)) {
                    opts.intervalMs = parsedMs;
                }
            } else {
                mr::emitEventError("invalid_args", "Unknown option for detect: " + mr::wideToUtf8(argv[i]));
                return 2;
            }
        }
        return mr::runDetectCommand(opts);
    }

    if (cmd == "record") {
        mr::RecordOptions opts;
        for (int i = 2; i < argc; ++i) {
            std::string arg = mr::toLowerAscii(mr::wideToUtf8(argv[i]));
            auto requireNext = [&](const char* flagName, std::wstring& target) -> bool {
                if (i + 1 >= argc) {
                    mr::emitEventError("invalid_args", std::string("Missing value for ") + flagName);
                    return false;
                }
                target = argv[++i];
                return true;
            };

            if (arg == "--mic-out") {
                if (!requireNext("--mic-out", opts.micOutPath)) return 2;
            } else if (arg == "--sys-out") {
                if (!requireNext("--sys-out", opts.sysOutPath)) return 2;
            } else if (arg == "--mic-device") {
                if (!requireNext("--mic-device", opts.micDeviceId)) return 2;
            } else if (arg == "--target-pid") {
                std::wstring pidStr;
                if (!requireNext("--target-pid", pidStr)) return 2;
                if (!parseUint32(pidStr, opts.targetPid)) {
                    mr::emitEventError("invalid_args", "Invalid --target-pid value: " + mr::wideToUtf8(pidStr));
                    return 2;
                }
            } else if (arg == "--scope") {
                std::wstring scopeW;
                if (!requireNext("--scope", scopeW)) return 2;
                std::string scope = mr::toLowerAscii(mr::wideToUtf8(scopeW));
                if (scope == "auto") {
                    opts.scope = mr::CaptureScopeRequest::Auto;
                } else if (scope == "app") {
                    opts.scope = mr::CaptureScopeRequest::App;
                } else if (scope == "system") {
                    opts.scope = mr::CaptureScopeRequest::System;
                } else {
                    mr::emitEventError("invalid_args", "Invalid --scope value (expected auto|app|system): " + scope);
                    return 2;
                }
            } else {
                mr::emitEventError("invalid_args", "Unknown option for record: " + mr::wideToUtf8(argv[i]));
                return 2;
            }
        }

        return mr::runRecordCommand(opts);
    }

    mr::emitEventError("unknown_command", "Unknown subcommand: " + cmd);
    printUsage();
    return 2;
}
