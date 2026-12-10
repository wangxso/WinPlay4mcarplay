# WinPlay 无头自动化测试台架架构方案（WinPlay Bench）

> **实施状态（Phase 1–4）**：纯 Node Runner、共享 `BenchReceiverCore` / 有线 USB、Profile 行为下沉、Electron 桌面产品移除、decode-sample、L2 Loopback Mock Suite、四维覆盖率与 Daemon 均已落地。Windows 真机物理链路与 8 小时无人值守夜跑仍需外部台架验收。验收入口见 [HEADLESS-BENCH-PHASE1.md](./HEADLESS-BENCH-PHASE1.md)、[HEADLESS-BENCH-PHASE2.md](./HEADLESS-BENCH-PHASE2.md)、[HEADLESS-BENCH-PHASE3.md](./HEADLESS-BENCH-PHASE3.md)、[HEADLESS-BENCH-DAEMON.md](./HEADLESS-BENCH-DAEMON.md)。

- **文档状态**：定稿（Architecture Baseline）
- **适用范围**：WinPlay 测试台架演进与重构（面向无人值守、CI/CD 全量自动化、矩阵回归与覆盖率度量）
- **Phase 1 实施状态**：已落地（纯 Node Runner / protocol-only Sink / 声明式配置 / Control+SSE / Hook / 只读观测页），见 [HEADLESS-BENCH-PHASE1.md](./HEADLESS-BENCH-PHASE1.md)
- **Phase 3 实施状态**：已落地（Mock Sender / Strict 负向矩阵 / decode-sample / 四维覆盖率），见 [HEADLESS-BENCH-PHASE3.md](./HEADLESS-BENCH-PHASE3.md)
- **Phase 4 Daemon 状态**：已实现本机假引擎验收，Windows 真机 8 小时无人值守夜跑待外部执行，见 [HEADLESS-BENCH-DAEMON.md](./HEADLESS-BENCH-DAEMON.md)
- **关联文档**：
  - [TEST-BENCH.md](./TEST-BENCH.md)
  - [SCENARIO-BENCH.md](./SCENARIO-BENCH.md)
  - [VEHICLE-REGRESSION.md](./VEHICLE-REGRESSION.md)
  - [HEADLESS-BENCH-PHASE1.md](./HEADLESS-BENCH-PHASE1.md)
  - [HEADLESS-BENCH-DAEMON.md](./HEADLESS-BENCH-DAEMON.md)

---

## 1. 定位与边界决策

### 1.1 总体目标

彻底舍弃 WinPlay 面向终端桌面用户的交互式软件形态（Electron 设置面板、系统托盘、自动更新、Windows 桌面媒体窗口等），将其重构为**纯无头（Headless-First）、声明式、可编排的纯 Node.js 自动化测试台架（`WinPlay Bench`）**，专门服务于：

1. **无人值守运行**：在无显示器、锁屏、RDP 断开或纯命令行工控机/CI 环境中稳定 7×24 执行与夜跑（Soak）。
2. **全协议与矩阵自动化**：无线（Hotspot / LAN）与有线（USB NCM）统一接入同一套台架底座，全量覆盖 `vehicle-profiles/`、`scenarios/` 与故障注入模型。
3. **可量化覆盖率**：产出包含代码覆盖率、车型 Profile 矩阵、协议能力与故障/Strict 规则命中率的四维覆盖率报告。

### 1.2 明确架构边界

1. **极简只读 Web 观测页（保留旁路观测，绝不耦合控制）**：
   - 台架仅按需挂载一个纯静态只读 Web 页面，消费只读 API 与聚合后的 SSE 事件流，供人工抽查或大屏值守。
   - 不包含任何桌面窗口、不提供修改运行参数的写操作、不对核心协议栈与证据写入施加任何背压。
2. **标准外部 Hook 与编排接口（不内置手机私有控制逻辑）**：
   - 本仓库**不内置 `adb` 脚本或 `mcarplay` 私有驱动逻辑**，仅定义标准化的 **Control & Telemetry HTTP/SSE API** 与 **外部 Hook 契约（CLI 命令 / Webhook）**。
   - 真机端与桌面台架端的协同调度（如触发 `mcarplay` 发起/断开连接、设备池分配、矩阵调度、回收对端日志）统一由上层调度机通过本仓库提供的标准接口完成。

---

## 2. 现状诊断：必须舍弃的桌面产品包袱

基于当前仓库实现，现有台架本质上是“寄生在 Electron 桌面软件上的功能插件”，存在以下阻碍无人值守与覆盖测试的根因耦合：

1. **Electron GUI 主进程生命周期绑死（[src/main.cjs](../src/main.cjs)）**
   - 无人值守启动 live 场景仍需等待主设置窗口完成加载（`main.webContents.once('did-finish-load')`），并连带初始化系统托盘、自动更新检查、Windows 系统媒体同步、USB 轮询与单实例锁。
   - 锁屏、无物理显示器、RDP 会话切换或渲染器背压/异常退出（如历史上的 `audioHost` 与主 UI 背压问题）均可能打断测试或制造环境假失败。
