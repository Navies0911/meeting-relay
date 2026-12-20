#include "detect.h"
#include "util.h"

#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <psapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace mr {

namespace {

struct ProcessSnapshotEntry {
    DWORD pid = 0;
    DWORD parentPid = 0;
    std::string name;
};

struct AncestorInfo {
    DWORD pid = 0;
    std::string name;
};

struct AudioSessionInfo {
    DWORD pid = 0;
    std::string processName;
    std::string exePath;
    std::vector<AncestorInfo> ancestors;
};

struct WindowInfo {
    DWORD pid = 0;
    std::string processName;
    std::string className;
    std::string title;
};

using ProcessMap = std::unordered_map<DWORD, ProcessSnapshotEntry>;

ProcessMap captureProcessSnapshot() {
    ProcessMap map;
    HandleGuard snap(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
    if (!snap.valid()) {
        return map;
    }

    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snap.get(), &entry)) {
        do {
            ProcessSnapshotEntry info;
            info.pid = entry.th32ProcessID;
            info.parentPid = entry.th32ParentProcessID;
            info.name = wideToUtf8(entry.szExeFile);
            map.emplace(info.pid, std::move(info));
        } while (Process32NextW(snap.get(), &entry));
    }
    return map;
}

std::string queryExePath(DWORD pid, std::unordered_map<DWORD, std::string>& cache) {
    auto it = cache.find(pid);
    if (it != cache.end()) {
        return it->second;
    }

    std::string path;
    HandleGuard proc(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    if (proc.valid()) {
        std::wstring buf(1024, L'\0');
        DWORD len = static_cast<DWORD>(buf.size());
        if (QueryFullProcessImageNameW(proc.get(), 0, buf.data(), &len) && len > 0) {
            path = wideToUtf8(std::wstring_view(buf.data(), len));
        }
    }

    cache.emplace(pid, path);
    return path;
}

std::string basenameFromPath(const std::string& path) {
    size_t pos = path.find_last_of("\\/");
    if (pos == std::string::npos) return path;
    return path.substr(pos + 1);
}

std::string resolveProcessName(
    DWORD pid,
    const ProcessMap& procs,
    std::unordered_map<DWORD, std::string>& exeCache) {
    auto it = procs.find(pid);
    if (it != procs.end() && !it->second.name.empty()) {
        return it->second.name;
    }
    std::string exe = queryExePath(pid, exeCache);
    if (!exe.empty()) {
        return basenameFromPath(exe);
    }
    return {};
}

std::vector<AncestorInfo> resolveAncestors(DWORD pid, const ProcessMap& procs) {
    std::vector<AncestorInfo> ancestors;
    ancestors.reserve(6);

    std::unordered_set<DWORD> visited;
    visited.insert(pid);

    auto curIt = procs.find(pid);
    if (curIt == procs.end()) {
        return ancestors;
    }

    DWORD nextPid = curIt->second.parentPid;
    for (int depth = 0; depth < 6 && nextPid != 0; ++depth) {
        if (visited.count(nextPid) > 0) {
            break;
        }
        visited.insert(nextPid);

        auto parentIt = procs.find(nextPid);
        if (parentIt == procs.end()) {
            break;
        }
        ancestors.push_back(AncestorInfo{parentIt->second.pid, parentIt->second.name});
        nextPid = parentIt->second.parentPid;
    }

    return ancestors;
}

std::vector<AudioSessionInfo> enumerateActiveSessions(
    IMMDeviceEnumerator* enumerator,
    EDataFlow flow,
    const ProcessMap& procs,
    std::unordered_map<DWORD, std::string>& exeCache) {
    std::vector<AudioSessionInfo> sessions;
    std::unordered_set<DWORD> seenPids;

    ComPtr<IMMDeviceCollection> collection;
    if (FAILED(enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, collection.put())) || !collection) {
        return sessions;
    }

    UINT deviceCount = 0;
    if (FAILED(collection->GetCount(&deviceCount))) {
        return sessions;
    }

    for (UINT d = 0; d < deviceCount; ++d) {
        ComPtr<IMMDevice> device;
        if (FAILED(collection->Item(d, device.put())) || !device) {
            continue;
        }

        ComPtr<IAudioSessionManager2> manager;
        if (FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, manager.putVoid())) || !manager) {
            continue;
        }

        ComPtr<IAudioSessionEnumerator> sessionEnum;
        if (FAILED(manager->GetSessionEnumerator(sessionEnum.put())) || !sessionEnum) {
            continue;
        }

        int sessionCount = 0;
        if (FAILED(sessionEnum->GetCount(&sessionCount)) || sessionCount <= 0) {
            continue;
        }

        for (int s = 0; s < sessionCount; ++s) {
            ComPtr<IAudioSessionControl> ctrl;
            if (FAILED(sessionEnum->GetSession(s, ctrl.put())) || !ctrl) {
                continue;
            }

            AudioSessionState state = AudioSessionStateInactive;
            if (FAILED(ctrl->GetState(&state)) || state != AudioSessionStateActive) {
                continue;
            }

            ComPtr<IAudioSessionControl2> ctrl2;
            if (FAILED(ctrl->QueryInterface(__uuidof(IAudioSessionControl2), ctrl2.putVoid())) || !ctrl2) {
                continue;
            }

            if (ctrl2->IsSystemSoundsSession() == S_OK) {
                continue;
            }

            DWORD pid = 0;
            if (FAILED(ctrl2->GetProcessId(&pid)) || pid == 0) {
                continue;
            }

            if (!seenPids.insert(pid).second) {
                continue;
            }

            AudioSessionInfo info;
            info.pid = pid;
            info.exePath = queryExePath(pid, exeCache);
            info.processName = resolveProcessName(pid, procs, exeCache);
            info.ancestors = resolveAncestors(pid, procs);
            sessions.push_back(std::move(info));
        }
    }

    return sessions;
}

