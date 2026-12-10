# Vehicle profile regression suite

The receiver loads `/info`, display geometry, view areas, HID descriptors, and audio formats from JSON files under `vehicle-profiles/`. Each profile records its evidence level. `captured` means a real capture; `project-regression` means a checked-in WinPlay regression; `synthetic-template` means a shape fixture used to exercise a capability combination. Toyota and BMW entries are synthetic templates until matching real `/info` captures are added.

## Add a vehicle profile

1. Add one `*.json` file using [`winplay-vehicle-profile-v1.schema.json`](../vehicle-profiles/schema/winplay-vehicle-profile-v1.schema.json).
2. Choose a capability set and audio preset from `capability-sets.json`, or add an explicit preset there.
3. Give every display a stable ID, a `main` or `cluster` role, pixel and physical dimensions, stream type, view areas, and safe area where known.
4. List every HID device with its UUID, kind, display association, contact count, or custom report descriptor. Keep the original capture and its source in `evidence`.
5. Run `npm run bench:fixtures` and `npm run test:bench`.

Select the profile through the Run Spec `profile` field, then start a new headless receiver run to apply it. Dynamic ViewArea, screen borrow and audio-focus actions are available through the live Control API.

## Headless CI fixtures

```powershell
npm run bench:fixtures
node scripts/winplay-vehicle-bench.cjs --headless --profile wide-2560x1200 --strict --output .\bench-runs\wide-report.json
```

The headless fixture runner validates generated `/info` snapshots, HID descriptor parsing and report encoding, normalized touch edges, short/long key reports, H.264 VideoConfig and access-unit parsing, PCM/AAC frame checks, profile dimensions, and a deterministic strict-conformance event timeline. The profile tests also send `/info` through a real receiver RTSP control socket. Reports use `winplay-vehicle-suite/v1` and contain per-profile negotiated snapshots, handshake and first-frame metrics, force-IDR latency, touch loopback timing, audio capability shape, drift checks, and strict error codes. The screen return fixture supplies synthetic non-black sample evidence; live Strict Mode samples a 16×16 grid from the first decoded canvas frame after screen return and reports `SCREEN_RECOVERY_BLACK_FRAME` or `SCREEN_RECOVERY_FRAME_MISSING` if it is black or never appears. CI does not perform a real phone pair-verify or media session; live protocol coverage still requires mcarplay or a paired CarPlay sender.

The `Vehicle profile regression` GitHub Actions workflow runs this suite and the project tests on every pull request and push to `main`, then uploads `vehicle-regression.json`.

## Live strict mode and Control API

Set `"strict": true` in the Run Spec. A live session writes `conformance.json` in the Run evidence directory. It captures actual video config, audio codec/format/rate/channels/latency, active ViewArea, raw and decoded screen-recovery delay, and sampled canvas pixels. Errors include `H264_B_FRAME`, `H264_IDR_MISSING_PARAMETER_SETS`, `IDR_RESPONSE_TIMEOUT`, `VIDEO_DIMENSIONS_MISMATCH`, `SCREEN_RECOVERY_BLACK_FRAME`, `SCREEN_RECOVERY_FRAME_MISSING`, `AUDIO_FORMAT_UNSUPPORTED`, `AUDIO_FRAME_INVALID`, `AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP`, `AUDIO_CLOCK_DRIFT`, `MODE_STREAM_STOP_TIMEOUT`, `FEEDBACK_JITTER`, `MEDIA_TIMESTAMP_NOT_MONOTONIC`, `MEDIA_FRAME_PTS_NOT_MONOTONIC`, and `AV_TIMESTAMP_OFFSET`.

`MEDIA_TIMESTAMP_NOT_MONOTONIC` checks the receiver's wall-clock arrival timestamp and can report batching when several frames are parsed in one millisecond. `MEDIA_FRAME_PTS_NOT_MONOTONIC` checks the 32.32 NTP presentation time in the cleartext screen-header bytes 8 through 15 and stores it in the bench-only `video.frame.framePtsUs` attribute. A zero header timestamp is treated as unavailable and does not affect Strict Mode. This telemetry does not change decoder or rendering behavior.

Start a live scenario through the headless CLI to enable the loopback Control API:

```powershell
$runId = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
node scripts/winplay-bench.cjs run `
  --config C:\bench\run.json `
  --control-file "C:\bench\control-$runId.json"
```

