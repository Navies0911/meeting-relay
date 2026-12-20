#pragma once

#include <windows.h>
#include <objbase.h>
#include <propidl.h>

#include <atomic>
#include <cstdint>
#include <string>
#include <string_view>

namespace mr {

// Initializes stdout for clean UTF-8 binary output (LF line endings, UTF-8 console CP).
void initStdoutUtf8();

// UTF-16 <-> UTF-8 conversions (lossless Unicode, replaces invalid surrogates cleanly).
std::string wideToUtf8(std::wstring_view wide);
std::wstring utf8ToWide(std::string_view utf8);

// Returns a JSON-quoted and escaped UTF-8 string, e.g. "\"hello\\n世界\"".
std::string jsonQuote(std::string_view utf8);

// Locale-independent floating point formatting (guards NaN/Inf -> 0.0).
std::string formatDouble(double value, int precision = 4);

// Thread-safe NDJSON stdout writer (immediately flushes each line).
void writeStdoutLine(std::string_view line);
void emitEventWarning(std::string_view code, std::string_view message);
void emitEventError(std::string_view code, std::string_view message);

// Reads real Windows OS build number via ntdll!RtlGetVersion (never lies without manifest).
uint32_t getRealOsBuild();

// Formats an HRESULT as "0x88890004 (description)" in UTF-8.
std::string formatHResult(HRESULT hr);

// Ensures parent directory of a file path exists (creates intermediate directories as needed).
bool ensureParentDirectory(const std::wstring& filePath);

// Case-insensitive ASCII string utilities.
std::string toLowerAscii(std::string_view input);
std::string trimAscii(std::string_view input);

// High-resolution monotonic clock backed by QueryPerformanceCounter.
struct QpcClock {
    int64_t frequency = 1;

    QpcClock();
    int64_t now() const;
    double elapsedSec(int64_t startQpc, int64_t endQpc) const;
    int64_t elapsedMs(int64_t startQpc, int64_t endQpc) const;
};

// RAII COM apartment initializer (COINIT_MULTITHREADED).
class ComInit {
public:
    explicit ComInit(DWORD coInitFlags = COINIT_MULTITHREADED);
    ~ComInit();
    ComInit(const ComInit&) = delete;
    ComInit& operator=(const ComInit&) = delete;

    HRESULT hr() const { return hr_; }
    bool ok() const { return SUCCEEDED(hr_) || hr_ == RPC_E_CHANGED_MODE; }

private:
    HRESULT hr_ = E_FAIL;
    bool shouldUninit_ = false;
};

// Lightweight COM smart pointer.
template <typename T>
class ComPtr {
public:
    ComPtr() = default;
    ~ComPtr() { reset(); }

    ComPtr(const ComPtr& other) : ptr_(other.ptr_) {
        if (ptr_) ptr_->AddRef();
    }
    ComPtr& operator=(const ComPtr& other) {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            if (ptr_) ptr_->AddRef();
        }
        return *this;
    }

    ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) {
        other.ptr_ = nullptr;
    }
    ComPtr& operator=(ComPtr&& other) noexcept {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            other.ptr_ = nullptr;
        }
        return *this;
    }

    void reset(T* p = nullptr) {
        if (ptr_) ptr_->Release();
        ptr_ = p;
    }

    void attach(T* p) {
        reset();
        ptr_ = p;
    }

    T* detach() {
        T* tmp = ptr_;
        ptr_ = nullptr;
        return tmp;
    }

    T** put() {
        reset();
        return &ptr_;
    }

    void** putVoid() {
        reset();
        return reinterpret_cast<void**>(&ptr_);
    }

    T* get() const { return ptr_; }
    T* operator->() const { return ptr_; }
    explicit operator bool() const { return ptr_ != nullptr; }

private:
    T* ptr_ = nullptr;
};

// RAII wrapper for CoTaskMemAlloc memory (e.g. LPWSTR device IDs, WAVEFORMATEX*).
template <typename T>
class CoTaskMemPtr {
public:
    CoTaskMemPtr() = default;
    ~CoTaskMemPtr() { reset(); }
    CoTaskMemPtr(const CoTaskMemPtr&) = delete;
    CoTaskMemPtr& operator=(const CoTaskMemPtr&) = delete;

    void reset(T* p = nullptr) {
        if (ptr_) CoTaskMemFree(ptr_);
        ptr_ = p;
    }

    T** put() {
        reset();
        return &ptr_;
    }

    T* get() const { return ptr_; }
    T* operator->() const { return ptr_; }
    explicit operator bool() const { return ptr_ != nullptr; }

private:
    T* ptr_ = nullptr;
};

// RAII wrapper for PROPVARIANT.
class PropVariantGuard {
public:
    PropVariantGuard() { PropVariantInit(&var_); }
    ~PropVariantGuard() { PropVariantClear(&var_); }
    PropVariantGuard(const PropVariantGuard&) = delete;
    PropVariantGuard& operator=(const PropVariantGuard&) = delete;

    PROPVARIANT* get() { return &var_; }
    const PROPVARIANT& value() const { return var_; }

private:
    PROPVARIANT var_{};
};

// RAII wrapper for Win32 HANDLE.
class HandleGuard {
public:
    HandleGuard() = default;
    explicit HandleGuard(HANDLE h) : h_(h) {}
    ~HandleGuard() { reset(); }

    HandleGuard(const HandleGuard&) = delete;
    HandleGuard& operator=(const HandleGuard&) = delete;

    HandleGuard(HandleGuard&& other) noexcept : h_(other.h_) {
        other.h_ = nullptr;
    }
    HandleGuard& operator=(HandleGuard&& other) noexcept {
        if (this != &other) {
            reset();
            h_ = other.h_;
            other.h_ = nullptr;
        }
        return *this;
    }

    void reset(HANDLE h = nullptr) {
        if (valid()) {
            CloseHandle(h_);
        }
        h_ = h;
    }

    HANDLE get() const { return h_; }
    bool valid() const { return h_ != nullptr && h_ != INVALID_HANDLE_VALUE; }
    explicit operator bool() const { return valid(); }

private:
    HANDLE h_ = nullptr;
};

// Coordinates graceful shutdown from stdin ("stop"/EOF) and console signals (Ctrl+C/Break/Close).
class StopController {
public:
    StopController();
    ~StopController();
    StopController(const StopController&) = delete;
    StopController& operator=(const StopController&) = delete;

    void startStdinWatcher();
    void signalStop();
    void shutdown();

    bool isStopped() const { return stopped_.load(std::memory_order_acquire); }
    HANDLE eventHandle() const { return stopEvent_.get(); }

private:
    static BOOL WINAPI consoleCtrlHandler(DWORD ctrlType);
    static DWORD WINAPI stdinThreadProc(LPVOID param);
    void runStdinLoop();

    HandleGuard stopEvent_;
    HandleGuard stdinThread_;
    std::atomic<bool> stopped_{false};
    bool ctrlHandlerInstalled_ = false;
};

}  // namespace mr
