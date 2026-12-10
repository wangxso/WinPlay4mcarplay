# WinPlay scenario bench

The scenario bench is an opt-in L2 harness. It has a versioned JSON format, a virtual clock for deterministic replay, generation-scoped fault rules, and evidence output. A headless replay does not open a control port, Bluetooth, Wi-Fi, TCP, or UDP sockets; a live scenario opens only a loopback Control API.

## Run a replay

```powershell
npm run bench:scenario:list
npm run bench:scenario -- --scenario scenarios/201-r4b-03-late-4301-after-cancel.json
```

Evidence is written beneath `bench-runs/<scenario>-<timestamp>-<run-id>/` by default. Pass `--output <directory>` to select another parent directory. Each run writes:

- `manifest.json`: WinPlay commit, candidate SHA when supplied, scenario SHA-256, seed, host/runtime and L2 scope.
- `trace.ndjson`: ordered events with relative time, sequence, generation, transport, byte counts and sanitized attributes.
- `summary.json`: assertion results, event counts, timeout/cleanup state, L2 verdict and exit code.

The CLI exits `0` when all assertions pass and `1` when an assertion fails or execution times out. Invalid input exits nonzero. For a candidate mcarplay revision, set `MCARPLAY_CANDIDATE_SHA` or pass `--mcarplay-sha`.

## Scenario contract

Use `scenarios/schema/winplay-bench-v1.schema.json` as the editor schema. Runtime validation is authoritative and rejects password, private key, certificate and pairing-secret fields. Network profiles use `credentialRef`; evidence hashes SSIDs, addresses, identity and binding values. Raw payloads are not written to evidence.

`replay` describes observed input events for deterministic local verification. A scenario without `replay` is intended for event-driven live execution through the Control API or an external orchestration hook. The same `ScenarioRunner` and `BenchController` serve both modes. `current`, `next`, or numeric generation selectors scope event matches and injected faults. `eventOrder` supports `generation: "any"` for cross-generation races.

In a live `201-r4b-03` run, cancel the iPhone's network-join prompt while keeping its RFCOMM link alive, then click **Mark iPhone network join canceled**. This records `network.cancelled` and arms the one-time late-`0x4301` replay rule for the current generation.

For unattended Windows execution, put the scenario path in a `winplay-bench-run/v1` Run Spec and launch the pure Node CLI:

```powershell
node scripts/winplay-bench.cjs run --config run.json --control-file control.json
```

The endpoint file exposes `{ready, runId, controlToken, readToken, statusUrl, eventsUrl, profileId, scenarioId, transport, runDir, expiresAt}` only after the loopback Control API is started; `ready:true` follows the receiver `started` event. See [`HEADLESS-BENCH-PHASE1.md`](HEADLESS-BENCH-PHASE1.md) for the current Control/SSE contract.

Drive the endpoint from a terminal with `npm run bench:live -- --control-file <control.json> --run-id <runId> --actions <actions.json>`, or use the Control API directly. The legacy live CLI waits for `ready`, sends actions, optionally soaks, and writes a token-free summary JSON.

## Current example scenarios

The sample set covers #201 R4B-03/05/06/07, #203 endpoint ordering, #204 network-profile/binding identity rotations, and #205 media/first-frame/audio/touch plus Chery geometry. They validate the runner, evidence format and modeled event sequence. They do not by themselves reproduce behavior on a physical iPhone. Protocol event observation and transport fault hooks are required for a live L2 receiver run; real Wi-Fi association, Bluetooth behavior and vehicle UI remain L3.

## Fault action semantics

- `delay`, `drop`, `repeat` and `suppressAck` match transport, direction, message ID where specified, and generation.
- `hold` buffers matching resources in that generation and releases them at `releaseAfter`.
- `close`, `replaceIdentity`, `rotateNetwork` and `resetReceiver` delegate to the active runtime hooks. Physical network operations must be provided by an external fixture; the bench does not alter the host's Wi-Fi configuration.
- Rules are cleared at run completion and are never installed when the bench controller is not started.

The replay CLI simulates event-level results with a virtual clock. It is useful for deterministic regression and CI, and is not evidence that a TCP/UDP socket or a real pairing exchange was fault-injected.