The Run Spec supplies `runId`, `scenario`, `profile`, `strict`, `transport`, authentication and Hook settings. No UI or desktop startup is involved.

The runner writes a private `winplay-bench-control/v2` endpoint file after the Control API starts. `ready` becomes true after the receiver emits `started`:

```json
{
  "schema": "winplay-bench-control/v2",
  "ok": true,
  "ready": true,
  "runId": "20261208-a1b2c3",
  "pid": 1234,
  "port": 54321,
  "controlToken": "one-run-bearer-token",
  "readToken": "one-run-bearer-token",
  "statusUrl": "http://127.0.0.1:54321/v1/status",
  "eventsUrl": "http://127.0.0.1:54321/v1/events",
  "observerUrl": "http://127.0.0.1:54321/observer",
  "profileId": "off",
  "scenarioId": "205-media-touch-recovery",
  "transport": "wired-usb",
  "mediaMode": "protocol-only",
  "runDir": "C:\\bench-runs\\20261208-a1b2c3",
  "createdAt": "2026-12-08T00:00:00.010Z",
  "expiresAt": "2026-12-08T00:01:00.000Z"
}
```

The file is written atomically, restricted to the current user (`chmod 0600` on POSIX and `icacls` inheritance removal on Windows), and contains one-run read/control tokens that are never written to stdout or Run evidence.

If preflight or startup fails, the CLI writes a retained failure file and exits with status `2`:

```json
{
  "schema": "winplay-bench-control/v2",
  "ok": false,
  "ready": false,
  "runId": "20261208-a1b2c3",
  "pid": 1234,
  "errorCode": "USB_DEVICE_NOT_READY",
  "error": "USB transport unavailable",
  "createdAt": "2026-12-08T00:00:00.000Z"
}
```

Common `errorCode` values include `CONFIG_INVALID`, `PREFLIGHT_FAILED`, `AUTH_MISSING`, `ENGINE_BUILD_MISSING`, `PORT_BUSY`, `CONTROL_PORT_BUSY`, `NETWORK_NOT_READY`, `USB_DEVICE_NOT_READY`, `USB_PARENT_MISMATCH`, `RUN_DIR_CONFLICT`, and `CONTROL_START_FAILED`.

The success file is removed when the Run finishes, aborts or the process exits. Failure files are retained for diagnosis. Automation should verify `schema`, `runId`, `ok`, and `ready`, then use `readToken` for status/SSE or `controlToken` for mutations.

The repository also provides a CLI controller that waits for the endpoint and drives the Control API without UI automation:

```sh
npm run bench:live -- --control-file C:\bench\control-<runId>.json --run-id <runId> \
  --actions C:\bench\actions.json --soak-seconds 60 --output C:\bench\summary.json
```

`actions.json` can be an array or `{ "actions": [...] }`. Each item accepts an optional CLI-only `delayMs` before the request:

```json
[
  {"delayMs": 500, "action": "borrow-screen", "durationMs": 3000},
  {"delayMs": 3500, "action": "viewArea", "index": 1},
  {"action": "audio-focus", "owner": "phone", "stream": "media"}
]
```

The CLI exits `0` when the final live status is not failed/timed out, `1` for those states, and `2` for endpoint, authentication or request errors. Its summary intentionally omits the bearer token.

```powershell
$headers = @{ Authorization = 'Bearer <token>' }
$body = @{ action = 'borrow-screen'; durationMs = 3000 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:<port>/v1/control' -Headers $headers -ContentType 'application/json' -Body $body
```

Other controls use `{ "action": "viewArea", "index": 1 }`, `{ "action": "audio-focus", "owner": "receiver", "stream": "radio" }`, and `{ "action": "hid", "kind": "telephony", "index": 1, "durationMs": 800 }`. Network conditions use `network-condition` with `ipv6LinkLocalOnly` and `mdnsDelayMs`. Packet faults use `fault` with `drop`, `jitter`, or `close` actions; for an RST reconnect, close `rtsp-control` with mode `rst`.

Example jitter injection:

```json
{
  "action": "fault",
  "fault": { "type": "jitter", "transport": "video-tcp", "direction": "in", "minMs": 20, "maxMs": 180, "count": 120 }
}
```
