#include "util.h"

#include <fcntl.h>
#include <io.h>
#include <shlwapi.h>

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <mutex>

namespace mr {

namespace {

std::mutex g_stdoutMutex;
std::atomic<StopController*> g_activeStopController{nullptr};

using RtlGetVersionFn = LONG(WINAPI*)(PRTL_OSVERSIONINFOW);

}  // namespace

void initStdoutUtf8() {
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCP(CP_UTF8);
    _setmode(_fileno(stdout), _O_BINARY);
}

std::string wideToUtf8(std::wstring_view wide) {
    if (wide.empty()) return {};
    int needed = WideCharToMultiByte(
        CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
        nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(
        CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
        out.data(), needed, nullptr, nullptr);
    return out;
}

std::wstring utf8ToWide(std::string_view utf8) {
    if (utf8.empty()) return {};
    int needed = MultiByteToWideChar(
        CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
        nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(
        CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
        out.data(), needed);
    return out;
}

std::string jsonQuote(std::string_view utf8) {
    std::string out;
    out.reserve(utf8.size() + 8);
    out.push_back('"');
    for (unsigned char c : utf8) {
        switch (c) {
            case '"':  out.append("\\\""); break;
            case '\\': out.append("\\\\"); break;
            case '\b': out.append("\\b");  break;
            case '\f': out.append("\\f");  break;
            case '\n': out.append("\\n");  break;
            case '\r': out.append("\\r");  break;
            case '\t': out.append("\\t");  break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(c));
                    out.append(buf);
                } else {
                    out.push_back(static_cast<char>(c));
                }
                break;
        }
    }
    out.push_back('"');
    return out;
}

std::string formatDouble(double value, int precision) {
    if (!std::isfinite(value)) {
        value = 0.0;
    }
    // Avoid "-0.0000"
    if (std::fabs(value) < 1e-12) {
        value = 0.0;
    }
    char buf[64];
    auto res = std::to_chars(buf, buf + sizeof(buf), value, std::chars_format::fixed, precision);
    if (res.ec == std::errc()) {
        return std::string(buf, res.ptr);
    }
    return "0.0";
}

void writeStdoutLine(std::string_view line) {
    std::lock_guard<std::mutex> lock(g_stdoutMutex);
    if (!line.empty()) {
        std::fwrite(line.data(), 1, line.size(), stdout);
    }
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

void emitEventWarning(std::string_view code, std::string_view message) {
    std::string json;
    json.reserve(64 + code.size() + message.size());
    json.append("{\"type\":\"warning\",\"code\":");
    json.append(jsonQuote(code));
    json.append(",\"message\":");
    json.append(jsonQuote(message));
    json.push_back('}');
    writeStdoutLine(json);
}

void emitEventError(std::string_view code, std::string_view message) {
    std::string json;
    json.reserve(64 + code.size() + message.size());
    json.append("{\"type\":\"error\",\"code\":");
    json.append(jsonQuote(code));
    json.append(",\"message\":");
    json.append(jsonQuote(message));
    json.push_back('}');
    writeStdoutLine(json);
}

uint32_t getRealOsBuild() {
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return 0;
    auto fn = reinterpret_cast<RtlGetVersionFn>(GetProcAddress(ntdll, "RtlGetVersion"));
    if (!fn) return 0;
    RTL_OSVERSIONINFOW osvi{};
    osvi.dwOSVersionInfoSize = sizeof(osvi);
    if (fn(&osvi) == 0) {
        return static_cast<uint32_t>(osvi.dwBuildNumber);
    }
    return 0;
}

std::string formatHResult(HRESULT hr) {
    char hexBuf[32];
    std::snprintf(hexBuf, sizeof(hexBuf), "0x%08lX", static_cast<unsigned long>(hr));

    LPWSTR msgBuf = nullptr;
    DWORD flags = FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS;
    DWORD len = FormatMessageW(
        flags, nullptr, static_cast<DWORD>(hr),
        MAKELANGID(LANG_ENGLISH, SUBLANG_ENGLISH_US),
        reinterpret_cast<LPWSTR>(&msgBuf), 0, nullptr);
    if (len == 0) {
        len = FormatMessageW(
            flags, nullptr, static_cast<DWORD>(hr), 0,
            reinterpret_cast<LPWSTR>(&msgBuf), 0, nullptr);
    }

    std::string result(hexBuf);
    if (len > 0 && msgBuf) {
        std::string msg = trimAscii(wideToUtf8(std::wstring_view(msgBuf, len)));
        LocalFree(msgBuf);
        if (!msg.empty()) {
            result.append(" (");
            result.append(msg);
            result.push_back(')');
        }
    }
    return result;
}

bool ensureParentDirectory(const std::wstring& filePath) {
    size_t pos = filePath.find_last_of(L"\\/");
    if (pos == std::wstring::npos || pos == 0) {
        return true;
    }
    std::wstring dir = filePath.substr(0, pos);
    // Walk and create each directory segment safely.
    for (size_t i = 0; i < dir.size(); ++i) {
        if (dir[i] == L'\\' || dir[i] == L'/') {
            std::wstring sub = dir.substr(0, i);
            if (sub.empty() || (sub.size() == 2 && sub[1] == L':')) {
                continue;
            }
            CreateDirectoryW(sub.c_str(), nullptr);
        }
    }
    if (CreateDirectoryW(dir.c_str(), nullptr)) {
        return true;
    }
    DWORD err = GetLastError();
    return err == ERROR_ALREADY_EXISTS;
}

std::string toLowerAscii(std::string_view input) {
    std::string out(input);
    for (char& c : out) {
        if (c >= 'A' && c <= 'Z') {
            c = static_cast<char>(c - 'A' + 'a');
        }
    }
    return out;
}

std::string trimAscii(std::string_view input) {
    size_t start = 0;
    while (start < input.size() &&
           (input[start] == ' ' || input[start] == '\t' || input[start] == '\r' || input[start] == '\n')) {
        ++start;
    }
    size_t end = input.size();
    while (end > start &&
           (input[end - 1] == ' ' || input[end - 1] == '\t' || input[end - 1] == '\r' || input[end - 1] == '\n')) {
        --end;
    }
    return std::string(input.substr(start, end - start));
}

QpcClock::QpcClock() {
    LARGE_INTEGER f{};
    QueryPerformanceFrequency(&f);
    frequency = (f.QuadPart > 0) ? f.QuadPart : 1;
}

int64_t QpcClock::now() const {
    LARGE_INTEGER t{};
    QueryPerformanceCounter(&t);
    return t.QuadPart;
}

double QpcClock::elapsedSec(int64_t startQpc, int64_t endQpc) const {
    if (endQpc <= startQpc) return 0.0;
    return static_cast<double>(endQpc - startQpc) / static_cast<double>(frequency);
}

int64_t QpcClock::elapsedMs(int64_t startQpc, int64_t endQpc) const {
    if (endQpc <= startQpc) return 0;
    return static_cast<int64_t>(
        std::llround(elapsedSec(startQpc, endQpc) * 1000.0));
}

ComInit::ComInit(DWORD coInitFlags) {
    hr_ = CoInitializeEx(nullptr, coInitFlags);
    shouldUninit_ = SUCCEEDED(hr_);
}

ComInit::~ComInit() {
    if (shouldUninit_) {
        CoUninitialize();
    }
}

StopController::StopController()
    : stopEvent_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {
    g_activeStopController.store(this, std::memory_order_release);
    ctrlHandlerInstalled_ = SetConsoleCtrlHandler(&StopController::consoleCtrlHandler, TRUE) != FALSE;
}

StopController::~StopController() {
    shutdown();
}

void StopController::startStdinWatcher() {
    if (stdinThread_.valid()) return;
    HANDLE h = CreateThread(nullptr, 0, &StopController::stdinThreadProc, this, 0, nullptr);
    if (h) {
        stdinThread_.reset(h);
    }
}

void StopController::signalStop() {
    stopped_.store(true, std::memory_order_release);
    if (stopEvent_.valid()) {
        SetEvent(stopEvent_.get());
    }
}

void StopController::shutdown() {
    signalStop();
    if (stdinThread_.valid()) {
        // Cancel blocking ReadFile on stdin if we are shutting down due to Ctrl+C or error.
        CancelSynchronousIo(stdinThread_.get());
        WaitForSingleObject(stdinThread_.get(), 250);
        stdinThread_.reset();
    }
    if (ctrlHandlerInstalled_) {
        SetConsoleCtrlHandler(&StopController::consoleCtrlHandler, FALSE);
        ctrlHandlerInstalled_ = false;
    }
    StopController* expected = this;
    g_activeStopController.compare_exchange_strong(expected, nullptr, std::memory_order_acq_rel);
}

BOOL WINAPI StopController::consoleCtrlHandler(DWORD ctrlType) {
    switch (ctrlType) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT: {
            StopController* ctrl = g_activeStopController.load(std::memory_order_acquire);
            if (ctrl) {
                ctrl->signalStop();
                return TRUE;
            }
            return FALSE;
        }
        default:
            return FALSE;
    }
}

DWORD WINAPI StopController::stdinThreadProc(LPVOID param) {
    auto* self = static_cast<StopController*>(param);
    if (self) {
        self->runStdinLoop();
    }
    return 0;
}

void StopController::runStdinLoop() {
    HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
    if (hIn == nullptr || hIn == INVALID_HANDLE_VALUE) {
        return;
    }

    std::string lineBuf;
    char chunk[256];
    while (!isStopped()) {
        DWORD bytesRead = 0;
        BOOL ok = ReadFile(hIn, chunk, sizeof(chunk), &bytesRead, nullptr);
        if (!ok || bytesRead == 0) {
            // Pipe closed (EOF / ERROR_BROKEN_PIPE) or canceled -> stop cleanly.
            signalStop();
            break;
        }

        for (DWORD i = 0; i < bytesRead; ++i) {
            char c = chunk[i];
            if (c == '\n') {
                std::string cmd = toLowerAscii(trimAscii(lineBuf));
                lineBuf.clear();
                if (cmd == "stop" || cmd == "quit" || cmd == "exit" ||
                    cmd.find("\"stop\"") != std::string::npos) {
                    signalStop();
                    return;
                }
            } else if (lineBuf.size() < 4096) {
                lineBuf.push_back(c);
            }
        }
    }
}

}  // namespace mr
