# WinPlay compatibility profiles

WinPlay 的兼容性回归现在由 `vehicle-profiles/*.json`、`scenarios/*.json` 和纯 Node `winplay-bench` 驱动。旧 Electron “Compatibility bench” 页面已移除；Profile 选择、起停、故障注入与证据落盘全部通过声明式 Run Spec 和 CLI 完成。

## 内置回归

| Profile | 参考 | 行为 |
| --- | --- | --- |
| CarLetter / MRKOO | mcarplay #223 | CarLetter 身份、1200×1672 竖屏、无车机音频输出；`behavior.rebootAfterRecordMs=650` 与可选 iAPLink/type-130 故障。 |
| Volkswagen ID / VW3161 | mcarplay #230 | VW3161 身份；`behavior.mfiMode=silence-32`，首轮 32 字节挑战静默，后续接受 20 字节挑战。 |
| Wide 2560×1200 | mcarplay #127 / PR #129 | 超宽屏 Profile 形状与 HID/ViewArea 检查。 |
| Chery Tiggo | mcarplay #149 | `sourceCanvas=1920×720`、`airplayVideo=1280×720@30`、`receiverCanvas=1920×720(stretch)`；`omitMainViewArea` / `omitSetupViewAreas` 由 JSON 声明。 |
| Mercedes MBUX | 主屏让出/requestUI 回归 | `/info` MB_E-P-4 身份；`mainScreenHandoff`、`suspendVideoRecovery`、桌面驻留与 requestUI 恢复时限均由 JSON 声明。 |

其余 Toyota/BMW 合成模板和输入/音频能力 Profile 共 15 个，使用 `npm run bench:fixtures` 验证。

## 离线验证

```sh
npm run build:engine
node scripts/winplay-vehicle-bench.cjs --headless --suite --strict
```

该套件验证：

- `/info` 显示、HID、音频格式和车辆身份与 Profile 一致
- HID descriptor/report、ViewArea/触控映射、旋钮与按键
- H.264 avcC/SPS/IDR/B 帧、音频 PCM/AAC 帧规则
- Strict Conformance 事件时序、恢复首帧、音频时钟与 resource 停止规则

无真机时使用 `tests/fixtures/fake-bench-engine.cjs` 与 `tests/fixtures/fake-wired-bench-engine.cjs` 验证无线/有线 Control、SSE、Hook 和证据契约。

## Live 运行

无线和有线都使用：

```sh
node scripts/winplay-bench.cjs preflight --config run.json
node scripts/winplay-bench.cjs run --config run.json --observer --control-file control.json
```

`transport.type` 选择 `wireless-hotspot`、`wireless-lan` 或 `wired-usb`。有线预检会检查 Apple USB 设备、NCM 适配器和 link-local 控制/媒体端点。运行产物位于 `<outputDir>/<runId>/`，证据 tier 分别为 `L2.5-live-wireless` 和 `L2.5-live-wired`。

## 证据边界

这些是 L2/L2.5 软件接收端回归。物理蓝牙 RFCOMM、射频、USB 驱动、车机音频路由、显示管线与真实车辆 UI 仍需 L3 实车验证。自动化通过不能替代物理链路验收。
