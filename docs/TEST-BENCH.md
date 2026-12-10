# WinPlay compatibility test bench

WinPlay provides L2 software receiver cases for the Android mcarplay sender. These profiles follow mcarplay [issue #164](https://github.com/wangxso/mcarplay/issues/164) and its linked reports. They reproduce selected protocol behavior and do not establish real vehicle compatibility.

## Profiles

| Profile | Upstream reference | Behavior under test |
| --- | --- | --- |
| CarLetter / MRKOO | [Issue #223](https://github.com/wangxso/mcarplay/issues/223) | Advertises Interface TSL_9859, CarPlay, CarLetter, AirPlay 475.8.2, a 1200x1672 display, and no head-unit audio output. Each enabled post-RECORD probe (iAPSendMessage or DataStream type 130) schedules a receiver shutdown 650 ms after RECORD. The triggers can be tested separately. |
| Volkswagen VW3161 MFi | [Issue #230](https://github.com/wangxso/mcarplay/issues/230) | Advertises Volkswagen / VW3161. On the first round, it withholds iAP2 acknowledgements after a 32-byte 0xaa02 challenge. Progress is stored locally. Later starts require a 20-byte challenge. An initial 20-byte challenge is also accepted, so a fixed sender can be checked without first forcing the failure. |
| Wide display geometry | [Issue #127](https://github.com/wangxso/mcarplay/issues/127) and [PR #129](https://github.com/wangxso/mcarplay/pull/129) | Reports a 2560x1200 main display to the sender while WinPlay renders into the selected Windows display. Compare requested, returned, and decoded dimensions. |
| Chery Tiggo | [mcarplay issue #149](https://github.com/wangxso/mcarplay/issues/149) | Keeps three geometries separate: CarWith source canvas 1920x720, /info and AirPlay output 1280x720@30 with physical size 243x91 mm, and a local 1920x720 receiver test canvas that stretches the decoded frame. /info uses CHERY / Tiggo / 320.17.7, omits main viewAreas, and keeps the single display UUID and WinPlay HID descriptors. SETUP omits viewAreas while retaining iAPChannel. |

The default profile is ordinary WinPlay. Profiles apply only to wireless receiver sessions and only after selection.

## Windows audio isolation

The settings window no longer hosts the audio decoder or its 10 ms pump. Windows audio events are routed to a hidden dedicated Electron renderer (`src/ui/audio.html`) with `backgroundThrottling: false` and autoplay enabled. High-rate `audio`, `audio-active`, `audio-volume`, `mic-*` and `audio-close` messages go only to that renderer; the main settings window receives only `audio-config` for media-format display and `stopped` for lifecycle state.

This isolates the WebCodecs jitter buffer from the compatibility-bench page and other settings-window work. If the dedicated audio renderer exits unexpectedly, WinPlay stops the active receiver; the next start recreates the audio host.

## Run a case

1. Pair the test phone with Windows and configure the wireless network as for a normal WinPlay session.
2. Open Compatibility bench, choose a profile, and click Start receiver or Apply and reconnect.
3. Connect mcarplay to WinPlay. For VW3161, leave WinPlay running through the silent round, then start the receiver again before the next connection. The bench retains challenge progress in local settings.
4. Export WinPlay diagnostics from About > Logs. The report contains profile events and protocol timing without challenge bytes or network identifiers.

## Automated workflow

- `npm run test:bench` runs the offline Chery protocol, display geometry, touch mapping, launch-option, and session-report regressions.
- `npm run bench:chery` rebuilds the engine, selects `chery-149` even if another profile was saved, and starts or restarts the receiver. It can also activate the already-running source build.
- `npm run bench:chery:check` checks the latest WinPlay attempt for the Chery profile, 1280x720@30 declaration, omitted viewAreas, receiver listener, and selected paired phone. Add `-- --require-video` after an iPhone run to require MFi authentication, a CarPlay session, a VideoConfig event, and a decoded frame. A `receiver-passed` result covers WinPlay's side only. Add `-- --json` to emit machine-readable output or `-- --diagnostics <path>` to check an exported report.

The offline suite needs no phone. A full run still needs a paired iPhone and the mcarplay debug build. The sender's 1920x720 CarWith request and source SPS are recorded by mcarplay, so they are not inferred from WinPlay's receiver log; compare those sender events with the checked WinPlay VideoConfig and decoded-frame records. The geometry test covers left, center, and right coordinate mapping without sending synthetic input to a connected phone.

## Chery #149 two-round check

1. Use the same phone and choose Automatic resolution and 100% scaling in mcarplay. With the ordinary WinPlay profile, connect once and confirm the sender requests 1280x720 from CarWith.
2. Select Chery Tiggo (#149), restart the receiver, and connect again. In the mcarplay debug logs, check for a 1920x720 wide-layout request, the actual source SPS size, and the outgoing VideoConfig. The expected VideoConfig is 1280x720. If the SPS is another size (for example 1280x480), record it separately and use the final VideoConfig as the transmitted size.
3. WinPlay shows the actual decoded AirPlay dimensions in the profile panel and stretches that decoded frame over the 1920x720 local canvas. Check that the right-side controls are complete and circles look round, then click the left, center, and right positions. Touch coordinates are measured over the full local canvas.

The sender request, source SPS, and VideoConfig come from mcarplay logs. WinPlay can report its received decoded dimensions and render/touch behavior; the vehicle's final display rectangle still requires an in-car check.

## Evidence boundary

This is an L2 protocol simulation. It cannot reproduce physical Bluetooth/RFCOMM controller behavior, a receiver's actual reboot firmware, vehicle audio routing, or a vehicle display pipeline. The CarLetter profile treats a post-RECORD iAPSendMessage as the reported MIB3 probe and does not validate its application payload. Record the phone build, profile, candidate commit, video/audio/touch result, and exported diagnostics when reporting a run upstream. A bench pass must not be described as L3 vehicle validation.
