# Changes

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
