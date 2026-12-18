# Changes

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
