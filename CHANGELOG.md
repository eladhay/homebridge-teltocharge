# Changes

## 0.3.5

### Recovering a TeltoCharge session

- Keep a confirmed session visible in Home through brief delays while its evidence is current. Two consistent zero readings can keep a previously confirmed paused session visible after connector status expires. Stop and live watts still require their own fresh evidence.
- Tolerate a compatible late or repeated reading during recovery. An old reading cannot extend a deadline or count toward the four fresh readings needed to confirm a session from meters alone. Conflicting data still interrupts control.
- Allow a new Home Start when a returning charger reports Preparing and the previous meter reference belongs to a declined session. That reference cannot authorize Stop or a duplicate Start.
- Keep an early Default ID authorization pending through healthy station updates. If the mode check times out, check the setting once more when fresh readings resume for a session issued by the bridge.

### Connection and controls

- Give TeltoCharge more time to complete TLS and finish fragmented messages. Space out retries and pause routine reads while waiting for a WebSocket reply. A recovering charger can get an earlier connector check after refused reads, or one retry if a delayed reply blocked the last check before expiry.
- Pause Home commands after 15 seconds without a pong. Eligible quiet connections get additional time to reply. A matching recovered session can wait up to 60 seconds from the first unanswered ping, even if an OCPP report arrives partway through the wait.
- Let a new authenticated connection from the same address replace a silent one during recovery. The new connection must confirm its own status and permissions. The bridge never replays a charging command.

### Diagnostics

- Show delayed replies, recoveries, timeouts and authenticated replacements separately in Plugin Config. Distinguish a command held before transmission from one interrupted in flight.
- Group malformed WebSocket frames by cause and limit repeated warnings. The bridge still rejects invalid frames and keeps raw receiver text out of logs.

## 0.3.4

- When the connector is confirmed available with no car, an On tap on the Matter outlet reports Off again. It sends no Start and leaves nothing queued for the next plug-in. An unavailable charger or a failed charging request still returns an error.

## 0.3.3

- Recover a TeltoCharge Default ID session from a consistent series of live readings even if the status arrives first, comes from the previous connection, or never arrives. Recovery works after a pause without requiring a previous Stop on this cable.
- Keep Home informed while confirming the session. A reported load can stay visible after an inconclusive Stop. New evidence can restore Stop for the same session without replaying a command.
- Recheck stored exclusions before sending Stop to a recovered meter ID. Retain up to eight recent decision changes for local troubleshooting, without logging transaction IDs, tags or readings.
- Keep session recovery working when you save the same Access settings again after the charger received a declined Start.

## 0.3.2

- The Donate heart in Homebridge UI and the Sponsor button on GitHub now offer GitHub Sponsors and Ko-fi alongside PayPal. Contributions remain optional. Charger controls, settings and pairing are unchanged.

## 0.3.1

- You can now support development through PayPal using the Donate heart in Homebridge UI or the Sponsor button on GitHub. Contributions are optional. Charger controls, settings and pairing are unchanged.

## 0.3.0

- Look for **TeltoCharge – OCPP EV Charger** in Homebridge. The package name, platform alias, EVC121 settings and existing outlet identities remain unchanged.
- A new setup can opt into [experimental single-connector OCPP 1.6J](docs/GENERIC.md). Inspection verifies a station over WSS before an administrator can grant Home control.
- **Will my charger work?** guides new generic owners through five compatibility questions before entering station details. EVC121 owners and saved profiles skip the questions.
- The secure sign-in question checks certificate and address requirements and lets generic stations use a **Text** or **Hex** password. Existing generic credentials keep Text. Renewal and rollback preserve the selected format with its credentials.
- The [charger guide](docs/GENERIC.md) compares regional models and identifies which capabilities still need confirmation.
- HomeKit and optional Matter share one manually requested session. Supported meter reports are read passively. The generic profile has no card-free mode or charger configuration writes.
- Generic testing uses simulated chargers only. Keep the existing profile on an EVC121.

## 0.2.2

### Reconnect and recover control

