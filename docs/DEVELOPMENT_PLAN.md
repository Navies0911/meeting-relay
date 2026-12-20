# Meeting Relay 开发方案（基于开源项目 LokalBot 调研与净室重构）

> **开源参考致谢**：本项目在产品交互、双轨音频采集、会议自动感知状态机、提示词防幻觉（`PromptEcho`）与本地文件存储结构方面深度参考了开源项目 [stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot)（GPL-3.0）。**Meeting Relay 采用 Clean-Room（净室重构）实现**，聚焦高频商务会议闭环并系统性修复原项目在 Ubuntu 22.04、微信通话检测、中文全文搜索与关键词语料联动上的局限，以 **MIT License** 开源，并在 `README.md`、`NOTICE.md` 及软件「关于」页面中显著标注参考来源。

---

## 一、需求梳理与范围边界

针对商务客户对接高频开会场景，明确核心需求与「做减法」清单：

### 核心必做功能（MVP 完整闭环）
1. **自动感知会议与无感/确认录制**
   - 原生支持：**飞书（Feishu/Lark）**、**微信（WeChat/Weixin）**、**腾讯会议（VooV）**、企业微信、钉钉、Zoom、Teams、浏览器会议标签页（飞书/腾讯会议/Google Meet/Zoom/Teams），并支持用户自定义添加进程名。
   - 录制触发模式：**自动录制（Auto）** / **弹窗询问（Ask，默认）** / **手动录制（Manual）**，且支持按应用独立覆盖策略（自动 / 询问 / 忽略）。
   - 防误触与稳定性：专用会议软件即时启动；飞书/企微等 IM 持续门控；**微信专属「双工音频（麦+外放同时活跃）+ 通话窗口」识别**（避免发语音消息误触发）；支持静音入会检测、15 秒停止防抖、15 分钟长时间静音自动结束、磁盘空间保护（<1 GB 拦截）。
   - 双轨同步录音：分离录制 `mic.wav`（我）与 `system.wav`（对方），每 2 秒刷新 WAV 头防崩溃丢数据；Windows 11 优先使用 **WASAPI Process Loopback** 仅采集目标会议软件声音（Win10 降级全局环回）；Ubuntu 22.04 优先使用 PulseAudio `--monitor-stream` 按应用采集（降级 `@DEFAULT_MONITOR@` / `pw-record`）。
2. **可配置 API 自动转录（ASR）**
   - 兼容所有 OpenAI `/v1/audio/transcriptions` 标准接口，内置常用预设（OpenAI Whisper / `gpt-4o-transcribe`、Groq、硅基流动 SiliconFlow SenseVoice、自托管 Faster-Whisper / whisper.cpp、自定义）。
   - 支持 Base URL、API Key、Model、语言、自定义请求头、**测试连接**、录制后自动转录、导入本地音频转录与断点重试。
   - 双轨分别经自适应能量 VAD 切分为 60–150s 语义分段，默认请求 `verbose_json` 时间戳并自动降级 `json`，集成 **PromptEcho 防幻觉过滤**与**跨轨串音/回声去重**，自动标注「我 / 对方」并支持自定义说话人改名。
3. **可配置 AI API 自动总结**
   - 兼容所有 OpenAI `/v1/chat/completions` 接口（内置 DeepSeek、通义千问、智谱 GLM、Moonshot Kimi、OpenAI、OpenRouter、本地 Ollama、自定义）及 **Anthropic Claude Messages API**。
   - 支持流式输出（SSE）、超长会议 Map-Reduce 分段汇总、时间戳引用跳转、4 套内置商务纪要模板（商务客户沟通纪要 / 通用会议纪要 / 销售跟进与行动项 / 需求与方案评审）+ **用户自定义 Prompt 模板**，以及一键复制/导出 Markdown。