2. **隐式本地状态与交互式配置依赖**
   - 配置保存在加密的本地文件 `settings.dpapi`（[src/engine/storage.ts](../src/engine/storage.ts)）中，导入认证材料依赖 `dialog.showOpenDialog`。
   - 跨轮运行状态（如 `testBenchMfi32SilentSeen`、`testBenchMfi20Accepted`、`lastBluetooth`、`lastUsb`）隐式持久化，导致无法保证“同一份测试输入 = 100% 可复现运行”。
3. **媒体校验与桌面窗口/声卡强耦合（[src/ui/video.js](../src/ui/video.js)、[src/ui/audio.js](../src/ui/audio.js)）**
   - 验证视频首帧与 `SCREEN_RECOVERY_BLACK_FRAME`（16×16 像素采样）依赖创建 Win32 `BrowserWindow` 与 HWND 像素对齐；音频路径依赖隐藏 Electron 渲染进程与本机声卡设备，无法在无声卡/无头环境中稳定隔离运行。
4. **三套台架体系割裂，且有线模式游离在台架之外**
   - 旧版硬编码兼容分支（`chery-149`、`mbux-main-screen`、`vw3161-mfi`、`carletter-mrkkoo`）散落在 [src/main.cjs](../src/main.cjs) 与 [src/engine/run.ts](../src/engine/run.ts) 中，未彻底收口为声明式配置。
   - [scripts/winplay-vehicle-bench.cjs](../scripts/winplay-vehicle-bench.cjs) 仅向 `StrictConformanceMonitor` 喂入合成事件，未经过真实 TCP/UDP Socket 与 `CpStack`。
   - [scripts/winplay-live-bench.cjs](../scripts/winplay-live-bench.cjs) 依赖 `delayMs` 盲等，缺少事件驱动能力；Strict 报告（`bench-runs/strict/`）与 Scenario 证据（`bench-runs/<run>/`）分散落盘。
   - 有线接收端（[src/wired/receiver.cjs](../src/wired/receiver.cjs)）自成一套简化逻辑，未接入 `vehicle-profiles`、`FaultAdapter` 与 `StrictConformanceMonitor`。
5. **缺乏多维覆盖率度量**
   - 尚无机制统计“哪些车型 Profile、协议能力、故障动作及 Strict 规则已经在真实 Socket / 真机回归中得到实际验证”。

---

## 3. 目标分层架构（Pure Node.js 四层无头架构）

彻底移除 Electron 作为台架运行时的角色，以 **Pure Node.js** 构建四层架构：

```mermaid
flowchart TB
    subgraph L4["L4 证据链与覆盖率层 (Evidence & Coverage)"]
        EVID["统一 Run Artifact 目录\nmanifest + trace + conformance + summary + external"]
        COV["4 维覆盖率汇总器\nV8代码 / 车型Profile / 协议能力 / 故障与Strict规则"]
    end

    subgraph L3["L3 外部编排与验证层 (Orchestration & Verification)"]
        ORCH["上层调度机 (外部)\n设备池 / Matrix 调度 / 真机端 mcarplay 控制"]
        HOOK["标准外部 Hook 执行器\nCLI Command + Webhook (winplay-bench-hook/v1)"]
        MOCK["内置 L2 Mock Sender (CI 无真机)\n真实 TCP/UDP 协议闭环 + 负向变异"]
    end

    subgraph L2["L2 台架控制平面 (Headless Bench Runner / Daemon)"]
        API["Control & Telemetry API\nHTTP 控制 + SSE 事件流 + 确定性退出码"]
        OBS["极简只读 Web 观测页 (--observer)\n纯静态页面 + readToken + 1Hz 聚合"]
        CTRL["统一运行控制器\nPreflight + ScenarioRunner + StrictMonitor + EvidenceSink"]
        CFG["声明式 Run Spec & 隔离状态目录\n零 DPAPI / 零全局设置污染"]
    end

    subgraph L1["L1 纯 Node 协议与媒体引擎 (BenchReceiverCore)"]
        TRANS["统一传输适配器\nWireless (Hotspot/LAN) + Wired (USB NCM)"]
        STACK["CarPlay 协议栈 + FaultAdapter\nCpStack / iAP2 / Discovery / VehicleProfiles"]
        SINK["三级可插拔 Media Sink\nprotocol-only (默认) / decode-sample / capture"]
    end

    ORCH -->|"声明式 run.json / HTTP+SSE"| API
    ORCH <-->|"标准生命周期回调"| HOOK
    API --> OBS
    CTRL --> HOOK
    CFG --> CTRL
    CTRL --> STACK
    MOCK -.->|"Loopback TCP/UDP"| TRANS
    TRANS --> STACK
    STACK --> SINK
    CTRL --> EVID
    EVID --> COV
```

### 3.1 仓库组件去留与重构清单

