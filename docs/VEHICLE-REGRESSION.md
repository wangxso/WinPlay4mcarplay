# Vehicle profile regression suite

The receiver loads `/info`, display geometry, view areas, HID descriptors, and audio formats from JSON files under `vehicle-profiles/`. Each profile records its evidence level. `captured` means a real capture; `project-regression` means a checked-in WinPlay regression; `synthetic-template` means a shape fixture used to exercise a capability combination. Toyota and BMW entries are synthetic templates until matching real `/info` captures are added.

## Add a vehicle profile

1. Add one `*.json` file using [`winplay-vehicle-profile-v1.schema.json`](../vehicle-profiles/schema/winplay-vehicle-profile-v1.schema.json).
2. Choose a capability set and audio preset from `capability-sets.json`, or add an explicit preset there.
3. Give every display a stable ID, a `main` or `cluster` role, pixel and physical dimensions, stream type, view areas, and safe area where known.
4. List every HID device with its UUID, kind, display association, contact count, or custom report descriptor. Keep the original capture and its source in `evidence`.
5. Run `npm run bench:fixtures` and `npm run test:bench`.

The profile selector shows screen size, view areas, input kinds, audio formats, and capture status. Select a profile and restart the receiver to apply it. Dynamic ViewArea and audio-focus controls require a live scenario run.

## Headless CI fixtures

```powershell
npm run bench:fixtures
node scripts/winplay-vehicle-bench.cjs --headless --profile wide-2560x1200 --strict --output .\bench-runs\wide-report.json
```

The headless fixture runner validates generated `/info` snapshots, HID descriptor parsing and report encoding, normalized touch edges, short/long key reports, H.264 VideoConfig and access-unit parsing, PCM/AAC frame checks, profile dimensions, and a deterministic strict-conformance event timeline. The profile tests also send `/info` through a real receiver RTSP control socket. Reports use `winplay-vehicle-suite/v1` and contain per-profile negotiated snapshots, handshake and first-frame metrics, force-IDR latency, touch loopback timing, audio capability shape, drift checks, and strict error codes. The screen return fixture supplies synthetic non-black sample evidence; live Strict Mode samples a 16×16 grid from the first decoded canvas frame after screen return and reports `SCREEN_RECOVERY_BLACK_FRAME` or `SCREEN_RECOVERY_FRAME_MISSING` if it is black or never appears. CI does not perform a real phone pair-verify or media session; live protocol coverage still requires mcarplay or a paired CarPlay sender.

The `Vehicle profile regression` GitHub Actions workflow runs this suite and the project tests on every pull request and push to `main`, then uploads `vehicle-regression.json`.

## Live strict mode and Control API

Enable **Strict Conformance Mode** in the profile panel or launch WinPlay with `--strict`. A live session writes a detailed JSON report under the app data directory at `bench-runs/strict/`. It captures actual video config, audio codec/format/rate/channels/latency, active ViewArea, raw and decoded screen-recovery delay, and sampled canvas pixels. Errors include `H264_B_FRAME`, `H264_IDR_MISSING_PARAMETER_SETS`, `IDR_RESPONSE_TIMEOUT`, `VIDEO_DIMENSIONS_MISMATCH`, `SCREEN_RECOVERY_BLACK_FRAME`, `SCREEN_RECOVERY_FRAME_MISSING`, `AUDIO_FORMAT_UNSUPPORTED`, `AUDIO_FRAME_INVALID`, `AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP`, `AUDIO_CLOCK_DRIFT`, `MODE_STREAM_STOP_TIMEOUT`, `FEEDBACK_JITTER`, `MEDIA_TIMESTAMP_NOT_MONOTONIC`, and `AV_TIMESTAMP_OFFSET`.

Load and start a live scenario to enable the loopback Control API. The UI reveals its `127.0.0.1` URL and one-run bearer token. Example request:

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