bool isKnownCallWindowClass(std::string_view className) {
    if (className.empty()) return false;
    std::string lower = toLowerAscii(className);
    return lower == "audiownd" ||
           lower == "voiptraywnd" ||
           lower == "voipmainwnd" ||
           lower == "wechatvoipwnd" ||
           lower == "larkaudownd" ||
           lower == "larkaudiownd" ||
           lower == "feishuaudiownd" ||
           lower == "zpcontentviewwndclass" ||
           lower == "zptoolbarparentwndclass" ||
           lower.find("audiownd") != std::string::npos ||
           lower.find("voiptray") != std::string::npos;
}

struct EnumWindowsContext {
    const ProcessMap* procs = nullptr;
    std::unordered_map<DWORD, std::string>* exeCache = nullptr;
    std::vector<WindowInfo>* windows = nullptr;
};

BOOL CALLBACK enumWindowsProc(HWND hwnd, LPARAM lParam) {
    if (!IsWindowVisible(hwnd)) {
        return TRUE;
    }

    auto* ctx = reinterpret_cast<EnumWindowsContext*>(lParam);
    if (!ctx || !ctx->windows) {
        return FALSE;
    }

    // Read window class name (UTF-16 -> UTF-8)
    wchar_t classBuf[256];
    int classLen = GetClassNameW(hwnd, classBuf, static_cast<int>(std::size(classBuf)));
    std::string className = (classLen > 0)
        ? wideToUtf8(std::wstring_view(classBuf, static_cast<size_t>(classLen)))
        : std::string{};

    // Read window title (UTF-16 -> UTF-8)
    std::string title;
    int titleLen = GetWindowTextLengthW(hwnd);
    if (titleLen > 0) {
        // Cap absurdly huge titles just in case.
        int allocLen = (std::min)(titleLen, 4096);
        std::wstring titleBuf(static_cast<size_t>(allocLen) + 1, L'\0');
        int copied = GetWindowTextW(hwnd, titleBuf.data(), allocLen + 1);
        if (copied > 0) {
            title = wideToUtf8(std::wstring_view(titleBuf.data(), static_cast<size_t>(copied)));
        }
    }

    if (title.empty() && !isKnownCallWindowClass(className)) {
        return TRUE;
    }

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) {
        return TRUE;
    }

    WindowInfo info;
    info.pid = pid;
    info.processName = resolveProcessName(pid, *ctx->procs, *ctx->exeCache);
    info.className = std::move(className);
    info.title = std::move(title);
    ctx->windows->push_back(std::move(info));

    return TRUE;
}