| 处理策略 | 涉及文件 / 模块 | 演进方向 |
| --- | --- | --- |
| **直接舍弃** | 桌面设置 UI（`src/ui/index.html`、`src/ui/app.js`、`src/ui/style.css`、`src/ui/bench.css`、`src/ui/i18n.js`、`src/ui/donation/`）、视频/音频桌面窗口（`src/ui/video.*`、`src/ui/audio.*`、`src/ui/capture-worklet.js`）、关闭与托盘交互（[src/close-behavior.cjs](../src/close-behavior.cjs)）、自动更新（[src/updates.cjs](../src/updates.cjs)）、系统媒体同步（[src/system-media.cjs](../src/system-media.cjs)）、MacPlay 桌面后端（`src/mac/`）、窗口像素原生模块（[native/window-sizing.cpp](../native/window-sizing.cpp)、[native/MediaBridge.cs](../native/MediaBridge.cs)）、NSIS 安装包链路（[scripts/installer.nsh](../scripts/installer.nsh)、[scripts/export-installer.ps1](../scripts/export-installer.ps1) 等） | 归档或移除，主干不再维护终端桌面产品形态与 `electron-builder` 打包链路 |
| **重构解耦** | [src/main.cjs](../src/main.cjs)、[src/engine/run.ts](../src/engine/run.ts)、[src/wired/receiver.cjs](../src/wired/receiver.cjs)、[src/engine/auth.ts](../src/engine/auth.ts)、[src/engine/storage.ts](../src/engine/storage.ts)、[src/test-bench-launch.cjs](../src/test-bench-launch.cjs) | 替换为纯 Node `src/bench/*` 入口；抽取共享 `BenchReceiverCore`；废除 DPAPI 隐式全局配置 |
| **核心保留并增强** | `src/engine/protocol/*`、`src/engine/bench/*`、`vehicle-profiles/`、`scenarios/`、[src/engine/vehicleProfiles.ts](../src/engine/vehicleProfiles.ts)、[src/engine/media.ts](../src/engine/media.ts)、[src/diagnostic-redactor.cjs](../src/diagnostic-redactor.cjs)、`native/Platform.cs`（BT/WLAN）与 `native/usb/*`（USB 桥接） | 作为纯无头台架协议、故障注入、合规检查与底层硬件桥接的核心资产继续演进 |

---

## 4. 核心模块详细设计

### 4.1 纯 Node 无头协议引擎与可插拔媒体 Sink

1. **无线与有线统一底座（`BenchReceiverCore`）**
   - 将 [src/engine/run.ts](../src/engine/run.ts)（无线）与 [src/wired/receiver.cjs](../src/wired/receiver.cjs)（有线）中重复的 `CpStack`、MFi 认证、视频/音频管理、HID 注入、心跳与断开恢复逻辑抽取为统一的 `BenchReceiverCore`。
   - 无线（Hotspot / LAN）和有线（USB NCM）仅以标准 `TransportAdapter` 接入：
     - 统一输出会话生命周期事件与观测事件到 `ScenarioRunner` 和 `StrictConformanceMonitor`；
     - 让**有线 CarPlay 完整支持所有 `vehicle-profiles`、故障注入与 Strict Conformance 检查**。
2. **清除硬编码兼容分支**
   - 废除分散在引擎与主进程中的 `carletter-mrkkoo`（RECORD 后 650ms 复位）、`vw3161-mfi`（32 字节静默与 20 字节通过）、`mbux-main-screen`（桌面驻留与重进）及 `chery-149` 特判分支。
   - 全部统一沉淀为声明式的 `vehicle-profiles/*.json` 能力描述与 `scenarios/*.json` 步进规则/故障动作。
3. **三级可插拔 Media Sink（彻底脱离 Chromium WebCodecs 与声卡）**
   - **`protocol-only`（默认，极速且 100% 无头）**：
     - 视频端在纯 Node 中完成 AVCC 解析、SPS/PPS/IDR/B 帧识别、分辨率检查、`framePtsUs` 单调性检查，并按配置节奏回发 `video-ack` 模拟可控背压（支持通过故障规则调节 ACK 延迟）。
     - 音频端在纯 Node 中完成 UDP 包解密（ChaCha20-Poly1305）、帧格式校验、采样率/通道校验、`MainAudio` 归属检查与媒体时钟漂移测算后静音丢弃。
     - 无需显示器、无需 GPU、无需声卡、不因桌面渲染背压污染协议观测结果。
   - **`decode-sample`（按需真像素验黑屏）**：
     - 仅在关键节点（如首帧到达、`screen.returned` 恢复后）将 SPS + PPS + IDR 喂给外部轻量 `ffmpeg` 子进程解码 1 帧并做 16×16 像素亮度采样，完成 `SCREEN_RECOVERY_BLACK_FRAME` 实像素校验，并保留静态 PNG 样本到当前 Run 证据目录。
   - **`capture`（排障抓包模式）**：
     - 支持按需将原始 H.264 Annex-B 与解密后的 PCM/AAC 写入当前 Run 目录，或启用内存中环形缓冲仅在发生 `StrictViolation` / 失败时落盘最近 N 秒媒体样本。

