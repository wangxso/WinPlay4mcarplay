# WinPlay Headless Bench — Phase 4 Daemon

- **状态**：已实现本机/假引擎自动化验收；Windows 真机 8 小时无人值守夜跑仍待外部台架执行
- **上游设计**：[BENCH-ARCHITECTURE.md](./BENCH-ARCHITECTURE.md) 4.2、4.3、4.4、5.1、6
- **前置实现**：[HEADLESS-BENCH-PHASE1.md](./HEADLESS-BENCH-PHASE1.md)

## 1. 定位

`winplay-bench daemon` 是常驻在本机 loopback 上的控制面。它不复制协议栈，也不改变单轮 Runner 的语义；每次
`POST /v1/runs` 仍由 `HeadlessBenchRun` 创建独立的 Receiver、Control Server、Control/Read Token、临时 stateDir
和证据目录。Daemon 只负责：

1. 准入、排队与有界并发；
2. 单轮 API 聚合、SSE 转发和最终结果查询；
3. 每轮 Watchdog、强制进程树回收和优雅停机；
4. 完成记录的保留与可选证据目录清理。

所有 Daemon API 只绑定 `127.0.0.1` 或 `[::1]`，并要求 `Authorization: Bearer <operatorToken>`。

## 2. 启动

推荐从环境变量注入 operator token：

```sh
export WINPLAY_BENCH_DAEMON_TOKEN='<至少 16 字节、无空白字符的随机 Token>'
node scripts/winplay-bench.cjs daemon \
  --listen 127.0.0.1:8765 \
  --token-env WINPLAY_BENCH_DAEMON_TOKEN \
  --output-dir /srv/winplay/bench-runs/daemon \
  --max-concurrent-runs 2
```

也可使用 owner-only Token 文件：

```sh
node scripts/winplay-bench.cjs daemon \
  --listen 127.0.0.1:8765 \
  --token-file /srv/winplay/secrets/daemon.token
```

POSIX 上 Token 文件必须是普通文件且 group/other 无任何权限位（通常 `0600`）；Windows 上应使用 ACL 仅授权运行
Daemon 的服务账号。Daemon 不会把 operator token 写入日志、Run trace、证据文件或 Hook Payload。

启动成功时 stdout 先输出一行机器可读的
`{"schema":"winplay-bench-daemon-ready/v1",...}`，其中包含实际端口、并发上限和输出根目录，但**不包含 Token**。
后续生命周期日志使用 `winplay-bench-daemon-log/v1`。

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `--listen` | `127.0.0.1:0` | 只接受 loopback host；端口 `0` 自动分配 |
| `--token-env` / `--token-file` | 二选一必填 | operator token 来源 |
| `--output-dir` | `bench-runs/daemon` | Daemon 默认输出根目录 |
| `--max-concurrent-runs` | `2` | 同时占用 Runner 槽位的最大轮数 |
| `--max-queued-runs` | `32` | 等待槽位的最大轮数，超过返回 `429` |
| `--retention-max-completed` | `100` | 内存中保留的完成记录数 |
| `--retention-ms` | `604800000`（7 天） | 完成记录最大保留时长；`0` 关闭按时间淘汰 |
| `--cleanup-run-dirs` | 关闭 | 淘汰完成记录时同时删除对应 Run 证据目录 |
| `--shutdown-grace-ms` | `10000` | SIGINT/SIGTERM/主动 close 后的正常回收等待上限 |
| `--watchdog-grace-ms` | `30000` | Runner 自身超时之后的 Daemon 兜底观察期 |
| `--queue-timeout-ms` | `300000` | 排队最长时间，超时记为 `ENV_ERROR` |

## 3. 单轮创建契约

```http
POST /v1/runs
Authorization: Bearer <operatorToken>
Content-Type: application/json
```

请求支持三种等价形态：

```json
{"config": "/absolute/or/cwd-relative/run.json"}
```

```json
{"run": {"schema": "winplay-bench-run/v1", "...": "..."}}
```

```json
{"schema": "winplay-bench-run/v1", "...": "..."}
```

包装形态还可提供 `runId`、`outputDir`、`enginePort` 覆盖值；`run` 内仍是完整的
`winplay-bench-run/v1`。Daemon 强制 `state.mode=ephemeral`，拒绝 `persistent` 状态目录，避免轮次间隐式污染。
未提供 `runId` 时生成唯一 `daemon-<base36-time>-<random>` ID。

