# WinPlay Headless Bench - Phase 3

- **Status**: implemented for L2 mock and coverage CI
- **Scope**: loopback Mock Sender, Strict negative matrix, optional ffmpeg decode sampling, four-dimension coverage, and CI artifacts
- **Upstream design**: [BENCH-ARCHITECTURE.md](./BENCH-ARCHITECTURE.md)

## 1. Commands

```sh
npm run build:engine

node scripts/winplay-bench.cjs mock-suite \
  --suite scenarios/mock-suite/phase3-mock-suite.json \
  --output-dir bench-runs/mock-suite

node scripts/winplay-bench.cjs coverage \
  --runs-dir bench-runs/mock-suite/phase3-vehicle-matrix \
  --out bench-runs/coverage
```

`mock-suite` returns `winplay-bench-mock-suite-result/v1` JSON on stdout. It does not require a phone, Bluetooth, Wi-Fi, audio device, or display.

## 2. Loopback Mock Sender

`src/bench/mock-sender.cjs` drives the built `CpStack` through real loopback sockets:

1. Encrypted RTSP control TCP with HAP pair-verify.
2. Session and stream-level `SETUP`, `RECORD`, `/feedback`, `/command`, and `TEARDOWN`.
3. AirPlay screen TCP with avcC config and `ChaCha20-Poly1305`-sealed H.264 access units.
4. Audio UDP with `ChaCha20-Poly1305`-sealed packets and MainAudio/AltAudio setup.
5. Event TCP for HID command delivery and touch round-trip responses.

The controller and accessory pairing keys are process-local and deterministic for the mock run. No production pairing, identity, or credential files are read or written.

`scenarios/mock-suite/phase3-mock-suite.json` expands `profiles: ["*"]`, runs every checked-in vehicle profile in Strict mode, executes all ten `FaultAdapter` actions, and runs the negative matrix.

Artifacts are written under `<output-dir>/<suite.id>/`:

```text
suite-summary.json
strict-matrix.json
faults.json
event-ordering.json
v8-coverage/mock-suite-v8.json
profiles/<profile-id>/{manifest,summary,conformance,trace}.json|ndjson
mutations/off-socket-negative/{manifest,summary,conformance,trace}.json|ndjson
```

## 3. Strict Negative Matrix

The matrix validates every stable code exported as `STRICT_RULE_CODES` by `src/engine/bench/conformance.ts`:

```text
SCREEN_RECOVERY_BLACK_FRAME
SCREEN_RECOVERY_FRAME_MISSING
H264_B_FRAME
H264_IDR_MISSING_PARAMETER_SETS
MEDIA_FRAME_PTS_NOT_MONOTONIC
IDR_RESPONSE_TIMEOUT
FEEDBACK_JITTER
MODE_STREAM_STOP_TIMEOUT
AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP
AUDIO_CLOCK_DRIFT
AUDIO_FORMAT_UNSUPPORTED
AUDIO_FRAME_INVALID
MEDIA_TIMESTAMP_NOT_MONOTONIC
AV_TIMESTAMP_OFFSET
VIDEO_DIMENSIONS_MISMATCH
```

The direct negative cases use `StrictConformanceMonitor`. In addition, the socket-negative run injects malformed H.264, PTS regressions, audio-before-ownership, bad audio format/frame, feedback jitter, late IDR, and a late screen stop over real loopback transports. `event-ordering.json` proves a ScenarioRunner `eventOrder` assertion rejects `video.first-frame` before `pair.verify.completed`.

## 4. Decode Sample

Set `mediaMode: "decode-sample"` in a run config or mock suite. The sampler:

1. Collects SPS/PPS from avcC and the first IDR access unit.
2. Runs ffmpeg as a subprocess to decode one frame.
3. Writes `samples/decode-0001.png`.
4. Scales the decoded frame to 16x16 and records `nonBlackPixels` / `sampledPixels`.

ffmpeg is resolved from `WINPLAY_FFMPEG`, then `PATH`. If it is absent, preflight returns `FFMPEG_MISSING` and the run exits as `ENV_ERROR` (2); it never silently passes. A present-ffmpeg decode failure is a `PRODUCT_FAIL`.

## 5. Coverage

`src/bench/coverage.cjs` produces `coverage-report.json`, `coverage-report.md`, and `coverage-report.html`.

The stable JSON schema is [winplay-bench-coverage-v1.schema.json](../src/bench/schema/winplay-bench-coverage-v1.schema.json). Its four dimensions are:

1. `codeCoverage`: V8 precise function/range coverage for protocol, engine bench, and bench shell modules.
2. `vehicleProfiles`: checked-in profile matrix for `L2-mock`, `L2.5-live-wireless`, and `L2.5-live-wired`.
3. `capabilities`: display, ViewArea, SafeArea, input, audio codec/rate/stream, and run tags.
4. `faultsAndStrict`: all ten fault actions plus every stable Strict rule, including where each was observed.

The mock suite captures V8 precise coverage in-process, so CI does not need a separate c8 wrapper.

## 6. CI

`.github/workflows/vehicle-regression.yml` runs the focused Phase 3 tests and the full L2 mock suite on Ubuntu and macOS, then aggregates coverage and uploads both artifact trees. The Linux leg installs ffmpeg so decode-sample tests execute there; macOS skips decode tests if ffmpeg is unavailable.