---

### 4.2 声明式运行契约与运行态隔离（Zero Hidden State）

#### 1. 全声明式 Run 配置文件（`winplay-bench-run/v1`）

每次运行以一份自包含的 JSON 作为唯一真相来源（CLI 参数可覆盖局部字段），彻底取代 `settings.dpapi`：

```json
{
  "schema": "winplay-bench-run/v1",
  "runId": "nightly-20261210-001",
  "profile": "40-chery-149",
  "scenario": "scenarios/205-media-touch-recovery.json",
  "strict": true,
  "mediaMode": "protocol-only",
  "transport": {
    "type": "wireless-hotspot",
    "interface": "auto",
    "targetBluetooth": "AA:BB:CC:DD:EE:FF",
    "targetUsb": null,
    "ssid": null,
    "passwordRef": null
  },
  "auth": {
    "keyPath": "C:/bench-secrets/identity.pk8",
    "certPath": "C:/bench-secrets/certificate.p7b"
  },
  "state": {
    "mode": "ephemeral",
    "seedFrom": null
  },
  "timeouts": {
    "preflightMs": 10000,
    "handshakeMs": 25000,
    "firstFrameMs": 15000,
    "runTotalMs": 120000
  },
  "hooks": {
    "onReceiverReady": [
      {
        "type": "cli",
        "command": ["pwsh", "-NoProfile", "-File", "C:/orchestrator/hooks/on-ready.ps1"],
        "timeoutMs": 15000,
        "onError": "fail-run"
      }
    ],
    "onRunCompleting": [
      {
        "type": "webhook",
        "url": "http://127.0.0.1:9000/hooks/winplay",
        "secretEnv": "ORCH_WEBHOOK_SECRET",
        "timeoutMs": 20000,
        "retries": 2,
        "onError": "warn"
      }
    ]
  },
  "outputDir": "C:/bench-runs/nightly-20261210"
}
```

#### 2. 安全、隔离与确定性退出码

- **认证材料访问**：支持直接指定受控路径或环境变量引用，配合 Windows `icacls` 限定仅运行服务账号可读；延续 [src/diagnostic-redactor.cjs](../src/diagnostic-redactor.cjs) 与 [src/engine/bench/evidenceSink.ts](../src/engine/bench/evidenceSink.ts) 的脱敏规则，私钥、证书、Wi-Fi 密码、Bearer Token 绝不写入日志、事件流与证据文件。
- **Run 级状态隔离（`stateDir`）**：
  - `mode: "ephemeral"`（默认）：每次运行生成独立临时身份/配对状态目录，跑完即清理，绝不污染下一轮。
  - `mode: "persistent"` + `seedFrom`：当需要测试“多轮 MFi 挑战回退”或“已配对快速回连”时，由配置显式指定状态目录或从前置 Run 复制初始状态。
- **确定性退出码规范**：

| 退出码 | 类别 | 含义与上层调度机处理建议 |
| --- | --- | --- |
| `0` | `PASS` | Scenario 所有断言通过，且 Strict Mode（若开启）零违规 |
| `1` | `PRODUCT_FAIL` | 触发 Scenario 断言失败、步骤失败或 `StrictViolation` |
| `2` | `ENV_ERROR` | Preflight 失败、端口被占、热点/Wi-Fi 未就绪、蓝牙/USB 目标缺失、认证文件无效、Hook 强制中止 |
| `3` | `TIMEOUT` | 握手超时、首帧超时或场景总运行超时 |

- **进程与资源看门狗（Watchdog）**：无论正常结束、断言失败还是超时/收到 `SIGINT`/`SIGTERM`，台架必须保证按顺序回收 `WinPlay.Platform.exe` / Apple 桥接子进程、TCP `17000`、音频 UDP 端口及 mDNS 句柄，防止单轮异常阻断后续矩阵运行。

---

### 4.3 升级 Control & Telemetry API 与极简只读 Web 观测页

#### 1. Control & Telemetry HTTP/SSE 接口

延续并升级现有的 loopback 控制端（默认绑定 `127.0.0.1:0` 或指定端口），通过**双 Token 权限隔离**区分“编排写控制”与“观测只读”：

- `controlToken`（读写权限，仅供上层调度机使用）：允许访问全部端点；
- `readToken`（只读权限，供 Web 观测页与监控脚本使用）：仅允许访问 `GET /v1/status`、`GET /v1/events` 及静态观测资源。

