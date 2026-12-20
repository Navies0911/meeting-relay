#include "devices.h"
#include "util.h"

#include <mmdeviceapi.h>
#include <functiondiscoverykeys_devpkey.h>

#include <string>
#include <vector>

namespace mr {

namespace {

struct AudioDeviceInfo {
    std::string id;
    std::string name;
    bool isDefault = false;
};

std::string getDeviceId(IMMDevice* device) {
    if (!device) return {};
    CoTaskMemPtr<WCHAR> rawId;
    if (SUCCEEDED(device->GetId(rawId.put())) && rawId) {
        return wideToUtf8(rawId.get());
    }
    return {};
}

std::string getDeviceFriendlyName(IMMDevice* device, const std::string& fallbackId) {
    if (!device) return fallbackId;
    ComPtr<IPropertyStore> store;
    if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, store.put())) && store) {
        PropVariantGuard prop;
        if (SUCCEEDED(store->GetValue(PKEY_Device_FriendlyName, prop.get()))) {
            if (prop.value().vt == VT_LPWSTR && prop.value().pwszVal != nullptr) {
                std::string name = wideToUtf8(prop.value().pwszVal);
                if (!name.empty()) {
                    return name;
                }
            }
        }
    }
    return fallbackId;
}

std::string getDefaultDeviceId(IMMDeviceEnumerator* enumerator, EDataFlow flow) {
    ComPtr<IMMDevice> dev;
    ERole primary = (flow == eCapture) ? eCommunications : eConsole;
    ERole secondary = (flow == eCapture) ? eConsole : eCommunications;

    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow, primary, dev.put())) && dev) {
        return getDeviceId(dev.get());
    }
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow, secondary, dev.put())) && dev) {
        return getDeviceId(dev.get());
    }
    return {};
}

std::vector<AudioDeviceInfo> enumerateFlow(IMMDeviceEnumerator* enumerator, EDataFlow flow) {
    std::vector<AudioDeviceInfo> list;
    std::string defaultId = getDefaultDeviceId(enumerator, flow);

    ComPtr<IMMDeviceCollection> collection;
    HRESULT hr = enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, collection.put());
    if (FAILED(hr) || !collection) {
        return list;
    }

    UINT count = 0;
    if (FAILED(collection->GetCount(&count))) {
        return list;
    }

    list.reserve(count);
    for (UINT i = 0; i < count; ++i) {
        ComPtr<IMMDevice> device;
        if (FAILED(collection->Item(i, device.put())) || !device) {
            continue;
        }
        AudioDeviceInfo info;
        info.id = getDeviceId(device.get());
        if (info.id.empty()) {
            continue;
        }
        info.name = getDeviceFriendlyName(device.get(), info.id);
        info.isDefault = (!defaultId.empty() && info.id == defaultId);
        list.push_back(std::move(info));
    }

    // If defaultId was empty (rare) or not marked, leave isDefault as false.
    return list;
}

void appendDeviceArray(std::string& out, const std::vector<AudioDeviceInfo>& devices) {
    out.push_back('[');
    for (size_t i = 0; i < devices.size(); ++i) {
        if (i > 0) out.push_back(',');
        out.append("{\"id\":");
        out.append(jsonQuote(devices[i].id));
        out.append(",\"name\":");
        out.append(jsonQuote(devices[i].name));
        out.append(",\"isDefault\":");
        out.append(devices[i].isDefault ? "true" : "false");
        out.push_back('}');
    }
    out.push_back(']');
}

}  // namespace

int runDevicesCommand() {
    ComInit com(COINIT_MULTITHREADED);
    if (!com.ok()) {
        emitEventError("com_init_failed", "CoInitializeEx failed: " + formatHResult(com.hr()));
        return 1;
    }

    const uint32_t osBuild = getRealOsBuild();
    const bool supportsProcessLoopback = (osBuild >= 20348);

    ComPtr<IMMDeviceEnumerator> enumerator;
    HRESULT hr = CoCreateInstance(
        __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
        __uuidof(IMMDeviceEnumerator), enumerator.putVoid());
    if (FAILED(hr) || !enumerator) {
        emitEventError("mmdevice_enumerator_failed",
                       "Failed to create IMMDeviceEnumerator: " + formatHResult(hr));
        return 1;
    }

    auto microphones = enumerateFlow(enumerator.get(), eCapture);
    auto outputs = enumerateFlow(enumerator.get(), eRender);

    std::string json;
    json.reserve(512);
    json.append("{\"osBuild\":");
    json.append(std::to_string(osBuild));
    json.append(",\"supportsProcessLoopback\":");
    json.append(supportsProcessLoopback ? "true" : "false");
    json.append(",\"microphones\":");
    appendDeviceArray(json, microphones);
    json.append(",\"outputs\":");
    appendDeviceArray(json, outputs);
    json.push_back('}');

    writeStdoutLine(json);
    return 0;
}

}  // namespace mr