4. **用户语料与关键词库（Keywords & Corpus）**
   - 结构化本地语料库：`标准词（term）`、`误识别名（aliases）`、`业务解释（description）`、`分类（category）`、`启用开关`，支持批量粘贴/JSON/CSV 导入导出。
   - **全链路三处生效**：① 注入 ASR `prompt`（附带防幻觉过滤）；② 可选转写后「别名 → 标准词」确定性纠偏；③ 注入 AI 总结 System Prompt 术语表，确保客户名、产品名与商务黑话精准无误。
5. **纯本地数据存储（硬性要求）**
   - 零账号、零遥测、零云同步；所有音频、转写、纪要、配置、语料全部保存在用户可控的本地目录；API Key 通过系统密钥链加密存储（Ubuntu 最小桌面无密钥链时优雅降级本地加密存储，权限 `0600`）。
   - SQLite WAL + **FTS5 `trigram` 分词器**，原生支持中文任意子串与英文毫秒级全文搜索。
   - 可配置音频留存策略（保留原音 / N 天后仅清理音频保留纪要与转写 / 手动清理）。

### 精简边界（保持高稳定低复杂度）
不内置系统级输入法补全、屏幕截图与 OCR、全局划词动作、内置 CUDA 本地大模型运行时管理器（用户可直接通过 API Base URL 连接本地 Ollama / whisper.cpp）、Agent 模式、云端同步与第三方 CRM/日历强绑定。

---

## 二、跨平台技术架构选型（Windows 10/11 + Ubuntu 22.04）

| 层级 | 选型 | 选型依据 |
| --- | --- | --- |
| **桌面框架与 UI** | **Electron 35 + React 19 + TypeScript 5 + Tailwind CSS v4** | 跨平台渲染一致、支持 Playwright 自动化回归测试，Electron 35 原生兼容 Ubuntu 22.04 (`glibc 2.35`) 与 Windows 10/11。 |
| **构建与测试体系** | **electron-vite + Vite 7 + Vitest 5** | 主进程/预加载/渲染进程一体化编译，热更新快，单测零配置。 |
| **Windows 原生音频/检测引擎** | **独立轻量 C++20 辅助进程** (`meeting-relay-win-helper.exe`) | 直接调用 Win32 COM WASAPI（`IAudioSessionManager2` + Win11 `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK` + Win10 环回降级）+ `CreateToolhelp32Snapshot` 6 层进程树回溯 + `EnumWindows` 窗口探测，NDJSON 协议与主进程通信，崩溃隔离且静态链接 CRT (`/MT`)。 |
| **Ubuntu 22.04 原生音频/检测引擎** | **Node 原生适配 + `pactl` / `parec` + `/proc`** | 兼容 Ubuntu 22.04 默认 **PulseAudio 15.99** 与 **PipeWire-Pulse**；文本解析不依赖 `pactl -f json`；通过 `/proc/<pid>/stat` + `cmdline` 实现 6 层父进程回溯；`parec --monitor-stream=<id>` 实现按应用采集并自动降级 `@DEFAULT_MONITOR@`；零 C 原生编译期依赖。 |
| **本地数据库与安全存储** | **SQLite (`node:sqlite` `DatabaseSync`, WAL + FTS5 `trigram`) + `safeStorage` + 文件系统** | 已在 Electron 35.7.5（Node 22.16.0）实测内置 `node:sqlite` 原生启用 `ENABLE_FTS5` 与 `trigram` 分词器，零原生 C++ 插件编译成本（Win/Ubuntu 22.04 均无 ABI/glibc 冲突）；单场会议自包含文件夹 `meetings/YYYY/MM/dd-slug/` 便于迁移备份。 |
| **打包与线上发布** | **electron-builder + GitHub Actions 双平台矩阵** | `windows-latest` 产出 NSIS 安装包与便携版；`ubuntu-22.04` Runner 产出 `.deb`（声明 `pulseaudio-utils`、`libnotify4` 依赖）与 `.AppImage`，打 Tag 自动发布 GitHub Releases。 |

---

## 三、共享契约与模块化分层