std::vector<WindowInfo> enumerateVisibleWindows(
    const ProcessMap& procs,
    std::unordered_map<DWORD, std::string>& exeCache) {
    std::vector<WindowInfo> windows;
    windows.reserve(64);

    EnumWindowsContext ctx;
    ctx.procs = &procs;
    ctx.exeCache = &exeCache;
    ctx.windows = &windows;

    EnumWindows(&enumWindowsProc, reinterpret_cast<LPARAM>(&ctx));
    return windows;
}

void appendSessionArray(std::string& out, const std::vector<AudioSessionInfo>& sessions) {
    out.push_back('[');
    for (size_t i = 0; i < sessions.size(); ++i) {
        if (i > 0) out.push_back(',');
        const auto& s = sessions[i];
        out.append("{\"pid\":");
        out.append(std::to_string(s.pid));
        out.append(",\"processName\":");
        out.append(jsonQuote(s.processName));
        out.append(",\"exePath\":");
        out.append(jsonQuote(s.exePath));
        out.append(",\"ancestors\":[");
        for (size_t a = 0; a < s.ancestors.size(); ++a) {
            if (a > 0) out.push_back(',');
            out.append("{\"pid\":");
            out.append(std::to_string(s.ancestors[a].pid));
            out.append(",\"name\":");
            out.append(jsonQuote(s.ancestors[a].name));
            out.push_back('}');
        }
        out.append("]}");
    }
    out.push_back(']');
}

void appendWindowArray(std::string& out, const std::vector<WindowInfo>& windows) {
    out.push_back('[');
    for (size_t i = 0; i < windows.size(); ++i) {
        if (i > 0) out.push_back(',');
        const auto& w = windows[i];
        out.append("{\"pid\":");
        out.append(std::to_string(w.pid));
        out.append(",\"processName\":");
        out.append(jsonQuote(w.processName));
        out.append(",\"className\":");
        out.append(jsonQuote(w.className));
        out.append(",\"title\":");
        out.append(jsonQuote(w.title));
        out.push_back('}');
    }
    out.push_back(']');
}

std::string buildDetectSnapshotJson(IMMDeviceEnumerator* enumerator, uint32_t osBuild) {
    ProcessMap procs = captureProcessSnapshot();
    std::unordered_map<DWORD, std::string> exeCache;

    auto captureSessions = enumerateActiveSessions(enumerator, eCapture, procs, exeCache);
    auto renderSessions = enumerateActiveSessions(enumerator, eRender, procs, exeCache);
    auto windows = enumerateVisibleWindows(procs, exeCache);

    std::string json;
    json.reserve(4096);
    json.append("{\"osBuild\":");
    json.append(std::to_string(osBuild));
    json.append(",\"captureSessions\":");
    appendSessionArray(json, captureSessions);
    json.append(",\"renderSessions\":");
    appendSessionArray(json, renderSessions);
    json.append(",\"windows\":");
    appendWindowArray(json, windows);
    json.push_back('}');
    return json;
}

}  // namespace

int runDetectCommand(const DetectOptions& options) {
    ComInit com(COINIT_MULTITHREADED);
    if (!com.ok()) {
        emitEventError("com_init_failed", "CoInitializeEx failed: " + formatHResult(com.hr()));
        return 1;
    }

    const uint32_t osBuild = getRealOsBuild();

    ComPtr<IMMDeviceEnumerator> enumerator;
    HRESULT hr = CoCreateInstance(
        __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
        __uuidof(IMMDeviceEnumerator), enumerator.putVoid());
    if (FAILED(hr) || !enumerator) {
        emitEventError("mmdevice_enumerator_failed",
                       "Failed to create IMMDeviceEnumerator: " + formatHResult(hr));
        return 1;
    }

    if (!options.watch) {
        writeStdoutLine(buildDetectSnapshotJson(enumerator.get(), osBuild));
        return 0;
    }

    const DWORD interval = (std::max)(static_cast<DWORD>(options.intervalMs), static_cast<DWORD>(100));

    StopController stopCtrl;
    stopCtrl.startStdinWatcher();

    while (!stopCtrl.isStopped()) {
        writeStdoutLine(buildDetectSnapshotJson(enumerator.get(), osBuild));
        DWORD waitRes = WaitForSingleObject(stopCtrl.eventHandle(), interval);
        if (waitRes == WAIT_OBJECT_0) {
            break;
        }
    }

    stopCtrl.shutdown();
    return 0;
}

}  // namespace mr
