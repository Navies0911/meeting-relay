# Third-Party Notices & Attribution / 开源参考致谢与第三方声明

## Primary Architectural Inspiration / 核心架构参考致谢

**Meeting Relay** is a clean-room implementation written from scratch under the **MIT License**.
Its product workflows, dual-track audio recording concepts, meeting auto-detection state machine, ASR prompt-echo hallucination mitigation (`PromptEcho`), and local-first file storage architecture were heavily inspired by the open-source project:

- **LokalBot** — [https://github.com/stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot) (Licensed under GPL-3.0)

No source code from LokalBot was copied into this repository. Meeting Relay independently re-implements a streamlined business meeting workflow using Electron, React, TypeScript, Tailwind CSS, a standalone clean-room C++20 Windows WASAPI helper, and a Linux PulseAudio/PipeWire adapter targeting Windows 10/11 and Ubuntu 22.04+. We express our sincere gratitude to `@stevyhacker` and all LokalBot contributors for pioneering local-first desktop meeting capture patterns.

**Meeting Relay** 采用 **Clean-Room（净室重构）** 方式从零编写，以 **MIT License** 开源。本项目在商务会议交互闭环、双轨音频采集设计、会议自动感知状态机、ASR 提示词防幻觉过滤以及纯本地文件夹存储结构方面深度参考了开源项目 [stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot)（GPL-3.0）。本仓库未复制任何原项目源码，特此向 LokalBot 作者及社区贡献者致以诚挚感谢。

---

## Third-Party Open-Source Dependencies / 第三方开源组件

Meeting Relay uses the following open-source libraries and runtimes (each governed by its own respective license):

| Component | License | Project URL |
| --- | --- | --- |
| Electron | MIT | https://www.electronjs.org/ |
| React & React DOM | MIT | https://react.dev/ |
| TypeScript | Apache-2.0 | https://www.typescriptlang.org/ |
| Vite | MIT | https://vite.dev/ |
| electron-vite | MIT | https://electron-vite.org/ |
| electron-builder | MIT | https://www.electron.build/ |
| Tailwind CSS | MIT | https://tailwindcss.com/ |
| Lucide React | ISC | https://lucide.dev/ |
| react-markdown & remark-gfm | MIT | https://github.com/remarkjs/react-markdown |
| Vitest | MIT | https://vitest.dev/ |
| SQLite (via Node.js built-in / driver) | Public Domain / MIT | https://www.sqlite.org/ |

### Linux Runtime Utilities (Ubuntu 22.04+)
On Linux, Meeting Relay invokes standard system packages (`pulseaudio-utils` / `pactl` / `parec`, optional `pipewire`, and `libnotify4`) as external OS tools without statically linking GPL/LGPL libraries.