所有进程间契约锁定在 `src/shared/`：
- `src/shared/types.ts`：配置、凭据状态、会议记录与详情、转写分段与纠偏记录、语料库、总结模板、会议检测状态机、双轨录音状态、流式事件与检索结果。
- `src/shared/ipc.ts`：强类型 IPC 通道常量 `IPC_CHANNELS` 与预加载暴露接口 `ElectronAPI` (`window.meetingRelay`)。
- `src/shared/presets.ts`：内置 ASR 预设、AI 预设、会议应用检测规则预设、4 套高质量商务纪要模板及默认配置工厂函数 `createDefaultConfig()`。
- `src/shared/i18n.ts`：简体中文（默认）与英文双语字典与辅助函数。

---

## 四、本地数据目录设计

```text
<DATA_ROOT>/                        # Win: %APPDATA%\MeetingRelay | Linux: ~/.local/share/meeting-relay (可自定义)
├── config.json                     # 非敏感配置（检测策略、API BaseURL/Model、音频留存、界面主题/语言）
├── secrets.enc                     # API Key 加密凭据（OS Keyring / 降级 AES-256-GCM 0600 文件）
├── meeting-relay.sqlite            # SQLite (WAL) — meetings / segments / corpus / templates / FTS5 trigram
└── meetings/
    └── 2026/12/20-1930-feishu-xxxx/
        ├── meta.json               # 会议元数据、来源应用、状态、说话人别名
        ├── mic.wav                 # 16kHz Mono PCM16 麦克风音轨（每 2s 刷新 RIFF 头）
        ├── system.wav              # 16kHz Mono PCM16 会议/系统音轨
        ├── transcript.json         # 结构化双轨转写（带时间戳、说话人、语料纠偏记录）
        ├── transcript.md           # 人类可读转写 Markdown
        ├── summary.md              # AI 总结 Markdown
        ├── notes.md                # 用户手写备注
        └── vocabulary-snapshot.json # 当次会议使用的语料快照
```

---

## 五、UI 设计原则与信息架构

- **设计风格**：克制、通透的现代商务极简风，支持 **浅色（默认）/ 深色** 双主题及 **简体中文（默认）/ English** 切换。
- **极简 3 主区导航**：
  1. **会议工作台**：左侧全文搜索 + 按日期分组的会议列表（来源应用徽章、时长、状态）；右侧标题/元信息栏 + 内嵌双轨波形播放器（点击转写句或时间戳即跳转播放）+ 「AI 纪要 / 对话转写 / 手写备注」三标签页 + 一键复制/导出 Markdown。顶部动态滑出「正在录制 / 检测到会议」悬浮状态条（带双轨实时电平）。
  2. **语料与关键词库**：分类筛选、增删改、批量粘贴/JSON/CSV 导入导出、ASR 与 AI 注入预览。
  3. **设置中心**：5 个清晰面板——「会议感知」「音频与本地存储」「转录 API」「AI 总结与模板」「通用与关于（含 LokalBot 开源致谢）」。
- **系统托盘**：常驻后台持续感知会议，菜单支持快速开始/停止录制、打开主界面、切换感知模式、退出。

---

## 六、分阶段交付路线

1. **阶段 1**：开源调研、需求收敛、本地与仓库环境验证。
2. **阶段 2**：仓库初始化、Electron+React+TS+Tailwind 脚手架、共享类型契约锁定、图标管线、SQLite FTS5 验证；同步编译并实测 Windows C++20 WASAPI 辅助进程。
3. **阶段 3**：并行实现 ① 本地存储、语料库与 ASR/AI 流水线引擎；② 跨平台会议感知状态机 + 双轨录制与系统托盘；③ 现代商务极简前端 UI。
4. **阶段 4**：Vitest 单元/集成测试 + Playwright 真实 Electron 端到端与深浅色视觉截图验收。
5. **阶段 5**：Windows 安装包实测 + GitHub Actions（`windows-latest` & `ubuntu-22.04`）自动构建与 Release 发布。
