# WinPlay Headless Bench — Phase 1

- **状态**：已实现；Phase 2 已在其上完成有线统一与 Electron 桌面移除
- **目标**：在完全不启动 Electron 的前提下，用纯 Node.js 完成一次无线 Live 会话、Hook 回调、只读观测与统一证据落盘
- **上游设计**：[BENCH-ARCHITECTURE.md](./BENCH-ARCHITECTURE.md)
- **Phase 4 Daemon**：[HEADLESS-BENCH-DAEMON.md](./HEADLESS-BENCH-DAEMON.md)

## 1. 已交付内容

| 层 | 实现 |
| --- | --- |
| CLI | `scripts/winplay-bench.cjs`：`preflight` / `run` / `daemon` / `replay`，保留旧 `--scenario` 回放入口 |
| 声明式配置 | `winplay-bench-run/v1`，Schema 位于 `scenarios/schema/winplay-bench-run-v1.schema.json` |
| 隔离状态 | `state.mode=ephemeral` 默认使用独立临时目录；`persistent` 可显式指定目录或从前置 Run 复制 |
| 协议引擎 | 纯 Node `build/engine/run.js`，通过 IPC 启动；不需要 Electron 主进程、页面或声卡 |
| Media Sink | `src/bench/media-sink.cjs`：protocol-only，纯 Node 完成 avcC/SPS/IDR/B 帧/PTS、音频帧格式、音频时钟漂移与 MainAudio 归属校验，并同步回发 `video-ack` |
| 控制面 | `src/bench/control-server.cjs`：Control API + SSE，双 Token（controlToken / readToken） |
| Hook | `src/bench/hooks.cjs`：CLI Command 与 Webhook，统一 `winplay-bench-hook/v1` Payload，HMAC、超时、重试与 `warn` / `env-error` / `fail-run` 策略 |
| 观测页 | `src/observer/`：纯静态只读页面，无框架、无外部依赖，SSE + 1 Hz 指标 |
| 证据 | `<outputDir>/<runId>/` 下合并 `manifest.json`、`trace.ndjson`、`conformance.json`、`summary.json`、`samples/`、`external/` |
| 退出码 | `0` PASS、`1` PRODUCT_FAIL、`2` ENV_ERROR、`3` TIMEOUT |

Phase 2 已移除 Electron 桌面入口、UI、audio host、系统媒体、更新器与 MacPlay 桌面后端；当前仓库只保留纯 Node 台架与原生 BT/WLAN/USB 桥接。

`transport.enginePort` 默认 `17000`；同机并行多实例时可显式分配不同端口，预检会同时检查引擎端口和 Control 端口。

## 2. Windows 启动步骤

准备认证材料目录（原始 `identity.pk8` + `certificate.p7b`，或已导入的 `.dpapi` 文件）：

```powershell
$env:WINPLAY_BENCH_WIFI_PASSWORD = "<当前热点或局域网 Wi-Fi 密码>"
node scripts/winplay-bench.cjs preflight --config C:\bench\run.json
```

预检输出 JSON，退出码 `0` 才继续。正式运行：

```powershell
node scripts/winplay-bench.cjs run `
  --config C:\bench\run.json `
  --observer `
  --control-file C:\bench\control-<runId>.json
```

进程先输出一行 `winplay-bench-started/v1`（`controlReady:true, receiverReady:false`，不含 Token），随后把 `controlToken` / `readToken` 与控制/SSE/观测地址写入 `control-<runId>.json`（Windows ACL 仅当前用户可读）。该文件先写 `ready:false`（Control 端口已监听），引擎发出 `started` 后原子改写为 `ready:true`，首帧后再写 `streaming:true`；调度机应等待 `ok:true && ready:true`。上层调度机应只把该文件当作一次性 Bearer 来源。

观测页默认不带 Token 打开，页面会提示输入 `readToken`；也可使用 `http://127.0.0.1:<port>/observer?token=<readToken>`。

## 3. Control 与 SSE

| 方法 | 路径 | Token | 说明 |
| --- | --- | --- | --- |
| GET | `/v1/status` | read / control | Run 状态、场景状态、媒体指标、Strict 摘要 |
| GET | `/v1/events` | read / control | SSE；高频 `video.frame` / `audio.packet` 不逐条推送，只发 1 Hz `metrics.snapshot` |
| POST | `/v1/control` | control | `step`、`event`、`borrow-screen`、`viewArea`、`audio-focus`、`hid`、`network-condition`、`fault` |
| POST | `/v1/metadata` | control | 回填 `mcarplaySha`、设备/矩阵元数据，写入 manifest |
| POST | `/v1/complete` | control | 立即返回 `202`，异步执行 Hook、停引擎、落盘证据 |
| POST | `/v1/abort` | control | 立即返回 `202`，异步中止 |
| GET | `/observer` | 页面壳 | 只读观测页；数据 API 仍要求 readToken |