| 方法与路径 | 权限 | 用途说明 |
| --- | --- | --- |
| `GET /v1/status` | `readToken` / `controlToken` | 返回当前 Run 状态、Profile/Scenario 元信息、当前生成代数（generation）、激活故障、实时统计与最新合规摘要 |
| `GET /v1/events` | `readToken` / `controlToken` | **SSE 实时事件流**，推送协议关键节点、步骤状态、故障动作、Strict 违规与 1Hz 聚合指标；让上层彻底替代 `delayMs` 盲等 |
| `POST /v1/control` | `controlToken` | 执行运行时动作：`step`、`event`、`borrow-screen`、`viewArea`、`audio-focus`、`hid`、`network-condition`、`fault` |
| `POST /v1/metadata` | `controlToken` | 允许上层调度机回填对端元信息（如 `mcarplay` 版本 SHA、测试机型号、外部产物索引）写入 `manifest.json` |
| `POST /v1/complete` | `controlToken` | 上层主动触发优雅收尾，执行 `onRunCompleting` Hook 并落盘最终证据包 |
| `POST /v1/abort` | `controlToken` | 立即中止当前运行并回收所有传输资源 |
| `GET /observer` | `readToken`（需开启 `--observer`） | 提供极简只读 Web 观测页静态资源（`src/observer/`） |

#### 2. 极简只读 Web 观测页设计（零框架、零背压）

- **启用方式**：默认关闭；启动时传入 `--observer`（或配置开启）才挂载 `src/observer/`（纯原生 HTML + CSS + JS，无构建链、无 Electron、无第三方前端依赖）。
- **零背压保证**：
  - 高频事件（`video.frame`、`audio.packet`）**绝不逐条通过 SSE 推送**，仅在台架侧按 `1 Hz` 聚合为 `metrics.snapshot` 事件推送。
  - 每个 SSE 连接维护有界写队列；一旦客户端读取缓慢或断开，服务端直接丢弃旧聚合帧或关闭该 SSE 连接，**绝不阻塞 `CpStack`、`FaultAdapter` 与 `EvidenceSink`**。
- **页面信息结构（仅 4 个只读区块）**：
  1. **Run 状态条**：`runId`、生命周期状态（`preflight` / `ready` / `handshaking` / `streaming` / `completing` / `passed` / `failed` / `timed-out` / `env-error`）、`profile`、`scenario`、`transport`、已耗时与剩余超时倒计时。
  2. **实时指标卡片**：握手耗时、首帧耗时、接收 FPS / 视频分辨率 / 活跃 `ViewArea`、IDR 响应延迟、音频编码/采样率/时钟漂移、当前激活故障规则。
  3. **结构化事件流**：支持按 `protocol` / `fault` / `strict` / `hook` 过滤显示，命中 `StrictViolation` 自动高亮并置顶汇总。
  4. **静态采样帧预览（可选）**：仅在 `mediaMode=decode-sample` 且触发首帧或黑屏恢复采样时，只读展示最新一张抽帧 PNG 与非黑像素占比，不做实时解码绘制。

---

### 4.4 标准外部 Hook（CLI 命令 / Webhook）与上层调度机编排契约

上层调度机可采用 **API 主动拉模式（SSE + Control API）**、**外部 Hook 推模式（CLI / Webhook）**，或两者混合驱动整套真机与台架协同闭环：

```mermaid
sequenceDiagram
    participant Orch as 上层调度机 (Matrix / 设备池)
    participant Bench as WinPlay Bench (纯Node台架)
    participant Hook as 外部 Hook (CLI / Webhook)
    participant Phone as mcarplay (由上层/Hook控制)

    Orch->>Bench: winplay-bench run --config run.json
    Bench->>Bench: Preflight 预检 (端口/网卡/蓝牙/USB/认证)
    Bench->>Hook: onReceiverReady (端口/mDNS/BT 已就绪)
    Hook->>Phone: 触发 mcarplay 发起连接
    Phone-->>Bench: BT/USB + RTSP + Video/Audio 建立
    Bench->>Hook: onSessionEstablished (首帧到达)
    Orch->>Bench: GET /v1/events (SSE) & POST /v1/control (借屏/ViewArea/故障/HID)
    Bench-->>Hook: onViolation (可选: 命中 Strict 违规即刻打点)
    Orch->>Bench: POST /v1/complete (或达到 soak/断言完成)
    Bench->>Hook: onRunCompleting (阻塞等待: 通知断开并回收对端日志)
    Hook->>Phone: 断开 mcarplay 并写入 externalArtifactsDir
    Hook->>Bench: POST /v1/metadata (可选: 回填 mcarplay SHA/版本)
    Hook-->>Bench: exit 0 / HTTP 200
    Bench->>Bench: 落盘 manifest + trace + conformance + summary
    Bench->>Hook: onRunFinished (最终裁决 + 证据路径)
    Bench-->>Orch: 退出码 0 / 1 / 2 / 3
```

#### 1. 标准生命周期 Hook 节点

