# PAX Calima Enhanced for Homebridge

Local Bluetooth control for Pax Calima and Vent-Axia Svara extract fans. This unofficial community fork is based on SvaraHome v2.5.2 by Kernowek Consulting and its contributors. [Upstream source](https://github.com/KernowekConsulting/homebridge-pax-calima/tree/v2.5.2) · [Apache 2.0 license](LICENSE) · [Attribution](NOTICE)

Requires Homebridge 1.8 or later in the 1.x line, or Homebridge 2.x, and Node 22.12+ in the 22.x line, Node 24.x, or Node 26.x. The Raspberry Pi guide covers [migration, first tests and rollback](MIGRATION.md).

| Apple Home control | Behaviour |
| --- | --- |
| Fan | Shows measured speed as a percentage of 2500 RPM. The speed reading is read-only. Off starts timed Pause. On clears either temporary override. |
| PAX - Boost | Starts a timed Boost at the configured target speed. Off clears Boost. Visible by default. |
| Pause Fan | Starts or clears timed Pause. Enable the separate switch with `showPauseSwitch`. |
| Silent Hours | Enables or disables the saved quiet-hours schedule while retaining its times. Enable with `showSilentSwitch`. |
| PAX - Higher baseline | Optional Pax Calima switch for the persistent baseline preset. On selects Home and Off selects Away. |

## Installation

Search for `homebridge-pax-calima-enhanced` in the Homebridge Plugins UI or install it in the npm runtime used by Homebridge. The plugin communicates only over local Bluetooth; it does not send telemetry to a cloud endpoint. Fan PINs and Bluetooth addresses remain in the local Homebridge configuration; protect its backups and never attach config files or BLE packet traces to public issue reports.

## Configuration

Keep the existing fan address and PIN when migrating. Keep leading zeroes in the PIN. Use the fully qualified platform identifier to select the fork explicitly.

| Setting | Value |
| --- | --- |
| `platform` | `homebridge-pax-calima-enhanced.PaxCalima` |
| `fans[].mac`, `fans[].pin`, `fans[].name` | Fan Bluetooth address, six- or eight-digit PIN as a string, and optional name. |
| `pollIntervalSeconds` | Defaults to 60, accepts integers from 10 through 300. Boot, adapter recovery, command confirmation and the expected end of an override can trigger earlier reads. |
| `bluetoothBackend` | Defaults to the Noble backend selected for the host. On Linux, select `bluez` to use BlueZ over D-Bus. See the migration guide for its optional dependency. |
| `logCommandTiming` | Defaults to false. Set true to log timing for Boost, Pause and return to automatic. |
| `boostMinutes`, `pauseMinutes` | Each defaults to 10. Range is 1–60 minutes. |
| `boostRpm` | Defaults to 2000. Range is 1000–2500 RPM in steps of 25. |
| `fans[].maxManualRpm` | Optional Boost target cap. Defaults to 2400 RPM. Keep the cap at a target verified on your fan. |
| `showBoostSwitch`, `showPauseSwitch`, `showSilentSwitch` | Default to true, false and false, respectively. |
| `silentHoursStart`, `silentHoursEnd` | Optional `HH:MM` pair. A changed configured schedule is saved and verified once. |
| `fans[].baselineVentilation` | Omit to leave baseline control disabled. Configure `awayRpm`, a higher `homeRpm`, and the independently checked `expectedLightRpm` and `expectedHumidityRpm` references for that fan. Accepted configuration range is 25–2500 RPM in steps of 25. |

## Commands and feedback

Homebridge accepts a command into memory and responds promptly using the last verified value. If it has no fresh value, the HAP write can report a communication error while the accepted request is attempted. A subsequent read or event reflects confirmed device state. For a burst of writes, a 200 ms window combines identical requests and keeps the latest conflicting request for each control. Boost, Pause and Fan On share one temporary-override queue. Turning off an individual switch only cancels its own override. Writes already handed to the Bluetooth adapter may complete before a replacement is applied.

A temporary Bluetooth failure can trigger at most three attempts in total, five seconds apart after a failure, with a 30-second deadline for starting a command write. Queued commands expire on shutdown or restart. The fan's own timers continue to run. A lost acknowledgement is checked against readback before repeating a write, and rejected readback ends the request. Fresh telemetry stays available through a transient background poll failure for up to twice the polling interval plus 15 seconds.

## Persistent baseline on Pax Calima

In **Homebridge → Plugins → PAX Calima Enhanced → Settings**, open the fan's **Baseline ventilation** section. **Standard baseline (RPM)** is used when the switch is off and **Higher baseline (RPM)** is used when it is on. Enter both verified sensor references to enable the switch. Saving configuration stores the targets. Operating the switch applies the selected profile to the fan. When changing a target, select the other profile before saving so the saved device value still matches a configured profile during the restart.

The optional switch uses the documented six-byte fan-speed preset containing humidity, light and baseline RPM. It reads the preset, copies the stored humidity and light values byte for byte, updates the baseline word and verifies the full payload after a write. It uses the fan's multi-mode and leaves sensor configuration and baseline days untouched. If the saved speed matches neither profile, only the profile switch has unknown status during an otherwise successful poll. The effectiveness of a particular RPM depends on the installation, so use the manufacturer's app and observed ventilation to choose the two speeds. Baseline writes are refused unless independently verified light and humidity settings match before the write. Supervise the first trial and confirm that all three settings remain correct in the manufacturer app before using this feature in automation. If any reference changes unexpectedly, restore the original settings and disable baseline control. [Protocol layout](https://github.com/PatrickE94/pycalima/blob/33ead33a1b78a94bd36418f935d8e8f7e8294a7e/characteristics.md#fan-speed-settings) · [Reference UUID and payload](https://github.com/PatrickE94/pycalima/blob/33ead33a1b78a94bd36418f935d8e8f7e8294a7e/pycalima/Calima.py)

## Local checks

```sh
npm ci
npm run check
npm run check:native
npm test
HOMEBRIDGE_TEST_MODULE=homebridge1 npm test
npm pack --dry-run
```

Checks cover both Homebridge versions using simulated Bluetooth and check that the native dependency loads on the local system. Upstream attribution and the Apache 2.0 license are retained in NOTICE and LICENSE.
