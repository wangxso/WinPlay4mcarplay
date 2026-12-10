# WinPlay Headless Bench

WinPlay 现已收敛为纯 Node.js 的 CarPlay 协议接收端与自动化台架。仓库不再发布 Electron 桌面应用、托盘、自动更新、MacPlay 桌面后端或 NSIS 安装包；`winplay-bench` 通过声明式配置、Control/SSE API、Hook 和统一证据目录运行无线或有线会话。

Phase 1–4 已落地：无线 Hotspot/LAN 与有线 USB NCM 共用 `BenchReceiverCore`，车辆能力全部来自 `vehicle-profiles/*.json`；protocol-only / decode-sample、L2 Loopback Mock Suite、四维覆盖率与常驻 Daemon 均已接入。真实 Windows 物理链路与 8 小时夜跑仍需外部台架验收。

## 环境要求

- Node.js 20 或更新版本
- Windows 10/11 x64 才可运行物理无线或有线 Live 会话
- 有线：Apple 设备应用/驱动、USB 数据线、iPhone 信任与解锁
- 无线：Windows 蓝牙、Wi-Fi 热点或可互访局域网
- macOS/Linux 可执行构建、回放、Profile/Strict 离线套件和假引擎集成测试

## 构建与测试

```sh
npm ci
npm run build:engine
tmpdata=$(mktemp -d /tmp/winplay-bench.XXXXXX)
WINPLAY_DATA="$tmpdata/data" LOCALAPPDATA="$tmpdata/local" npm test
node scripts/winplay-vehicle-bench.cjs --headless --suite --strict
npm run bench:mock
```

Windows 原生蓝牙/WLAN/USB 桥接仍通过以下命令构建：

```powershell
npm run build:native
```

## CLI

```text
winplay-bench preflight --config <run.json>
winplay-bench run --config <run.json> [--observer] [--control-file <path>] [--output-dir <dir>] [--run-id <id>]
winplay-bench daemon --listen 127.0.0.1:<port> (--token-env <ENV> | --token-file <path>)
winplay-bench mock-suite --suite <suite.json> [--output-dir <dir>]
winplay-bench coverage --runs-dir <dir> --out <dir>
winplay-bench replay --scenario <scenario.json> [--output <directory>]
```

包的 `bin` 暴露 `winplay-bench`，也可直接运行 `node scripts/winplay-bench.cjs`。

## 传输配置

无线配置示例见 [`docs/winplay-bench-run.example.json`](docs/winplay-bench-run.example.json)。有线使用：

```json
{
  "schema": "winplay-bench-run/v1",
  "runId": "wired-nightly-001",
  "profile": "off",
  "mediaMode": "protocol-only",
  "transport": {
    "type": "wired-usb",
    "targetUsb": "<可选：USB 设备 SHA-256 key>",
    "enginePort": 17000,
    "fps": 60,
    "width": 1280,
    "height": 720
  },
  "outputDir": "C:/bench-runs",
  "observer": true
}
```

`preflight` 会枚举唯一 USB iPhone、准备/复用 Windows NCM 网卡并检查 USB 控制/媒体端点。接入多台 iPhone 时必须提供 `targetUsb`，也可通过 `parentInstance` 锁定 Apple USB 父实例。预检和证据只输出脱敏计数与布尔值，不写入设备序列号、key 或父实例。

## 控制面与证据

- `GET /v1/status`：Run、Scenario、媒体指标与 Strict 摘要
- `GET /v1/events`：SSE，高频媒体事件聚合为 1 Hz `metrics.snapshot`
- `POST /v1/control`：step、event、fault、borrow-screen、viewArea、audio-focus、hid、network-condition
- `POST /v1/complete`、`POST /v1/abort`
- `GET /observer`：只读静态观测页

Control/SSE 使用双 Token。`--control-file` 原子写入私有端点、Token 与 `ready/streaming` 状态，结束后删除。

Hook 生命周期保持 `winplay-bench-hook/v1`：`onPreflightFailed`、`onReceiverReady`、`onSessionEstablished`、`onFaultApplied`、`onViolation`、`onRunCompleting`、`onRunFinished`。

每个 Run 写入：

```text
<outputDir>/<runId>/
  manifest.json
  trace.ndjson
  runner-trace.ndjson
  conformance.json
  summary.json
  metadata.json
  samples/
  external/
```

无线证据 tier 为 `L2.5-live-wireless`，有线为 `L2.5-live-wired`。两者仍属于 L2/L2.5 软件接收端证据，不替代 L3 实车、射频或车机显示链路验证。

## 车辆 Profile

显示、HID、音频格式、身份和兼容行为均来自 `vehicle-profiles/*.json`。当前兼容行为字段包括：

- `behavior.rebootAfterRecordMs`：RECORD 后延时复位
- `behavior.crashOnPostRecordIapLink`、`behavior.crashOnTunnelType130`
- `behavior.mfiMode`：`silence-32` / `expect-20`
- `behavior.mainScreenHandoff`、`suspendVideoRecovery`、`desktopResidenceMs`、`requestUiRecoveryMs`
- `behavior.omitMainViewArea`、`behavior.omitSetupViewAreas`
- `sourceCanvas`、`airplayVideo`、`receiverCanvas`

运行 `npm run bench:fixtures` 可验证全部 15 个 checked-in Profile 的 `/info`、HID、媒体格式和 Strict 规则。

## Phase 2 边界

- 共享核心：`src/engine/core.ts`，无线 `build/engine/run.js` 与有线 `src/wired/receiver.cjs` 共用 Profile 配置、观测形状、故障适配、IAP 观测和通用控制命令。
- 传输：`src/bench/transport.cjs` 统一无线/有线引擎选择、证据 tier 与脱敏摘要。
- 假引擎：`tests/fixtures/fake-bench-engine.cjs` 和 `tests/fixtures/fake-wired-bench-engine.cjs` 验证 Control/SSE/Hook/Strict/证据流程。
- Windows gap：macOS 无法验证物理 USB NCM、Apple CarKit、蓝牙 RFCOMM、Wi-Fi 热点和真实 iPhone 媒体链路；这些必须由 Windows 台架完成。

详细设计与验收入口：

- [`docs/BENCH-ARCHITECTURE.md`](docs/BENCH-ARCHITECTURE.md)
- [`docs/HEADLESS-BENCH-PHASE1.md`](docs/HEADLESS-BENCH-PHASE1.md)
- [`docs/HEADLESS-BENCH-PHASE2.md`](docs/HEADLESS-BENCH-PHASE2.md)
- [`docs/HEADLESS-BENCH-PHASE3.md`](docs/HEADLESS-BENCH-PHASE3.md)
- [`docs/HEADLESS-BENCH-DAEMON.md`](docs/HEADLESS-BENCH-DAEMON.md)
- [`docs/SCENARIO-BENCH.md`](docs/SCENARIO-BENCH.md)
- [`docs/VEHICLE-REGRESSION.md`](docs/VEHICLE-REGRESSION.md)

## 许可

项目继续使用 GPL-3.0-or-later。第三方声明见 [`vendor/THIRD-PARTY-NOTICES.txt`](vendor/THIRD-PARTY-NOTICES.txt)、[`NOTICE`](NOTICE) 与 [`LICENSE`](LICENSE)。WinPlay 不代表 Apple，也不声称获得 MFi 认证。