| Hook 名称 | 触发时机 | 执行模式 | 典型用途（上层调度机 / 外部脚本） |
| --- | --- | --- | --- |
| `onPreflightFailed` | 启动前环境预检失败 | 非阻塞（超时即放弃） | 上报告警、隔离故障工控机节点或触发宿主机自愈 |
| `onReceiverReady` | 网络/蓝牙/USB 与 Control API 就绪，等待对端接入 | 可配置阻塞或异步 | 拉起对端 `mcarplay` 发起连接 |
| `onSessionEstablished` | `pair-verify` 完成且首帧到达 | 异步非阻塞 | 标记会话建立完成，开始下发测试激励动作 |
| `onFaultApplied` | 注入的故障规则实际命中协议流量 | 异步非阻塞 | 与对端日志时间戳做故障对齐打点 |
| `onViolation` | `StrictConformanceMonitor` 捕获协议违规 | 异步非阻塞 | 触发对端即时抓现场（如 `logcat` / 状态快照） |
| `onRunCompleting` | 收到 `complete` 或超时收尾、关闭传输层前 | **同步阻塞（受 `timeoutMs` 约束）** | 通知 `mcarplay` 断开并将对端日志/录像写入 `externalArtifactsDir` |
| `onRunFinished` | 所有证据与汇总 JSON 落盘完毕后 | 可配置阻塞（受 `timeoutMs` 约束） | 上报测试结果、触发覆盖率汇总或推进矩阵下一轮 |

#### 2. 统一 Payload 契约（`winplay-bench-hook/v1`）

CLI 命令的 `stdin` 与 Webhook 的 HTTP `POST` 请求体使用完全一致的 JSON Schema（严禁包含认证私钥、Wi-Fi 密码或 `controlToken`）：

```json
{
  "schema": "winplay-bench-hook/v1",
  "hook": "onReceiverReady",
  "runId": "nightly-20261210-001",
  "timestamp": "2026-12-10T15:05:00.123Z",
  "state": "ready",
  "profileId": "40-chery-149",
  "scenarioId": "205-media-touch-recovery",
  "transport": "wireless-hotspot",
  "endpoints": {
    "statusUrl": "http://127.0.0.1:54321/v1/status",
    "eventsUrl": "http://127.0.0.1:54321/v1/events",
    "observerUrl": "http://127.0.0.1:54321/observer"
  },
  "paths": {
    "runDir": "C:/bench-runs/nightly-20261210/nightly-20261210-001",
    "externalArtifactsDir": "C:/bench-runs/nightly-20261210/nightly-20261210-001/external"
  },
  "data": {}
}
```

#### 3. 执行方式与容错策略

- **CLI Command Hook**：
  - 支持直接可执行数组（`command: ["pwsh", "..."]`），避免不必要的 Shell 拼接注入风险。
  - 通过 `stdin` 传入 Payload JSON，并注入标准环境变量：`WINPLAY_HOOK_NAME`、`WINPLAY_RUN_ID`、`WINPLAY_RUN_DIR`、`WINPLAY_EXTERNAL_DIR`。
  - 退出码 `0` 视为成功；非 `0` 或超过 `timeoutMs` 后强制结束子进程并记录事件到 `trace.ndjson`。
- **Webhook**：
  - 以 `Content-Type: application/json` 发送 `POST` 请求，附带请求头 `X-WinPlay-Hook`、`X-WinPlay-Run-Id`；若配置 `secretEnv`，则附加 `X-WinPlay-Signature: sha256=<hmac-sha256>` 供接收端验签。
  - 仅针对网络错误与 HTTP `5xx` 做有界重试（`retries`），`4xx` 立即判定失败。
- **失败策略（`onError`）**：每个 Hook 独立声明失败处理策略：
  - `"warn"`：记录 Hook 错误事件，不中断台架运行；
  - `"env-error"`：中止运行并以退出码 `2`（`ENV_ERROR`）退出；
  - `"fail-run"`：判定本次运行失败（`PRODUCT_FAIL`，退出码 `1`）。

---

### 4.5 三层测试金字塔、统一证据包与四维覆盖率体系

#### 1. 三层自动化测试金字塔

| 层级 | 运行方式 | 是否需要真机 | 覆盖范围与目的 |
| --- | --- | --- | --- |
| **L1 离线单测与虚拟时钟回放** | `npm test` + `winplay-bench replay` | 否 | 协议编解码单测、HID 描述符、事件断言与虚拟时钟确定性回归（秒级，每次提交必跑） |
| **L2 真实 Socket Mock Sender 矩阵** | `winplay-bench mock-suite` | 否 | 内置轻量 `CarPlay Mock Sender` 通过 Loopback 真实 TCP/UDP Socket 驱动 `CpStack` 与 `FaultAdapter`，跑通全部 `vehicle-profiles` + 场景故障 + **Strict 负向变异测试**（故意发送 B 帧、缺 SPS/PPS 的 IDR、非单调 PTS、无 MainAudio 归属的音频包，反证 15+ 条 Strict 规则生效） |
| **L2.5 真机无人值守矩阵 / 夜跑** | 上层调度机 + `winplay-bench run` / `daemon` + 外部 Hook | 是（真实 iPhone / `mcarplay`） | 真实无线/有线握手、多轮兼容性、长时 Soak 与全矩阵无人值守回归 |

