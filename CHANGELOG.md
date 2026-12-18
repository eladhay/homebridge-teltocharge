# Changes

## 0.1.0-preview.8

- Requests a fresh connector report after the matching StopTransaction when the previous reading is no longer valid. The command still needs a real idle status to succeed. The follow-up request cannot issue another Stop.

## 0.1.0-preview.7

- Supports a supervised Default ID trial and a separately authorized return to no-authorization mode. Requires a private opt-in, matching station, fresh idle report, single-use permit and readback.
- Documents the observed card-free charge status and the refused remote Start from two different connector states in mode 1.

## 0.1.0-preview.6

- Keeps fresh Home readings available when the station explicitly reports an unsupported action. The write still fails. Repeated taps cannot resend that Start until an unplug report or a confirmed session, or that Stop for the same transaction.
- Adds regression tests for the observed refusal while Finishing, contradictory transaction evidence, fresh reads, lost connections, and the next cable session.
- Requests a meter report once per connection for an untracked native pause or Finishing state. An unexpected transaction reference blocks a duplicate Start and can never supply a Stop ID.

## 0.1.0-preview.5

- Distinguishes a declined operation from a lost connection. Records bounded command and authorization outcomes without message contents or identifiers.
- Requests fresh connector status five seconds after identification when the first report is missing. Preserves the one-command limit and requires an observed transaction before confirming Start.

## 0.1.0-preview.4

- Allows an explicit paired Start request after a fresh Finishing report when native mode is confirmed and no open transaction is known. Adds simulator coverage for faults, stale state, blocked duplicate sessions and the first manual request after commissioning.

## 0.1.0-preview.3

- Adds verified native plug and charge on supported TeltoCharge firmware, with an optional single-use local permit for the no-authorization setting.
- Allows charger-originated sessions on the verified connector and prevents an immediate repeat after Stop during the same cable session.

## 0.1.0-preview.2

- Shows fresh paused reports as inactive when no session is confirmed and requires a verified transaction for Stop.
- Requires an authenticated HomeKit connection for real writes and limits OCPP peers to the selected local subnet.
- Adds an optional, manually initiated request for a waiting station and tests for repeated attempts, conflicting telemetry and unpaired clients.

## 0.1.0-preview.1

- Introduces a single HomeKit outlet for a TeltoCharge EVC121 session and its charging status.
- Adds an offline browser demo and a separate simulated Homebridge accessory.
- Supports an opt-in OCPP 1.6J listener with TLS, station verification and host-local control permissions.
- Includes automated checks for delayed and duplicate events, uncertain commands, cached HomeKit state, desktop and mobile demo scenarios, and offline package installation.

This milestone has no physical charger or production installation claim.