SSE 使用 `event: message`，`data` 内包含 `{sequence, type, at, data}`。慢客户端写缓冲超过 1 MiB 会直接断开，不会阻塞协议栈或证据写入。高频 `video.frame` / `audio.packet` 仅在场景显式引用时进入 Scenario 事件总线；若只用于 `eventOrder` / `eventAbsent` 断言，则按 1 Hz 采样，避免长时 Soak 撑爆事件历史。

## 4. Hook 生命周期

支持：`onPreflightFailed`、`onReceiverReady`、`onSessionEstablished`、`onFaultApplied`、`onViolation`、`onRunCompleting`、`onRunFinished`。

CLI Hook 从 stdin 读取 Payload，并注入：

```text
WINPLAY_HOOK_NAME
WINPLAY_RUN_ID
WINPLAY_RUN_DIR
WINPLAY_EXTERNAL_DIR
```

Webhook 使用 `Content-Type: application/json`，带 `X-WinPlay-Hook`、`X-WinPlay-Run-Id`，配置 `secretEnv` 时增加 `X-WinPlay-Signature: sha256=<hmac>`。仅网络错误与 HTTP 5xx 重试，`4xx` 立即失败。

Payload Schema：`winplay-bench-hook/v1`，包含 `endpoints` 与 `paths`，**不包含** controlToken、认证私钥或 Wi-Fi 密码。

## 5. 证据目录

```text
<outputDir>/<runId>/
  manifest.json          # runId、profile、transport、mediaMode、evidenceTier、configSha256、hooks
  trace.ndjson           # Scenario 事件 + Runner 状态 + Hook 记录（脱敏）
  runner-trace.ndjson    # 原始 Runner 事件副本，便于排障
  conformance.json       # strict=true 时写入
  summary.json           # 最终裁决、exitCode、outcomeCategory、coverageTags
  metadata.json          # /v1/metadata 回填内容（脱敏）
  samples/               # Phase 1 为空，Phase 3 decode-sample/capture 使用
  external/              # Hook / 外部调度机写入的对端日志与产物
```

`evidenceTier` 为 `L2.5-live-wireless`；该证据仍不能替代 L3 实车验证。

## 6. Windows Phase 1 验收清单

1. 锁屏或无显示器、无 RDP 前台会话，不启动 Electron。
2. `preflight --config` 退出 `0`，端口 `17000`、热点/网卡、蓝牙目标、认证文件全部通过。
3. `run --config --observer --control-file` 成功进入 `streaming`。
4. `onReceiverReady` 与 `onSessionEstablished` Hook 收到 `winplay-bench-hook/v1`。
5. `/v1/status`、`/v1/events`、`/observer` 正常；音频/视频高频事件不逐条进入 SSE。
6. `POST /v1/complete` 后退出码 `0`，`manifest/trace/summary/conformance/external` 齐全。
7. 故意移除认证或占用 `17000` 时退出码 `2`，`onPreflightFailed` 收到告警，失败证据保留。
8. 等待超时时退出码 `3`；Scenario/Strict 断言失败退出码 `1`。

## 7. 本机可执行验证

```sh
npm run build:engine
npm test
node --test tests/bench-*.test.cjs
node scripts/winplay-bench.cjs replay --scenario scenarios/205-media-touch-recovery.json
```

macOS 无法验证 Windows 蓝牙/WLAN/USB 物理链路；`tests/bench-runner.test.cjs` 与 `tests/bench-cli-e2e.test.cjs` 使用假引擎验证了 CLI、Control/SSE、Hook、媒体校验与证据链。

## 8. Phase 1 边界

- Phase 2 已接入 `wired-usb`；Phase 3 已加入 `decode-sample`、`mock-suite` 与四维覆盖率，见 [HEADLESS-BENCH-PHASE3.md](./HEADLESS-BENCH-PHASE3.md)。
- Phase 4 已实现 `daemon`，契约见 [HEADLESS-BENCH-DAEMON.md](./HEADLESS-BENCH-DAEMON.md)。
- `BenchReceiverCore` 抽取与旧桌面代码清理已在 Phase 2 完成；`capture` 仍属于后续可选模式。