#### 2. 统一单次运行证据目录（`bench-runs/<suite>/<runId>/`）

将原本分散在 `bench-runs/` 与 `bench-runs/strict/` 的产物统一合并为自包含目录：

```text
<outputDir>/<runId>/
  manifest.json        # 版本(WinPlay SHA + 外部回填的 mcarplay SHA)、evidenceTier(L2-mock/L2.5-live-wireless/L2.5-live-wired)、配置摘要与哈希
  trace.ndjson         # 统一脱敏事件流（协议观测、故障动作、Strict 违规、Hook 记录）
  conformance.json     # 原 StrictConformanceMonitor 汇总（首帧/恢复耗时、IDR P50/P95、触控往返、AV 偏移、音频时钟漂移、违规列表）
  summary.json         # 最终裁决（conclusion、exitCode、outcomeCategory、firstFailure、eventCounts、coverageTags）
  samples/             # 可选：decode-sample 黑屏抽帧 PNG 或 capture 环形缓冲样本
  external/            # 可选：外部 Hook / 上层调度机写入的对端 mcarplay 日志与附带产物
```

> **证据边界声明**：所有报告必须显式标注 `evidenceTier`（`L1-replay` / `L2-mock` / `L2.5-live-wireless` / `L2.5-live-wired`）。与 [TEST-BENCH.md](./TEST-BENCH.md) 一致，任何自动化台架通过均不得替代实车环境的 **L3 物理车机验证**。

#### 3. 四维覆盖率报告体系（`winplay-bench coverage`）

通过聚合指定目录下的全部 `Run Artifact`，生成机器可读的 `coverage-report.json` 与可读的 Markdown/HTML 矩阵报表：

1. **维度一 — 代码覆盖率**：基于 Node.js 原生 `NODE_V8_COVERAGE`（配合 `c8`）采集 `src/engine/protocol/**`、`src/engine/bench/**`、`src/bench/**` 的行/函数/分支覆盖率。
2. **维度二 — 车型 Profile 矩阵覆盖**：统计 `vehicle-profiles/*.json` × `{L2-mock, L2.5-wireless, L2.5-wired}` 的执行覆盖情况、通过率与最近实测时间。
3. **维度三 — 协议能力与交互覆盖**：按能力标签统计多分辨率/宽屏/异形屏、动态 `ViewArea`、`SafeArea`、`Cluster` 副屏、单点/多点触控、旋钮/媒体/电话按键、PCM/AAC/44.1k/48k/AltAudio、画面借用与恢复的验证次数与状态。
4. **维度四 — 故障模型与 Strict 规则覆盖**：统计 `FaultAdapter` 全 10 类动作（`delay`/`jitter`/`drop`/`hold`/`repeat`/`close(fin/rst/blackhole)`/`suppressAck`/`replaceIdentity`/`rotateNetwork`/`resetReceiver`）和 `StrictConformanceMonitor` 全部错误码在正向与负向变异用例中的实际触发验证率。

---

## 5. 统一 CLI 入口与目标仓库结构蓝图

### 5.1 统一 CLI 命令（`winplay-bench`）

| 命令 | 核心作用 | 适用角色 |
| --- | --- | --- |
| `winplay-bench preflight --config <run.json>` | 仅检查网卡/热点、蓝牙、USB、端口 `17000` 与认证文件，输出 JSON 与退出码 | 上层调度机派发前探活 |
| `winplay-bench run --config <run.json> [--observer]` | 启动单次无头 Live 运行（无线/有线统一），暴露 Control API 并落盘完整证据目录 | 上层调度机逐轮驱动 |
| `winplay-bench daemon --listen 127.0.0.1:<port>` | 常驻守护模式，支持上层通过 `POST /v1/runs` 动态发起/查询/回收各轮次 | 高频连续调度工控机 |
| `winplay-bench mock-suite --suite <suite.json>` | 使用内置 `CarPlay Mock Sender` 驱动真实 `CpStack` 跑全量 Profile + 故障 + 负向矩阵 | CI 无真机全量覆盖 |
| `winplay-bench replay --scenario <scenario.json>` | 离线虚拟时钟确定性回放 | 快速单元测试与回归 |
| `winplay-bench coverage --runs-dir <dir> --out <dir>` | 汇总多轮证据目录，输出四维覆盖率报表（JSON + Markdown/HTML） | 版本验收与夜跑汇总 |

### 5.2 目标目录结构