- Recognize a previously registered TeltoCharge on an authenticated reconnect even when it omits a new startup message. In Default ID mode the station may ask for authorization before it reports connector status.
- Recover the open session from matching reports on the same cable. Match a delayed end to its transaction. Recheck the stored ID and charger identity before sending Stop. The bridge never replays a Home command on reconnect.
- Confirm Home Off when both the matching Remote end and the command acceptance arrive, in either order. While waiting up to 90 seconds for connector status, clear old readings and keep Start unavailable. Conflicting evidence cancels this display.
- See the last connection events, missing evidence and measured power separately in **Plugin Config → Checks**. A session can be On while the car draws 0 W.

### Upgrading

Back up Homebridge, keep the same child bridge and pairing, and follow the [upgrade instructions](docs/INSTALL.md#upgrade-a-previously-registered-charger). A wallbox that supplies neither current status nor sufficient matching transaction reports can leave Home unavailable. Check the car before retrying and use its controls to stop if needed. [Review the tests and limits](README.md#what-has-been-tested).

## 0.2.1

### Charging and recovery

- Check Default ID in advance while the station is idle. A fresh plug-in still needs a verified charger and a recent connector report. The bridge never sends an automatic remote Start.
- Retry identification and late status reads within bounded deadlines. During a delayed heartbeat, block new commands and settings changes. A heartbeat alone cannot make an old charger reading current.
- Preserve recently ended transaction IDs. When a paused session matches a Start that the bridge previously declined on the same cable, a deliberate Home On can end that session before requesting a new one. The bridge never sends Stop using a guessed ID.
- Reconcile interrupted Start and Stop requests with charger reports. Checks and Live monitoring flag commands that remain unconfirmed. Commands are never replayed after a reconnect.

### Apple Home and monitoring

- Keep an open session On when the vehicle pauses at zero watts. Show Off after a confirmed Stop while waiting briefly for connector status. Hide stale readings and keep controls unavailable when the bridge lacks the evidence needed to use them.
- Check the latest Matter switch value before restoring reachability. A connection loss can still produce No Response while the bridge recovers.
- For existing live monitoring installations, recheck meter settings up to three times if the check times out. Display watts only after verification and a fresh matching sample. Settings writes are never retried.
- Group recurring log warnings and move routine traffic to debug logs. Keep command failures, certificate reminders and confirmed session changes visible.

## 0.2.0

- Added **Checks → Live monitoring** in Plugin Config. The dashboard works with the existing HomeKit child bridge.
- Added optional 15-second OCPP reporting of six measurements with explicit consent, a saved baseline, readback and restoration. Expired, disputed and missing readings stay unknown.
- Added an independently selectable Homebridge Matter outlet with session controls and energy measurements for compatible controllers. The original HomeKit outlet keeps its identity.
- Added sample meter readings to the demo, desktop and mobile screenshots, and a [guide to monitoring and Matter](docs/MONITORING.md).
- Existing installations keep both features off until configured. If you change reporting, [restore it before withdrawing Home control or downgrading](docs/INSTALL.md#roll-back-or-remove).

## 0.1.1

- The running OCPP listener warns in the Homebridge log four weeks, two weeks, one week and one day before its server certificate expires, and again at expiry. Each warning includes the UTC expiry time and how to renew. Startup or wake produces one reminder for any missed deadlines.
- Added the Verified by Homebridge badge and a [renewal and rollback guide](docs/INSTALL.md#renew-the-server-certificate). Upgrading preserves credentials, pairing and charger settings. Renewal stays manual.

## 0.1.0

- Check the session and request Start or Stop from a single Apple Home outlet. A car waiting for its timer can have an open session with no power draw.
- Set up a local OCPP 1.6J connection in Homebridge UI, download the public root and verify the station before giving Home access. Card-free charging requires a separate opt-in.
- Try the offline simulator without a charger. After a disconnect, the plugin waits for fresh status and matching transaction evidence before it can recover Stop. It never replays an old command.
- See [tested configurations and limitations](README.md#what-has-been-tested) before enabling OCPP. Check plug-in charging, scheduled charging and backend outages with your own car. This release supports Homebridge only.

## 0.1.0-preview.26 · Private preview

- Targets Homebridge only. All HOOBS references below describe unsupported lab experiments with simulated chargers.
- Reports unanswered identity probes and compares early transaction samples on each connection. Handles a narrow Default ID case where an online wallbox skips Preparing after a previous Stop. Lab only. Keep the bridge running and connected for unattended plug-ins.
- Records supervised preview.25 results. An existing session recovered after a short restart and the driver stopped it from Home. Continuous power was unverified. A new offline plug-in prompted for authorization, then charged after reconnection without a confirmed Home session to stop.
- On preview.25, the first online plug-in after that outage skipped Preparing and failed. The next reported Preparing and succeeded. A scheduled wake remains untested.

## 0.1.0-preview.25 · Private preview

- Requests identification immediately if the wallbox sends queued transaction data first. Allows one extra identity request with a fixed 60-second deadline on these connections. Other connections retain the 20-second deadline.
- Keeps up to 128 declined start samples in memory across socket reconnects. A retry cannot become a new session just because its timestamp falls within the clock tolerance. A previously issued receipt can still be returned after verification. Stop requires fresh evidence.
- Records earlier supervised online plug-in and Home control tests. See preview.26 for the subsequent hardware observations on this version.

## 0.1.0-preview.24 · Private preview

- Answers an early card-free authorization when an authenticated, opted-in Default ID wallbox waits for a response before reporting Preparing. Requires fresh idle evidence. An authorization alone does not open a session, enable Home Start or cancel a previous Stop.

## 0.1.0-preview.23 · Private diagnostic preview

- Reports whether the wallbox requested authorization or a transaction before connector confirmation. Logs when that request is released, expires or meets another idle report. Includes authorization results for deferred requests. Keeps identifiers and message content private. Charging decisions are unchanged.

## 0.1.0-preview.22 · Private preview

- Shows recovered sessions, pending commands and Stop availability separately in Homebridge. The experimental HOOBS terminal guide also reports recovery.
- Distinguishes a new Start from a repeated receipt, including a Start held for a fresh connector report. Keeps transaction IDs out of status and logs.
- Separates first-time removal from a trusted downgrade and explains how to respond to a faulty release.

## 0.1.0-preview.21 · Private preview

- Waits up to 12 seconds for a distinct connector report when a card-free request follows Available and Preparing with the same timestamp. The bridge sends no automatic Start.
- Keeps the same Home outlet across pre-control identity corrections. Only the corrected serial can identify the charger. Existing profiles keep their outlet identity.
- Clarifies the optional waiting control, withdrawal of access on profiles with local tags and the limits of the charging tests.

## 0.1.0-preview.20 · Private preview

- Distinguishes the mode before the first guided change from the charger’s earlier settings. Homebridge and the HOOBS simulator show the current reading separately. Use your own record when choosing a rollback target.
- Adds steps for checking child shutdown and the newly loaded plugin version. Explains how to protect changes on other bridges during a rollback.
- Leaves session handling, access rules, network behavior and stored profiles unchanged.

## 0.1.0-preview.19 · Private preview

- Keeps delayed Home requests separate from card-free charging after a bridge restart. Before sending Start, the plugin saves a station-specific hash of the request tag. It retains up to 128 hashes and stores no raw Home tags.
- Refuses a new Start if the record cannot be saved. Recovery of an existing session still requires fresh status and meter evidence. Restore the corresponding storage snapshot if rolling back to an older build.
- Adds a HOOBS lab check for upgrades that report success after an npm error. The setup guide now distinguishes the installed plugin directory from bridge storage.

## 0.1.0-preview.18 · Private preview

- Distinguishes a pending mode change from a confirmed reboot in the HOOBS lab guide. It explains when to keep the test bridge running and when to reconnect within five minutes for a fresh mode reading.
- Documents checks for missing catalog entries or forms in the simulated HOOBS client.

## 0.1.0-preview.17 · Private preview

- Retires the saved demo outlet when the real listener starts. Existing charger accessories retain their own identities.
- Disables every restored Outlet service before activating the selected one. An extra cached outlet can no longer acknowledge a command without acting on it.
- Corrects the Homebridge UI menu names, setup permissions and password confirmation steps. Explains old sessions during upgrades and stale readings in the HOOBS lab after disconnects.

## 0.1.0-preview.16 · Private preview

- Expires queued wallbox mode changes at listener restart. A cancelled request brought back by a backup cannot change the wallbox on the new listener. Review expired requests in Access and cancel them before making a new choice.
- Checks the original request file identity and ignores pilot permit files inherited at startup or dated before this listener. Stop the affected bridge before importing a backup.
- Documents unencrypted archives in the HOOBS lab, permission checks, leftovers after an interrupted import and the separate installer needed for a private restore.

## 0.1.0-preview.15 · Private preview

- Adds Homebridge 1.11.4 compatibility for Node 22 and 24 alongside Homebridge 2. Homebridge 2 remains the recommended host. The stable HOOBS 5.1.8 build is outside the supported range.
- Checks the actual Homebridge and Node versions before testing. Exercises access control and charging confirmations through the host’s HomeKit write handler with simulated sessions.
- Clarifies how to verify a managed plugin upgrade and where to check the host software versions. HOOBS checks remain limited to the lab.

## 0.1.0-preview.14 · Private preview

- Keeps the HOOBS lab guide visible when the host implements Homebridge’s Save button API. The 5.1.17 test build leaves the bridge form enabled and avoids requesting private settings.
- Records the Homebridge version mismatch on both HOOBS builds tested in the lab and adds checks for private permissions and leftover files during rollback.

## 0.1.0-preview.13 · Private preview

- Keeps the setup worker inactive in the HOOBS 5.1.8 lab. The guide opens the bridge fields without requesting private setup data.
- Displays the mode reported by the simulated HOOBS form. The Mac client could save previous values immediately after an edit. Waiting one second and reopening the form helped verify the mode. The host version mismatch remained open.

## 0.1.0-preview.12 · Private preview

- Adds an in-editor save review. The plugin checks for stale settings and missing child metadata immediately before the host save and verifies the saved result. An uncertain save requires reopening the editor. Use only one editor at a time.
- Tests cancellation, renaming, a concurrent child edit, lost responses and reopening the saved settings.

## 0.1.0-preview.11 · Private preview

- Routes the experimental HOOBS 5.1.8 embedded settings page to a read-only demo guide. It requests the bridge form without reading or changing the user’s settings.
- Documents the host version mismatch, simulated restart tests and remaining client checks. Homebridge requirements are unchanged.

## 0.1.0-preview.10 · Private preview

- Shows five read-only offline authorization settings and the age of the connector report. A heartbeat cannot authorize a stale setup change.
- Requires approval and cancellation to match the exact request. Restricts on-disk mode changes to a fresh, idle, unplugged connector.
- Rechecks contradictory meter and connector evidence, handles tied timestamps and guards against reusing a completed authorization or a previous command.
- Adds an isolated host startup and cache test and a separate experimental HOOBS terminal guide. A managed HOOBS installation remains unsupported.
- Keeps signing work inside bridge storage and encrypts the one-use issuer key.
- Credits Elad Hayun (eladhay) and includes the MIT License in the package with the original dependency notices. Publication remains disabled for this private preview.

## 0.1.0-preview.9

- Adds a seven-step Homebridge Plugin Config wizard with a separate virtual car, secure local provisioning, a phone field guide, read-only diagnostics, access choices and Apple Home pairing instructions. Existing pairing identities are preserved.
- Generates a public root and one-time hex password, supports replacement and one-step credential rollback for wizard-created profiles, and rejects stale or conflicting setup requests.
- Brings back Stop after a reconnect or restart only when a fresh matching sample and active connector confirm a locally issued transaction. Keeps the cable guard across restarts and handles same-second Stop and unplug reports.
- Holds early station requests during the initial permission read. Persists unconfirmed changes, requires human confirmation and fresh readback after a required reboot, and supports supervised restoration to mode 0.
- Bundles the Homebridge UI utility. Targets Node 22.12+, 24 or 26 and Homebridge 2. This preview was tested in isolation. The physical pilot used preview.8.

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