成功返回 `202`：

```json
{
  "schema": "winplay-bench-daemon-run-accepted/v1",
  "ok": true,
  "run": {
    "runId": "nightly-001",
    "state": "queued",
    "queuePosition": 1,
    "runDir": "/srv/winplay/bench-runs/daemon/nightly-001",
    "config": {"profile": "off", "transport": "wireless-hotspot", "enginePort": 17001}
  },
  "credentials": {
    "controlToken": "<one-time control token>",
    "readToken": "<one-time read token>"
  }
}
```

`credentials` 只在该创建响应返回一次，后续 `GET /v1/runs` 与 `GET /v1/runs/:id` 永不返回 Token。若响应丢失，
应 abort 后重建该轮；不要从 Daemon 日志或状态接口寻找 Token。

准入规则：

- 同一 Run ID 在所有保留记录内不可复用；
- 非终止 Run 的 `transport.enginePort` 不可重复；
- 固定 Control 端口也不可在非终止 Run 间重复；
- 达到并发上限后进入 FIFO 队列；队列满返回 `429`；
- Run ID、配置、重复端口或非法状态路径的错误都不创建 Engine/Control 端口。

## 4. 查询与事件

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/v1/status` | Daemon 状态、limits、active/queued/completed 计数和保留策略 |
| `GET` | `/v1/runs?state=all\|active\|queued\|completed` | 当前保留轮次摘要 |
| `GET` | `/v1/runs/:id` | 单轮摘要：state、outcomeCategory、exitCode、engine PID、control endpoints、最终 result |
| `GET` | `/v1/runs/:id/status` | 单轮摘要加实时 Runner `status()` |
| `GET` | `/v1/runs/:id/events` | SSE 转发该轮 EventHub；无历史回放，迟到客户端读 status |
| `POST` | `/v1/runs/:id/complete` | 触发正常收尾与 Hook/证据落盘，返回 `202` |
| `POST` | `/v1/runs/:id/abort` | 中止该轮；排队中轮次会直接以 `PRODUCT_FAIL` 终止 |

单轮摘要和 SSE 不包含 control/read token。需要直接调用每轮 `/v1/status`、`/v1/events`、
`/v1/control`、`/v1/metadata`、`/v1/complete`、`/v1/abort` 时，编排机使用创建响应中的对应 Token 连接该轮
独立 Control Server。Daemon 自身的 complete/abort 只需要 operator token。

`GET /v1/status` 的关键结构：

```json
{
  "schema": "winplay-bench-daemon-status/v1",
  "state": "running",
  "pid": 1234,
  "outputDir": "/srv/winplay/bench-runs/daemon",
  "limits": {"maxConcurrentRuns": 2, "maxQueuedRuns": 32},
  "counts": {
    "active": 2,
    "queued": 1,
    "completed": 100,
    "total": 103,
    "accepted": 120,
    "completedLifetime": 118,
    "pruned": 18
  },
  "retention": {"maxCompleted": 100, "maxAgeMs": 604800000, "cleanupRunDirs": false}
}
```

`completed` 是当前仍保留在 registry 的完成数；`completedLifetime` 是 Daemon 生命周期内累计完成数；
`pruned` 是因数量或时间策略淘汰的记录数。

## 5. 结果分类

Daemon 不把一个轮次的失败变成 HTTP 连接失败；异步 Run 结果统一写入 `run.result`：

| `outcomeCategory` | `exitCode` | 终态 | 含义 |
| --- | --- | --- | --- |
| `PASS` | `0` | `passed` | Scenario 与 Strict 均通过 |
| `PRODUCT_FAIL` | `1` | `failed` | 断言、Scenario、Strict 失败或操作员 abort |
| `ENV_ERROR` | `2` | `env-error` | Preflight、端口、认证、网络/蓝牙、启动或 Hook 环境失败 |
| `TIMEOUT` | `3` | `timed-out` | Handshake、首帧、Run 总时限或 Scenario 超时 |

排队超时与启动 Preflight 失败归为 `ENV_ERROR`。运行开始后的 abort 归为 `PRODUCT_FAIL`，不会伪装成环境故障。
Daemon 进程本身：

- 启动参数/Token/listen 等环境错误退出 `2`；
- SIGINT/SIGTERM 完成资源回收后退出 `0`；
- Run 的 `PASS`/`PRODUCT_FAIL`/`ENV_ERROR`/`TIMEOUT` 通过 API 结果表达，不导致常驻 Daemon 退出。

## 6. Watchdog 与资源回收

正常路径：

1. Runner 使用 `timeouts.handshakeMs`、`firstFrameMs`、`runTotalMs` 和 Scenario 超时；
2. `complete`/`abort`/超时进入 Runner `finishInternal`；
3. 执行 `onRunCompleting`、停止 Engine Host、关闭该轮 Control Server/SSE、写入证据；
4. 删除 ephemeral stateDir（若存在 control file 也由 Runner 清理）。

Daemon 兜底路径：

- Run 超过 `preflightMs + runTotalMs + watchdogGraceMs` 仍未结束，Daemon 先 abort；超过 shutdown grace 仍不退
  出时执行 force cleanup；
- force cleanup 会 abort 该轮仍在执行的 CLI/Webhook Hook，终止 Hook 与 Engine 进程树（Windows
  `taskkill /T /F`；POSIX 递归子进程 + `SIGKILL`）、关闭 Control Server、删除 ephemeral stateDir，并以
  `TIMEOUT`/`PRODUCT_FAIL` 标记被强收的轮次；
- SIGINT/SIGTERM 先停止接收新 Run，排队轮次直接结束，活动轮次 abort；grace 后强收；
- Daemon HTTP Server 关闭 all connections，SSE 客户端不会阻塞退出。

无法在 `SIGKILL`/断电这类宿主强制终止中执行用户态清理；这类情况依赖宿主进程守护与启动时端口/残留检查。

## 7. 保留策略

Daemon 每轮完成及周期性 sweep 时执行：

1. 按完成时间淘汰超过 `--retention-ms` 的记录；
2. 按最旧优先淘汰超出 `--retention-max-completed` 的记录；
3. 默认只淘汰内存记录，**不删除证据目录**；
4. 显式设置 `--cleanup-run-dirs` 后，才删除被淘汰轮次的 `<outputDir>/<runId>/` 证据目录。

若生产需要长期保留验收证据，应关闭目录清理并将证据同步到独立归档；需要工控机磁盘周转时再显式开启。

## 8. 安全边界

- 所有 Daemon 路由校验 loopback 来源与 operator Bearer Token；不接受查询字符串 Token；
- Token 比较使用长度一致检查与 `timingSafeEqual`；
- 请求体上限 1 MiB；JSON 错误不回显请求体；
- Run config 只向 API/证据投影安全字段；密码、认证材料、Token 不进入 Runner trace、Hook Payload 或 daemon log；
- 每轮 Control/Read Token 独立生成并只返回给创建者一次；
- Daemon 拒绝 persistent state，防止上一轮 MFI/配对状态污染下一轮；
- 操作员原因字段与错误文本经过现有 diagnostic redactor。

## 9. 本机验证与外部缺口

自动化测试：

```sh
node --test tests/bench-daemon.test.cjs
```

覆盖：

- 2 并发 + 1 排队的三轮隔离，不同 Run ID、输出目录、Engine/Control 端口、Engine PID、Control/Read Token；
- 无 Token/错误 Token -> `401`，per-run read token 只能读不能 complete；
- Daemon status/detail/SSE 与 complete/abort；
- `PASS`、`PRODUCT_FAIL`、`ENV_ERROR`、`TIMEOUT` 四类结果；
- Hook/证据/trace/daemon log 不含控制 Token；
- 完成或 abort 后 Control 端口拒绝连接、Engine PID 消失；
- 强制 Watchdog 路径同时回收不响应 stop 的 Engine 和仍在睡眠的 Hook 子进程；
- 端口占用 `ENV_ERROR` 后释放端口可被下一轮干净复用；
- CLI `--token-env` + SIGTERM graceful shutdown 和 owner-only Token 文件约束；
- 数量保留 + 显式证据目录清理。

**外部缺口**：当前 CI/本机只使用 fake bench engine，不能证明 Windows 真机无线/有线链路、真实
`WinPlay.Platform.exe` 子进程树、锁屏/RDP 昼夜稳定性。Phase 4 的“连续 8 小时以上无人值守、无端口/进程泄漏”
验收仍需在 Windows 测试工控机配合真实 `mcarplay` 执行；任何 Daemon 测试通过都不替代 L3 实车验证。
