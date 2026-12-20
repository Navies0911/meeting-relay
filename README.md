# Meeting Relay

> **纯本地、跨平台商务会议自动感知、双轨录制、可配置 API 转录与 AI 总结桌面应用**
>
> *Local-first cross-platform desktop app for automatic meeting detection, synchronized dual-track audio recording, configurable ASR transcription, custom vocabulary correction, and AI meeting summarization.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20%7C%20Ubuntu%2022.04%2B-0f766e.svg)](#平台支持与系统要求--platform-support)

> **开源参考致谢 / Attribution**: 本项目在产品交互、双轨音频采集、会议自动感知状态机、ASR 提示词防幻觉（`PromptEcho`）与纯本地文件存储结构方面深度参考了开源项目 **[stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot)**。Meeting Relay 采用 **Clean-Room（净室重构）** 独立实现，聚焦高频商务沟通闭环，原生修复并优化了 Ubuntu 22.04 兼容性、微信语音/视频通话防误触识别、中文全文检索及结构化关键词语料联动，以 **MIT License** 开源。详见 [NOTICE.md](./NOTICE.md)。

---

## 核心特性 / Key Features

1. **自动感知会议与防误触录制 / Automatic Meeting Detection**
   - 原生支持 **飞书（Feishu/Lark）**、**微信（WeChat/Weixin）**、**腾讯会议（VooV）**、**企业微信（WeCom）**、**钉钉（DingTalk）**、**Zoom**、**Microsoft Teams** 与 **浏览器会议标签页**（Google Meet / 飞书网页版 / 腾讯会议网页版 / Zoom / Teams），支持自定义添加进程名。
   - 三种触发模式：**自动录制（Auto）** / **弹窗询问（Ask，默认）** / **手动录制（Manual）**，支持按应用独立配置覆盖策略（自动 / 询问 / 忽略）。
   - 针对高频场景专门优化：微信双工音频（麦克风+外放同时活跃）+ 通话窗口识别避免发语音误触；支持静音入会检测、15 秒停止防抖、长时间静音自动停止与低磁盘空间保护。
2. **高可靠双轨同步录音 / Synchronized Dual-Track Recording**
   - 同步录制 **麦克风（`mic.wav`，我）** 与 **会议/系统声音（`system.wav`，对方）** 为 16 kHz Mono PCM16 WAV，每 2 秒刷新 RIFF 头并落盘，意外断电/崩溃也不丢失已录音频。
   - **Windows 11**：优先使用 WASAPI **Process Loopback** 仅采集目标会议进程树声音（Win10 自动降级全局系统环回）。
   - **Ubuntu 22.04+**：基于 PulseAudio (`pactl` / `parec --monitor-stream`) 与 PipeWire-Pulse 兼容层按应用采集音频，并自动降级 `@DEFAULT_MONITOR@`。
3. **可配置 API 自动转录（ASR） / Configurable ASR Transcription**
   - 兼容所有 OpenAI `/v1/audio/transcriptions` 标准接口，内置常用预设：**OpenAI Whisper**、**OpenAI GPT-4o Transcribe**、**Groq Whisper**、**硅基流动 SiliconFlow SenseVoice**、**本地 Faster-Whisper / whisper.cpp** 及完全自定义（Base URL / API Key / Model / 语言 / 自定义请求头 / 测试连接）。
   - 自适应能量 VAD 语义切分（60–150s）、`verbose_json` 时间戳自动降级、`PromptEcho` 幻觉过滤与跨轨串音去重，自动标注「我 / 对方」并支持说话人一键改名。
4. **可配置 AI API 流式总结与模板 / Streaming AI Summarization**
   - 兼容所有 OpenAI `/v1/chat/completions` 接口（内置 **DeepSeek**、**通义千问 DashScope**、**智谱 GLM**、**Moonshot Kimi**、**OpenAI**、**OpenRouter**、**本地 Ollama**、自定义）以及 **Anthropic Claude Messages API**。
   - 支持 SSE 流式输出、超长会议 Map-Reduce 分段汇总、点击时间戳跳转对应录音位置；内置 4 套商务纪要模板（商务客户沟通纪要 / 通用会议纪要 / 销售跟进与行动项 / 需求与方案评审）+ 自定义模板管理，一键复制/导出 Markdown。
5. **结构化关键词与商务语料库 / Structured Domain Corpus**
   - 管理客户名称、产品术语、行业黑话的 `标准词 + 误识别别名 + 业务说明 + 分类`，支持批量粘贴及 JSON/CSV 导入导出。
   - **全链路三处生效**：注入 ASR 提示词 → 转写后确定性别名纠偏 → 注入 AI 总结术语表。
6. **100% 本地数据存储 / Strict Local-First Privacy**
   - 零账号、零遥测、零云端上传（仅在您显式触发或开启自动转录/总结时调用您配置的 API）。
   - API Key 经系统密钥链加密（`Electron safeStorage`，无密钥链环境自动降级为 `0600` 本地 AES-256-GCM 加密文件）。
   - SQLite WAL + **FTS5 `trigram` 分词器**，实现中文任意子串与英文毫秒级全文搜索；支持可配置的音频定期清理策略（保留转写与纪要）。

---

## 本地数据目录结构 / Local Data Layout

默认存储路径（可在设置中自定义）：
- **Windows**: `%APPDATA%\MeetingRelay`
- **Ubuntu / Linux**: `~/.local/share/meeting-relay`

```text
<DATA_ROOT>/
├── config.json                      # 非敏感应用配置
├── secrets.enc                      # 加密存储的 API Keys
├── meeting-relay.sqlite             # SQLite (WAL + FTS5 trigram 全文检索)
└── meetings/
    └── 2026/12/20-1930-feishu-xxxx/
        ├── meta.json                # 会议元数据、状态、说话人别名
        ├── mic.wav                  # 16kHz Mono PCM16 麦克风轨道
        ├── system.wav               # 16kHz Mono PCM16 对方/系统轨道
        ├── transcript.json          # 结构化双轨转写（含时间戳与术语纠偏记录）
        ├── transcript.md            # 可读转写 Markdown
        ├── summary.md               # AI 会议纪要 Markdown
        ├── notes.md                 # 手写备注
        └── vocabulary-snapshot.json # 本场会议生效的语料快照
```

---

## 平台支持与系统要求 / Platform Support

| 平台 | 支持版本 | 原生音频与会议检测机制 | 安装包格式 |
| --- | --- | --- | --- |
| **Windows** | Windows 10 (1903+) / Windows 11 (x64) | 内置轻量 C++20 辅助进程 `meeting-relay-win-helper.exe`（WASAPI Process Loopback / 系统环回 + 进程树回溯 + 窗口探测） | NSIS 安装包 (`.exe`)、便携版 (`.exe`) |
| **Linux** | Ubuntu 22.04 LTS+ (`glibc >= 2.35`, x64) | `pactl` / `parec` (PulseAudio 15.99 & PipeWire-Pulse) + `/proc` 进程树回溯 + `libnotify4` | `.deb`、`.AppImage` |

---

## 快速开始（开发与构建） / Development & Build

### 前置条件 / Prerequisites
- **Node.js** `>= 22.14` & **npm** `>= 10`
- **Windows 原生助手编译**（仅 Windows 需要）：Visual Studio 2022 Build Tools（C++ 桌面开发组件 + Windows 11 SDK）、CMake `>= 3.24`
- **Ubuntu 22.04 运行/测试依赖**：`sudo apt install pulseaudio-utils libnotify4`

### 安装与运行 / Install & Run

```bash
# 1. 安装 Node 依赖
npm install

# 2. (Windows) 编译原生 WASAPI 音频/会议探测助手
powershell -ExecutionPolicy Bypass -File native/win-helper/build.ps1

# 3. 启动开发模式
npm run dev

# 4. 类型检查、单元测试与生产构建
npm run typecheck
npm test
npm run build
```

### 打包安装包 / Packaging

```bash
# Windows NSIS + Portable (x64)
npm run package:win

# Ubuntu 22.04+ .deb + .AppImage (x64)
npm run package:linux
```

---

## 架构文档 / Architecture

完整开发方案、模块拆分与设计决策请参阅 [docs/DEVELOPMENT_PLAN.md](./docs/DEVELOPMENT_PLAN.md)。

---

## 开源协议与致谢 / License & Acknowledgments

- 本项目以 [MIT License](./LICENSE) 开源发布。
- 再次向 **[stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot)** 致以诚挚谢意，完整声明见 [NOTICE.md](./NOTICE.md)。