```text
src/
  bench/
    cli.ts                # 统一 CLI 入口 (preflight / run / daemon / mock-suite / replay / coverage)
    config.ts             # 声明式 winplay-bench-run/v1 与 suite Schema 校验
    preflight.ts          # 环境预检、错误码分类与看门狗资源清理
    runner.ts             # 统一 Run 控制器 (Receiver + ScenarioRunner + StrictMonitor + EvidenceSink)
    controlServer.ts      # Loopback HTTP API + SSE (/v1/status, /v1/events, /v1/control, /v1/metadata, /v1/complete, /v1/abort)
    hooks.ts              # 标准外部 Hook 执行器 (CLI Command + Webhook + 签名/超时/重试/策略)
    mediaSink.ts          # 可插拔媒体 Sink (protocol-only / decode-sample / capture)
    mockSender.ts         # L2 真实 Socket CarPlay Mock Sender + Strict 负向变异器
    coverage.ts           # 四维覆盖率采集与报表生成器
  observer/               # 极简只读 Web 观测页 (纯原生静态 HTML/JS/CSS，零框架零构建)
    index.html
    app.js
    style.css
  engine/                 # 纯 Node 协议与台架内核
    core.ts               # 无线/有线共享 BenchReceiverCore
    transports/           # WirelessTransport (Hotspot/LAN) + WiredTransport (USB NCM)
    protocol/             # CpStack / iAP2 / RTSP / Crypto / HID / NALU / Discovery
    bench/                # 复用并增强 ScenarioRunner / StrictConformanceMonitor / FaultAdapter / EvidenceSink
native/                   # 仅保留蓝牙 RFCOMM / WLAN / USB 原生桥接（剔除窗口像素边框相关代码）
vehicle-profiles/         # 声明式车型 Profile 矩阵（全量收编旧版硬编码台架方案）
scenarios/                # 声明式故障与交互场景库
docs/                     # 架构与台架文档
```

---

## 6. 分阶段落地路线图与关键风险

### 6.1 分阶段实施计划

| 阶段 | 核心交付 | 验收标准 |
| --- | --- | --- |
| **Phase 1：无头内核与控制面原型** | 新建纯 Node `winplay-bench`（`preflight` / `run`）、`protocol-only` Media Sink、声明式 `run.json` + 隔离 `stateDir`、双 Token Control/SSE API、CLI/Webhook Hook 执行器、极简只读 `src/observer/`、合并后单一证据目录（先与现有代码并存）。 | 不启动 Electron，在锁屏/无显示器 Windows 主机上通过纯命令行完成一次无线 Live 会话、Hook 回调、`--observer` 观测与统一证据落盘。 |
| **Phase 2：有线统一收编 & 清理桌面包袱** | 抽取共享 `BenchReceiverCore`，让有线 USB NCM 接入 `vehicle-profiles` / `FaultAdapter` / `StrictConformanceMonitor`；将 `chery`/`mbux`/`vw3161`/`carletter` 特判全部下沉为配置；移除 Electron 桌面 UI、托盘、更新器、NSIS 与 MacPlay 桌面代码。 | `package.json` 去除 `electron-builder` 及桌面启动脚本；无线与有线共用同一 CLI、Hook 与证据格式。 |
| **Phase 3：L2 真实 Socket Mock 矩阵与抽帧验黑屏** | 实现 `CarPlay Mock Sender` 与负向变异矩阵；接入按需 `ffmpeg` `decode-sample` 像素抽检；实现 `winplay-bench coverage` 四维覆盖率汇总，并升级 CI 工作流 [vehicle-regression.yml](../.github/workflows/vehicle-regression.yml)。 | CI 无真机环境自动跑通 100% `vehicle-profiles`、全部故障动作与 Strict 负向变异用例，输出 V8 代码覆盖率与能力覆盖矩阵。 |
| **Phase 4：Daemon 模式与无人值守闭环验证** | 实现 `winplay-bench daemon` 与看门狗增强；对接上层调度机完成与 `mcarplay` 的长时无人值守联调验证（多轮连接、故障注入、对端日志归档、次日四维覆盖率自动产出）。 | 连续无人值守夜跑 8 小时以上无人工介入、无端口或进程泄漏、`ENV_ERROR` 与 `PRODUCT_FAIL` 准确分离。 |

### 6.2 关键工程风险与对策

1. **Windows 工控机物理环境基线（直接决定 `ENV_ERROR` 率）**：
   - 台架宿主需通过基线脚本固化电源策略（关闭自动休眠与 USB 选择性挂起）、Windows 防火墙放行规则（Node 二进制与端口 `17000`/动态 UDP）、固定测试网卡与蓝牙适配器配对状态。
2. **认证材料与敏感凭据防护**：
   - 取消 `settings.dpapi` 后，认证文件路径与读取权限必须依赖 Windows ACL（`icacls` 仅授权当前测试服务账户）与全链路 `diagnostic-redactor` / `sanitizeEvent` 守卫，防止测试证据意外泄露 MFi 私钥/证书或无线凭据。
3. **严守 L2 / L2.5 与 L3 证据边界**：
   - 即使在无人值守真机联调与 `decode-sample` 黑屏抽帧上线后，台架证据依然定位为 L2/L2.5 协议与软件接收端回归证据；物理 RFCOMM/射频抗干扰、实车音响功放链路与车机硬件显示管线仍需 L3 实车复核。
