# WinPlay Headless Bench — Phase 2

- **状态**：已合入 main，等待 Windows 物理台架验收
- **目标**：无线/有线共用 `BenchReceiverCore`，有线 USB NCM 接入统一 Control/SSE/Hook/Scenario/Strict/证据流程，移除 Electron 桌面产品
- **上游设计**：[BENCH-ARCHITECTURE.md](./BENCH-ARCHITECTURE.md)

## 1. 共享接收核心

`src/engine/core.ts` 提供 `BenchReceiverCore` 与 `createReceiverConfiguration`：

- 从 `vehicle-profiles/*.json` 生成 `CpStackConfig`，包括显示、HID、音频、身份、兼容行为和 Strict 配置。
- 统一 `bench-observation` / `strict-observation` 事件字段：`name`、`atMs`、`generation`、`transport`、`direction`、`attributes`。
- 统一 `FaultAdapter` 生命周期、RTSP socket 故障包装和 iAP2 CSM 观测/故障拦截。
- 统一通用控制命令：fault install/release、HID、borrow-screen、ViewArea、audio-focus、video ACK/recovery、媒体/旋钮/Siri 等。

无线 `build/engine/run.js` 与有线 `src/wired/receiver.cjs` 仍各自负责传输发现、蓝牙/Apple 服务、USB NCM 地址约束和媒体监听，但不再各自复制 Profile 配置或 bench 事件形状。

## 2. 有线 USB 传输

`transport.type = "wired-usb"` 已贯通：

1. `config.cjs` 校验 `targetUsb`（64 字符 SHA-256 key）与可选 `parentInstance`。
2. `preflight.cjs` 枚举唯一 USB iPhone，准备/复用 Windows NCM 网卡，复核 USBMUX 与 NCM 端点，并输出 `usb-device`、`usb-endpoints`、`usb-adapter` 检查。
3. `runner.cjs` 自动选择 `src/wired/receiver.cjs`，将脱敏后的 USB scope 通过 IPC 传入接收端，并继续使用同一 Control/SSE/Hook/Scenario/Strict/证据链。
4. 有线证据 tier 为 `L2.5-live-wired`，无线保持 `L2.5-live-wireless`。

可选 `targetUsb` 可从既有 USB 设备选择记录获得；接入多台 iPhone 时必须显式指定。`parentInstance` 仅用于锁定特定 Apple USB 父实例。

## 3. 声明式兼容行为

引擎与旧主进程中的 Profile ID 特判已移除。以下行为由 Profile JSON 驱动：

| 字段 | 用途 |
| --- | --- |
| `behavior.rebootAfterRecordMs` | RECORD 后按固定延时模拟接收端复位 |
| `behavior.crashOnPostRecordIapLink` | RECORD 后 iAPLink 探测故障 |
| `behavior.crashOnTunnelType130` | RECORD 后 type-130 隧道故障 |
| `behavior.mfiMode` | `silence-32` / `expect-20` 认证挑战策略 |
| `behavior.mainScreenHandoff` | 启用主屏让出/重进命令与驻留计时 |
| `behavior.suspendVideoRecovery` | 主屏驻留期间不触发视频恢复超时 |
| `behavior.desktopResidenceMs` | 桌面驻留事件时长 |
| `behavior.requestUiRecoveryMs` | requestUI 后首帧等待上限 |
| `behavior.omitMainViewArea` | /info 和 SETUP 不声明主屏 ViewArea |
| `behavior.omitSetupViewAreas` | SETUP 省略 ViewArea feature |
| `sourceCanvas` / `airplayVideo` / `receiverCanvas` | 几何与渲染检查边界 |

`cpStack` 的兼容事件也已改为通用 `main-screen-*` / `main-screen-change-modes-result` 命名，不再内置 MBUX 分支名称。

## 4. Electron 桌面移除

已删除：

- `src/main.cjs`、`src/preload.cjs`、`src/ui/` 全部页面、音频/视频窗口和捐赠图片
- `src/mac/` MacPlay 桌面后端、`src/updates.cjs`、`src/system-media.cjs`、托盘/关闭行为、被动重连、窗口尺寸/显示设置
- Electron 专用 `src/test-bench-launch.cjs`、旧 Chery session 报告脚本
- NSIS/安装器导出、安装器诊断、MacPlay runtime 下载、桌面 Electron UI 测试
- `native/MediaBridge.cs`、`native/window-sizing.cpp` 及对应构建步骤
- `electron`、`electron-builder`、`marked` 开发依赖和 `electron-builder` 打包配置

保留：

- `native/Platform.cs`、`native/Wlan.cs`、`native/usb/*` 原生 BT/WLAN/USB 桥接
- 纯 Node `src/engine/*`、`src/bench/*`、`src/observer/*`、`src/wired/*`
- `scripts/winplay-bench.cjs`、`scripts/winplay-vehicle-bench.cjs`、`scripts/winplay-live-bench.cjs`

`package.json` 的 `main` 指向纯 Node CLI，`bin.winplay-bench` 暴露命令行入口；`build` 只构建协议引擎，Windows 原生桥接使用 `build:native`。

## 5. 验证

macOS 可执行：

```sh
npm run build:engine
node --test tests/bench-receiver-core.test.cjs tests/bench-wired-usb.test.cjs
node scripts/winplay-vehicle-bench.cjs --headless --suite --strict
```

有线假引擎测试验证了：

- USB preflight 脱敏字段与三项 USB 检查
- wired-usb Runner 启动、Control/SSE、Hook、证据目录
- 与无线完全一致的 session/evidence 事件类型集合
- 有线 Strict `conformance.json`

## 6. Windows-only gaps

macOS 不能验证：

- Apple USB 父实例枚举、USBMUX bridge、CarKit 服务与 iPhone 信任/解锁
- Windows NCM 驱动绑定、管理员模式切换、USB link-local 地址与媒体端点
- 真实 iPhone 的有线 CarPlay 控制、视频 UDP/TCP 与音频 UDP 链路
- Windows 蓝牙 RFCOMM、Wi-Fi 热点/局域网和防火墙路径
- 物理 USB 拔插、挂起、驱动重启和长时间 Soak

这些项目需要在 Windows 台架使用真实 iPhone 与 USB 网卡执行 `preflight`、Live `run` 和 Strict 验收。当前分支的 fake wired fixture 只能证明软件边界和证据契约，不能替代物理链路验证。
