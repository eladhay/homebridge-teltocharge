# Installation and recovery

Version 0.3.5 uses the display name **TeltoCharge – OCPP EV Charger**. Existing EVC121 installations use their saved settings automatically. Keep the same child bridge and storage. For a new station from another vendor, check the [experimental generic profile](GENERIC.md) first. The Teltonika phone, authorization, reporting and registration import instructions apply only to the EVC121.

Use the [illustrated walkthrough](../README.md#connect-a-real-charger) for the normal setup. This guide covers host preparation, existing installations, connection problems and recovery. The current target is one Teltonika EVC121 on Homebridge. Keep the vehicle unplugged until inspection is complete.

**For unattended plug-ins, the TeltoCharge child must be running and connected.** Test a plug-in with the owner present first. The car controls scheduled charging. A scheduled wake has not been tested.

**Use Homebridge only.** HOOBS is unsupported. The [HOOBS lab notes](HOOBS.md) cover simulator experiments. Do not point a second backend at an installed station.

## Install on Homebridge

**Upgrading from 0.2.0 or 0.2.1?** Back up first. Update the existing TeltoCharge child in place. Keep your HomeKit or Matter pairing, certificates, charger settings and reporting preferences. If you use only Matter, leave HAP disabled on that child. Check the original outlet and **Checks** after the restart. [Live monitoring and Matter](MONITORING.md) remain optional.

### Prepare a backup

The wizard checks file ownership and Unix permissions as soon as you open it. Use macOS or Linux with one service account for Homebridge and the UI. That account must own the storage directory. Choose a real directory that other users and groups cannot write to. Native Windows lacks the ownership check used by the wizard. The standalone HTML demo works independently of these requirements.

1. Verify the Homebridge and Node versions, the plugin installation directory and that `openssl version` works on the service account’s PATH. The first test host used Homebridge 2.5.1, Homebridge UI 5.30.2 and LibreSSL 3.3.6. Use Homebridge 2 for new installations, with Node 22.12 or later on the 22 line, Node 24 or Node 26. On an existing Homebridge 1.11.4 host, use Node 22.12+ on the 22 line or Node 24 and review the [host dependency notice](../SECURITY.md#host-versions).
2. Resolve pending commands and cancel unclaimed changes before taking a backup. Save a Homebridge backup using the UI and verify that it is readable and restorable. Keep an independent private copy of the existing plugin version and the whole `teltocharge` directory, if present. Confirm that the backup includes the child bridge settings and pairing data. Never upload a production backup with a bug report.
3. Record the original charger settings on the owner's device. Include the OCPP server, security profile, root certificate, authorization mode, plug-in behavior and existing limits. A station already controlled by another operator needs a plan to restore that service. Do not overwrite it as an experiment.
4. Check local reachability. The charger initiates an encrypted connection to a stable private IPv4 address on the same subnet. Bluetooth is used by the phone app. Avoid interface wildcards, guest isolation, internet exposure and forwarding. Use an authenticated Homebridge UI over HTTPS or locally on the bridge. Do not enter setup secrets over untrusted HTTP.

### Use the plugin manager

1. Sign in to Homebridge UI. Open **Plugins**, search for `homebridge-teltocharge` and confirm the project link points to [eladhay/homebridge-teltocharge](https://github.com/eladhay/homebridge-teltocharge). The UI may show an npm maintainer’s username.
2. Choose **Install**. If the host requests a restart for discovery, choose a suitable time for the interruption. A fresh installation opens no listener until configured. You can [try the demo](../README.md#try-it-without-a-charger) with OCPP disabled.

### Install with npm on a managed Mac

If the UI manages your plugins, skip this section. For a manually managed server, check that `npm root -g` under the service installation points to the directory Homebridge actually searches. Use the account authorized to manage that installation. Install one copy only.

```sh
npm install --global --engine-strict --ignore-scripts homebridge-teltocharge@0.3.5
npm list --global --depth=0 homebridge-teltocharge
```

For a custom plugin directory, use its normal package manager. Continue with Plugin Config in the UI. A standalone terminal process lacks the graphical onboarding wizard.

### Configure the child bridge

1. In **Plugins**, open **Plugin Actions → Plugin Config** on the TeltoCharge card. Select **Start setup**, then follow [Bridge and Security](../README.md#2--choose-the-network-and-station). Save inside the wizard, wait for verification and close it. The wizard never restarts a service.
2. For a new child, open **Plugin Actions → Set Up Child Bridge**. Enable **Use Child Bridge**, keep Apple Home (HAP) enabled and save. The child’s HomeKit port is separate from the OCPP port. Restart the parent once for discovery. This interrupts all bridges briefly.
3. Reopen **Plugin Config → Checks** and confirm the secure listener is running before changing OCPP. After connecting the charger and choosing access, use **Plugin Actions → Child Bridge Config** to see the child’s pairing QR code. Pair the child once.

### Keep the original pairing

**For an existing dedicated child on Homebridge 2.5.1 with UI 5.30.2**

1. Verify a restorable backup and keep the previous installer. Resolve pending commands and confirm the car is idle and unplugged. Check that the plugin has exactly one child and no scheduled restart during maintenance. The plugin menu can act on every child of the same plugin.
2. In **Plugins → TeltoCharge → ⋯**, choose **Stop Child Bridge**. Confirm the old child process has exited and its OCPP listener has closed. A button response or a Down indicator can arrive first. A parent restart can bring the child back. Pause if you cannot confirm the correct child remains stopped.
3. Install the update in the same place. Choose **Start Child Bridge** if it is still stopped. Look for a new process ID and a fresh child startup log with the expected plugin version. Confirm the child is online and paired, then check the original outlet, secure connection and other bridges. If installation requires a parent restart, plan that interruption separately.
4. If you need to [restore a trusted version](#restore-a-trusted-version), keep other bridges running. Compare the TeltoCharge configuration and pairing with your backup first. If either changed, investigate before proceeding. Replacing the entire host configuration, pairing store or accessory cache can erase newer changes on other bridges.

**Existing charger profile.** Upgrade only when idle and unplugged with a verified backup. Keep the platform, serial and child bridge identity unchanged. Restart the child when the new version is installed. Existing profiles use their current key, certificate and password hash. The editor opens Checks and never silently reissues credentials. If you have an external issuer or use a DNS name, retain the original trusted URL and root. Automatic replacement is limited to wizard-created profiles.

**Sessions from an older build.** Early builds such as 0.1.0-preview.8 did not save a transaction record. After an upgrade, a fresh Charging report can turn the tile On while Stop is unavailable. The plugin refuses to guess the transaction ID. Check power in the car and use the vehicle controls to stop if necessary.

## Add monitoring or Matter to an existing outlet

Keep the same child, HAP setting and wallbox credentials. After the upgrade, verify the original outlet and check the connection before changing anything. The [monitoring guide](MONITORING.md) covers both optional features. They work independently. Save another private backup after changing the station's reporting settings so you have its original values for restoration.

## How saving works

| Action | Effect |
| --- | --- |
| Enable live monitoring | Requests a change to two persistent reporting settings on the verified wallbox. The plugin records their prior values before any write. |
| Restore original reporting | Reverses those reporting changes after checking the stored values against the charger. |
| Review Matter setting | Stages the plugin option. Save it, then check the child bridge's separate Matter setting and pairing. Preserve HAP. |
| Try the demo | Uses sample states in the editor. Staging the optional demo outlet requires a separate save. |
| Create credentials | Writes the local inspection profile immediately. Store the one-time password before saving, closing the editor or hiding it permanently. It clears after five minutes. Confirm that you saved it when prompted on the review screen. |
| Stage settings | Opens a local review. **Back** discards that review. Use **Save to Homebridge** in the review to submit the platform settings. The outer Save button stays disabled. |
| Apply and stage settings | Applies the private access policy immediately, then stages matching Homebridge settings. A mismatched revision prevents the old listener from approving new starts. Restart the child after saving, even if the visible mode is unchanged. |
| Set a wallbox mode | Queues one owner-approved request on the current listener for up to five minutes. Restarting the bridge expires it. Closing or cancelling the modal does not cancel it. Use Cancel queued request while it is still unclaimed. |
| Stage Off | Save and restart the child to close the listener. This does not stop a car, restore device settings or delete credentials. |

Use one editor at a time. Homebridge replaces the entire platform block, including child metadata. The wizard checks for changes before saving and checks the saved result. Homebridge cannot lock out other editors between these operations. Wait for **Homebridge settings verified**, then close the editor and follow the restart instructions. A save never issues a restart on its own.

If a tab goes stale or a save cannot be confirmed, close it and reopen Plugin Config. Inspect the child settings before retrying. When a private change succeeded but the platform save was cancelled, the profile remains on disk. Review **Checks**, stage the matching settings again and save. Reactivating a manual profile requires reviewing the existing access. To return to inspection, review any persistent device changes and withdraw manual permissions in **Access**. If the profile has local tags, ask the administrator to use the original tag-management method first. The wizard cannot remove those tags or switch that profile to inspection. Leave an existing paired child in place.

## Diagnose a connection

Open **Checks → Connection history** for a read-only view of connection attempts since this listener started. The eight latest events show local times. TCP and TLS counts can include other clients. An authenticated connection shows a successful OCPP login. A charging authorization is a separate decision. A Boot message may be absent when an enrolled wallbox reconnects. Check the connector, session and meter separately. Message counts include repeats. A new listener clears the counters.

**Checks** polls a sanitized local report every five seconds. A report older than 15 seconds is discarded. The charger must also provide fresh connector information. A WebSocket ping, accepted command or heartbeat cannot refresh an old connector reading.

| Observation | What to check |
| --- | --- |
| Plugin Config is missing or blank | Check the installed plugin version, Homebridge UI support, authentication and whether the package includes the custom UI files. Homebridge UI 5.30.2 supplies the runtime markers and save functions tested with this wizard. Do not set markers manually. The fallback schema exposes only four settings and cannot issue credentials. |
| No private IPv4 address | Verify the physical connection on the server. Choose a stable LAN address on the charger subnet. A loopback address works only for tests. |
| No recent report | Compare child mode, address and port against the private profile. Save and start the child. Check permissions, certificate dates, OpenSSL availability and the child log. |
| Listener unavailable | Check whether the selected address still belongs to the server or another service is using the port. Restore the original address when possible. Do not bypass certificate checks. |
| URL invalid or disconnected | Check the base URL, final slash, explicit port and separate case-sensitive charger identity. Allow the app to refresh before retrying. Ensure the charger can reach the selected IP. |
| TLS failure | Check Level 2, the selected public root, server IP covered by the certificate, expiry and device time. The public root belongs in Teltonika’s certificate list. The wizard never asks you to trust it system-wide on the phone. |
| Password too short or sign-in failed | Enter all 40 hex characters without spaces. This is the OCPP password, separate from your Wi-Fi login. Replace credentials if lost. |
| Identity rejected | Check Device Info for the model and serial. A new wizard profile in inspection can use **Bridge → Correct identity or serial number** before control has been enabled. Restart the child and recheck the original outlet. The bridge requires the corrected serial. Avoid resetting the Home pairing. |
| Requires authorisation or NFC prompt | Inspection denies authorization. Even with Default ID, check that the child is online and verify permissions and wallbox mode in Access. Early authorization needs a recent mode check and a timestamped idle reading no more than 15 seconds old. Keep the original authorization method available. |
| Charging after reconnection but Stop unavailable | Check power in the car and use the vehicle controls. A station can begin charging before the bridge can match a session. Do not send another Start. |
| Home shows No Response | Check the vehicle before tapping again. **Checks** shows connection and session status. A station can refuse a command while connected. Look in the Homebridge child log for a declined or unsupported request. A tap with the connector Available sends no Start. After a reconnect, wait for verified identity, a fresh connector report and the relevant control in Checks. A failed tap may still take effect. |
| Checks cannot match a meter report to a session | Check the car for power and use its controls to stop if needed. Leave the bridge paired. With the car stopped, an ordinary unplug can let the wallbox report **Available** again. Reconnect only when ready for possible immediate charging. See [When the session is unclear](MONITORING.md#when-the-session-is-unclear). |
| The car is full but Home still shows On | The session can remain open at the charge limit. Check the car’s power reading. Tap Off once only if you want to end that session. |
| Waiting at zero power | Check the car’s timer, battery target and charger status. A suspended session can remain On. The plugin cannot compel a car to draw power. |
| Setup is busy | Close other editors and wait. If interrupted mid-operation, preserve the existing files and have the host administrator inspect the setup lock and backup before continuing. |

## Check charging without the bridge

**Keep the bridge online for normal use.** On preview.25, an existing session recovered after a short child restart and a deliberate Home Stop worked. Continuous power during the restart was unverified. A new plug-in while offline prompted for authorization. The driver saw charging after the bridge returned, with no confirmed Home session to stop.

While the bridge is online, open **Checks → Offline authorization settings**. The plugin asks for the five keys below once per identified connection. This read is separate from the check for `PlugAndChargeNoAuth`. The [Teltonika OCPP guide](https://wiki.teltonika-energy.com/view/OCPP_1.6_JSON_guide) lists the keys. Factory defaults may differ from your station.

| Setting | Question it helps answer |
| --- | --- |
| `LocalAuthorizeOffline` | Can the station use local authorization while offline? |
| `AllowOfflineTxForUnknownId` | Can an unrecognized identifier be accepted offline? |
| `AuthorizationCacheEnabled` | Can the station cache authorization results? |
| `LocalAuthListEnabled` | Is the station’s local authorization list enabled? |
| `LocalPreAuthorize` | Can local authorization precede an online response? |

Missing, duplicate, timed-out or unsupported results are **Unknown**. The plugin leaves these options unchanged. Enabling access for unknown IDs can let anyone at the cable charge. No single value guarantees a successful connection or an offline start.

Plan an attended test with enough battery headroom, a verified backup, normal electrical limits and vehicle controls available. Use the dedicated child bridge. Do not remove wallbox power or the Home pairing for this test.

1. With the backend online, plug in without tapping Home or using a card. Check actual charging power in the car. Record whether it starts, waits or asks for authorization.
2. During a confirmed session, take only the child offline briefly. Observe power in the car. Restore the child and check **Checks**. Verify that Stop is available for the same session before trying it once. Use the vehicle to stop if necessary.
3. From idle with the car unplugged, take the child offline again. Plug in and record any authorization prompt, delay and power. Expect that charging may begin when you restore the child. Use the car to stop if Home cannot.
4. Test a scheduled wake separately with the bridge online. A waiting session with no power cannot prove that the car will start later. Verify the intended schedule and normal availability after testing.

If a test fails, return to the previously working setup before depending on overnight charging. Restore the original authorization method and OCPP settings using [the rollback steps](#roll-back-or-remove).

## Read the child log

Start with **Plugin Config → Checks** for the current connection and session. In Homebridge, filter the log to the TeltoCharge child. Normal operation can be silent for hours. Meter samples, successful polls and individual connector reports do not produce routine messages in the normal log.

- **Session start confirmed** and **Session stop confirmed** mark transaction events. Check actual power in the car or live monitor. If a command is unconfirmed, check the vehicle before another tap.
- A repeated refusal or connection warning appears on the first occurrence. Further occurrences of the same kind within five minutes are counted. If the condition occurs again after that window, the next message includes the suppressed count. There is no periodic summary. Certificate reminders, command failures and confirmed session changes keep their own messages.
- The local status file keeps up to eight recent decision changes under `link.decisions` in `teltocharge/live.json`. These entries contain a time, an action and a reason. Identical consecutive decisions are grouped. Check them locally if the station reports a session that Home cannot control. Keep the full file private.
- A `storage` decision can indicate a damaged record or a refusal saved under different connection settings. A settings rewrite or certificate change can invalidate that evidence. The bridge will withhold a Stop based on an inferred ID in this case. Keep the private records intact and check the car directly. An ordinary plugin upgrade does not rewrite the connection settings.
- A sustained Matter publication failure produces a warning. If the host also rejects clearing old readings, a separate warning covers all affected fields. **Matter state updates resumed** means the bridge verified a subsequent update. Check the display on your controller separately.
- For a specific issue, enable Homebridge debug logging temporarily and reproduce it once if safe. Debug adds probe replies, status transitions, mode checks and heartbeat timing. Turn debug off afterwards. Share only the relevant lines after removing identifiers, addresses, codes and credentials. Logs can include other accessories.

## Recover a session

A station can authenticate before the bridge knows its model and serial. Check **Charger identity** and **Connector 1** separately. **Verified** means a matching charger startup was received on this connection. **Recognized** means the same registered station returned with matching credentials. Both need fresh status and applicable access checks before control. A missing reading can leave Home showing an old value. Use the vehicle for actual power and Stop.

**Registration on reconnect.** A charger that stayed powered may reconnect without sending another `BootNotification`. The plugin waits for a first registration and never prompts for a repeat. A station with no usable registration stays connected while it answers WebSocket pings. The bridge refuses unregistered charging requests, including `Authorize`, and never replays them. The debug log counts early calls without recording credentials.

The private registration survives child restarts and an approved move from inspection to manual control. New credentials, a different station or endpoint, a rejected identity or an unreadable record require a fresh check. Registration has no 48-hour timeout. The age limit on session recovery still applies. Keep the existing pairing.

### Upgrade a previously registered charger

If **Charger identity** is waiting after upgrading from an older build, the station may already consider itself registered. Check the child log before changing settings. A regular startup from the charger can establish registration. Repeated child restarts cannot request one. Follow the manufacturer’s startup instructions only when safe and idle.

An administrator can also migrate a trusted earlier verification once. This optional local procedure is for an existing manual installation missing `station.json`. It requires a separate private backup taken less than 48 hours ago with a verified, authenticated and idle **Available** reading. Confirm that the old plugin verified the model and serial on an accepted startup before setting identified. Verify backup integrity and confirm there has been no later identity mismatch. If any of those facts is unknown, skip migration.

1. Make a fresh rollback backup. Use the Homebridge service account. The two arguments below are absolute paths to the current storage directory and the protected backup directory that each contain a `teltocharge` subdirectory. Keep the backup private and use the actual plugin installation directory.
2. Run the first command for a read-only comparison. The saved connection file and active credentials must match exactly. The utility refuses missing evidence, a current revocation or an existing registration.
3. Only after a successful check, stop just this child and verify it has stopped. If you choose to migrate, run the second command once. Restart the same child and check **Recognized**, fresh connector status and authorization mode. Charging can resume when the child comes online.

```sh
node lib/import-registration.js --check /path/to/current-storage /path/to/private-backup
node lib/import-registration.js --import /path/to/current-storage /path/to/private-backup
```

The import stores the earlier observation time and its origin. It never copies old connector state, transactions, readings, permissions or pairing material. If the comparison fails, leave the records intact. Do not create a registration by hand.

**One cable, one session.** The station reports the start. Homebridge assigns an OCPP transaction ID in its reply. A pause, a meter reading or a network reconnect does not create a new ID. Stopping and starting again on the same cable normally does. The car can be full at 0 W with the transaction still open.

**Stop before identification.** The connection can already be authenticated while the plugin is waiting for the charger model and serial. The warning reports whether the incoming reference matches a saved ID, without printing either ID. A match at this stage is diagnostic only. If the station retries the end after identification, the bridge can use that event to close the matching record. A fresh Preparing or Finishing report can arrive ahead of it. The plugin retains the old ID for matching an end for up to two minutes. A second authenticated reconnect can continue the same window. The old reading never grants control. It cannot send Stop using that record. It waits for another dated status before allowing control.

**When the end does not return.** With an intact, recent saved session, the plugin can retire its stale record after two independent, dated **Preparing** reports or two **Finishing** reports. They must be at least 15 seconds apart on the same verified connection, within the original two-minute window. Another newer status must arrive before Home can issue a separate Start. A conflicting transaction, fault or storage change blocks this path. Zero power, a heartbeat or a timer alone can never retire the session. No charging command is sent during these checks.

### Connected without a connector report

If **Checks** shows **Connected**, **Recognized** and **Unknown** together, the network connection and charger identity are established. The connector has no current status. Apple Home may show **No Response** or keep showing **On** while the bridge verifies a session. If **Checks** says [**Session confirmed by meter reports**](MONITORING.md#when-the-wallbox-resumes-a-session), the bridge has recovered the session even though the connector status is still unknown. Look for **Stop available** before relying on Home to end the session. Check the vehicle for power and use its controls to stop if necessary. Keep the existing pairing and connection settings.

<img src="images/setup-reconnect.png" width="360" alt="Plugin Config shows a recognized charger, missing connector status and unavailable Home controls">

*Plugin Config with sample data after a reconnect.*

**Recognized with no current connector status.** The bridge first requests connector 1. If no usable report arrives within 12 seconds, a quiet connection can get one follow-up request for the station and all connectors. This is the standard [OCPP 1.6 edition 2, Trigger Message, section 5.17](https://openchargealliance.org/my-oca/ocpp/). A report for the station alone cannot operate the outlet. The plugin normally returns to its regular refresh interval. The exception is described under **Three status refusals**. If a dated report precedes the connection or is ahead of the bridge, the bridge can request one OCPP heartbeat to offer the current time. It still needs a fresh status.

**Both status requests rejected.** If the wallbox explicitly rejects both requests and has sent no status since reconnecting, the bridge can try one more read. At least 12 seconds after sending the second request, it asks for connector 1 on a quiet connection using `ExtendedTriggerMessage`. [Teltonika lists the extension](https://wiki.teltonika-energy.com/view/OCPP_1.6_JSON_guide#OCPP_IMPLEMENTATION). The [OCPP 1.6 Security Whitepaper, edition 4](https://openchargealliance.org/ocpp-info-whitepapers/ocpp-1-6-security-whitepaper-4th-edition/) describes the request in sections 5.5 and 5.6. Support can vary by firmware.

This read never starts or stops charging. The bridge uses the extension for subsequent status checks on that connection only after acceptance and a fresh connector 1 report. A new connection always starts with the regular request. If the wallbox declines all three, Home can remain unavailable until a genuine report arrives. Check charging in the vehicle app and use it to stop if needed. Keep the existing pairing.

If the first message on a recognized reconnect is a queued end matching a saved session, the bridge can still run the alternate status checks while waiting for a fresh connector report.

**Three status refusals.** If the bridge still has a session to verify and the charger has sent no status or current transaction reference, it can ask once for connector 1 meter data. This is a read and leaves the sampling settings unchanged. The log distinguishes the reply from the first connector 1 meter report seen in the next 12 seconds. A matching reference alone cannot authorize Stop. A missing reference, zero watts or an unanswered request cannot prove the session ended. A fresh report and the usual session checks still apply. If a valid matching sample precedes the first dated Preparing or Finishing report on a recognized reconnect, it sets the earliest time for a delayed end. The bridge still requires the matching end or the independent idle checks described above, then a newer status before a separate Start.

After three refusals with no connector status, the bridge normally pauses routine status requests for 90 seconds. The wait starts with the meter request if one is needed. The bridge still answers incoming messages and can check a pending Stop sooner. If regular meter reports confirm an open session first, the bridge can defer the status check for as long as that evidence remains valid. Otherwise, it can request status once the connection is ready. If that report is still missing, the bridge can read the saved reporting settings once for comparison. It never changes settings during this check. Neither a heartbeat nor a settings match can establish whether a car is connected or drawing power.

A TeltoCharge reconnecting within a minute of an interrupted fragmented message can get one extra status check. The bridge requires the original saved session, verified Default ID mode, all three status refusals and a refused meter request. A new OCPP heartbeat then gives the bridge a chance to ask for status after a short delay.

A different case applies if the previous connection ended without delivering any OCPP messages. On the next authenticated TeltoCharge connection within a minute, the same saved session and verified Default ID mode can qualify for one extra status check. The charger must refuse all three status requests. The meter request must be refused or expire without a reply or report. A heartbeat near the end of that wait or afterward can prompt a read when the connection is responsive. A missing reply does not count as a refusal. The ordinary check remains scheduled if the connector is still unknown. A new charge command is never part of this sequence.

In either case, a fresh periodic reading for the same transaction can arrive just before or after the heartbeat following a refused meter request. The bridge can still ask for status early if at least 15 seconds remain before the ordinary check. If the charger acknowledges the request but sends no status, the ordinary check stays scheduled while the session remains unresolved. This never advances the settings check, authorizes a command or repeats a Home tap.

The TLS handshake budget is 12 seconds for TeltoCharge and 8 seconds for the generic profile. A timeout before authentication supplies no charger identity. A connection that opens and then sends no useful traffic is a separate issue. Check the connection history for replacements, timeouts and fresh reports.

Check the child log for the request outcome and the report reason. An accepted request means the wallbox agreed to send a report. It does not establish a session. A missing, undated, duplicate, old or future report may leave the tile unavailable. Check the host and charger clocks and the vehicle itself. Never repeat a toggle just because Home hasn't updated. The bridge logs only fixed categories and limits repeated messages.

**Storage failure during revocation.** If the log warns that an old registration may survive restart, check and repair private storage and verify the registration with the administrator before restarting. Do not import past registration evidence after an identity mismatch.

**Recovery limits.** The station may never send the identity or retry the end. The outlet can stay unavailable in that case. A contradictory message, failed storage check, changed binding or expired deadline can also prevent recovery. Check the vehicle directly before further requests. Avoid repeating a command while its result is uncertain.

The bridge never retries a charging command automatically. If power starts unexpectedly or Home cannot stop it, use the vehicle controls.

For a later disconnect, look for **OCPP connection closed** in the child log. **Transport closed** means the connection ended without a normal close frame. **Heartbeat timeout** means the bridge did not receive a timely WebSocket pong. Neither message identifies the cause of the interruption.

**Socket error** may include a short category such as **payload length**. For a frame type error, **Connection history** distinguishes an unexpected continuation, an interrupted fragmented message and a reserved opcode. If the receiver cannot distinguish the type, the counter shows **Other**. One invalid frame closes the connection. A new authenticated connection can recover the session from current evidence. Neither the error nor its timing can diagnose Wi-Fi quality. The warning omits the raw error and message content.

After 15 seconds without a pong the bridge closes an unidentified connection. For an identified charger it pauses new authorizations, Home commands, settings changes and routine polls. The normal log reports a delayed heartbeat. An existing Home reading can remain visible until its original deadline. During a delay, check power in the car and use its controls if you need to stop.

The timeout runs from the first unanswered WebSocket ping. Optional retries never reset that clock. A new authenticated TeltoCharge connection can normally take over after 30 seconds. It can take over as early as 15 seconds if the previous connection has paused commands, received no further data and already confirmed the original saved Default ID session. This earlier handover requires the same address, valid credentials and a completed WebSocket handshake. The new connection must independently confirm the session before Home can stop it.

| Maximum wait | Which connections qualify |
| --- | --- |
| 30 seconds | An identified charger under normal conditions, including the generic OCPP profile |
| 45 seconds | A registered TeltoCharge with a confirmed or recoverable session, no OCPP messages during the initial wait and either verified Default ID mode or a prior successful pong on that connection |
| 60 seconds | A returning TeltoCharge configured for Default ID with a matching saved Start receipt. Once the bridge recovers that original session, a heartbeat, meter reading or status report can arrive on either side of the 30-second mark. While recovery is pending the initial wait allows silence or one reply before the 15-second pause to a matching read less than 12 seconds old. |

During the extended wait commands stay paused and the bridge sends no more pings. An OCPP Heartbeat, an answer to a read request or incoming bytes alone cannot resume control. The bridge can defer a new ping by one second to let a partial message finish or a startup retry go first. On an eligible returning session, routine polls and the later status retry wait for the pong. Initial connector checks and time-sensitive cable and Stop confirmations keep their existing deadlines. These timing changes never extend the lifetime of a power reading.

On a recovered Default ID session, a pending pong can prevent the last connector check before the two-minute status limit. If that happens and the regular poll does not restore status, the bridge can ask once more after the connection responds. A new connector report cancels the retry. The request cannot start or stop charging.

When a control frame arrives between message fragments, the bridge still treats that message as incomplete. It can defer optional polling for up to two seconds. It still closes a connection with invalid framing.

Plugin Config lists **Extra waits** and **Late recoveries** in connection history. A late recovery means a qualifying pong arrived during the extra wait. The bridge checks the session again before allowing control. A pong cannot renew the displayed power, prove charging or confirm a command. The bridge never retries a charging command after a heartbeat delay.

If the initial Default ID check times out on a returning TeltoCharge, the bridge can request the setting once more on that connection. It waits for healthy communication and a fresh periodic meter report matching the original saved session. A late reply to the first request cannot verify the mode. This check never changes settings or repeats a Start or Stop. Meter readings and session control still need their own evidence.

**Connection history** counts WebSocket timeouts since the listener started. **Authenticated replacements** counts fresh charger connections that took over a delayed link before the bridge closed it. The bridge records each takeover separately so it counts only once. **With data** means the plugin parsed a message after the first unanswered ping and before the deadline. **Without data** means it parsed none in that window. **Timer lag** means elapsed time exceeded the one-second timer count by at least five seconds. **Late pong** means the plugin processed a pong at or after the deadline. These last two counts can overlap and cannot identify where a delay occurred.

The plugin remembers up to 128 refused start samples in memory on the current listener, using connector, timestamp and initial meter reading. This helps it distinguish retries across socket reconnects. Restarting the child clears that temporary history. An exact match to a previously issued, validated receipt can recover the original transaction number. The number alone never enables Stop.

If Home reports an unsuccessful Start, check the car before tapping again. The bridge remembers the last 128 Home request tags as station-specific hashes in `session.json`. It uses them only to reject delayed requests that might otherwise look like a new card-free session after restart. The bridge refuses a new Home Start if it cannot save the record. Check storage ownership and available space. Keep the record intact.

Older builds lack this history. Before changing versions, resolve pending Home commands, end any session and unplug the car. A newer session record can prevent an older build from starting. [Restoring an older snapshot](#restore-a-trusted-version) loses any newer request history.

After a disconnect, the plugin checks the returning station and its live reports. A saved transaction less than 48 hours old is a candidate. A current, dated active connector report and a matching meter sample on this connection can establish that it is still open. A stored ID or heartbeat alone cannot enable Stop. In Default ID mode, the bridge can also verify the wallbox’s [recurring transaction reports](MONITORING.md#when-the-wallbox-resumes-a-session), even when the station skips startup messages. It preserves the earliest verified evidence separately from an actual Start receipt. Inconsistent references and previously ended transactions cannot become new Stop targets.

After a paired Stop, **Home Stop confirmed** can appear before the next usable connector report. The previous measurements clear. Check **Start available** separately before requesting [a fresh session on the same cable](MONITORING.md#starting-again-without-unplugging).

In **Checks**, **Session recovered** means the bridge matched the transaction. You can still see **Stop unavailable** if the station previously reported Stop as unsupported for that session. Use the car's controls if Stop is unavailable or the session is uncertain. Even when **Stop available** appears, a new request from a paired HomeKit or Matter controller is required to send Stop. Confirm the result in the car.

Home may retain a stale tile. A Home write waits up to 6.5 seconds. A normal accepted Start may still produce a matching transaction within 30 seconds on that connection. Recovery on a paused cable shares the same 6.5 seconds, including any close and Start. In one Preparing case, an already accepted and authorized transaction can still be recorded within 10 seconds of the original request. Home may already have shown a timeout. Check the vehicle before acting. No automatic command retry is issued.

The bridge may repeat its read-only status and meter queries twice within the recovery window. A matching transaction retry can receive the original reply after a lost response. Repeating a reply cannot establish authority to stop the session. Conflicting status, including a late Finishing report, requires new evidence.

With card-free access already enabled and Default ID verified, the bridge checks the mode in the background while the connector reports **Available**. It starts checking after 18 seconds to leave time for a reply before the previous 30-second check expires. This is a read-only request. If a wallbox asks for authorization before **Preparing**, the bridge still requires a matching identity, permission and a dated idle report no more than 15 seconds old. A late check cannot extend that deadline. Authorization alone never opens a session.

**Home Off ends only the current session.** After a confirmed Stop, a verified Default ID wallbox can ask for authorization again on the same cable and may resume charging immediately. The bridge never sends a Start on its own. A fresh authorization and matching Start on this connection require verified mode 2 with manual and card-free permissions. Authorization can arrive before the connector report. A previously recognized station can send a matching Start within 30 seconds of authorization, even before its first connector status. The bridge saves the new session before replying. Home control waits for current connector evidence. If status is missing, the bridge can recover the single enrolled wallbox’s open session from four advancing periodic meter readings over at least 30 seconds. In that case the editor still reports the missing connector status and the evidence expires after 45 seconds. An old session ID cannot stop the new session. A matching duplicate or delayed reading can leave an already confirmed session available until its original deadline. It cannot confirm a session, refresh watts or extend that deadline. A conflict, dropped connection or expired evidence can still interrupt control. The bridge cannot read or change a timer in the vehicle.

A physical insertion is a separate path. A fresh **Available** followed by a later **Preparing** can establish a new plug-in. When their timestamps match, the bridge can hold the request for up to 12 seconds while it asks for a newer Preparing report. An identical timestamp or an acknowledgement alone cannot release that request.

On preview.25, an online plug-in after Stop went from **Available** to **SuspendedEV** without **Preparing** and was declined. The next plug-in reported Preparing and succeeded.

**Tested with a simulated station only.** With card-free permission and verified Default ID, a new transaction request can qualify after consecutive Available and SuspendedEV reports on the same connection. The reports must be in time order and no more than 15 seconds old. The reports alone cannot start a session. If a session is missing, check the vehicle and connector before taking further action.

## Recover a mode change

A queued change belongs to one running bridge. If you restart, upgrade or restore a backup, open **Checks → Access**. Cancel any expired request and check the actual mode before deciding whether to request a new change. An older pilot permission file found at startup cannot authorize a change. Review unexpected leftover files with the administrator before proceeding.

A wallbox may already have applied a change. Cancelling a queued request does not reverse it. A pending reboot check survives restart so you can verify an uncertain result.

**Which mode should I restore?** Use your own record of the working setup you want to recover. The guide records the mode it read just before the first change it attempted with this profile. If a previous installation already selected mode 2, the guide may show 2 even when the charger originally used 0. This history cannot tell you which setting preceded an older installation or whether a requested change succeeded. Verify the current mode on the charger before making another change.

The firmware key is `PlugAndChargeNoAuth`. Mode 0 uses authorization. Mode 1 allows charging without authorization. Mode 2 uses [Teltonika's Default ID](https://wiki.teltonika-energy.com/view/Release_note_v1.10.7). The device setting can persist and [can affect charging after a power failure](https://wiki.teltonika-energy.com/images/1/13/Release_note_FW_1.11.6.pdf#page=4). This differs from Level 2 network security.

- Keep the vehicle unplugged. A persistent write requires current manual permission, card-free opt-in, a verified writable key, fresh Available, no session, an explicit adjacent transition and a one-use request. A transition from 0 to 2 needs two separate approvals and a fresh connection between changes. A disconnected, pending or uncertain charger is unsuitable.
- After a change, open **Checks → Access**. Verify the returned mode. If a request expired or remained pending, cancel only the unconsumed request. Reopen the editor if another tab changed that request. Each confirmation or cancellation applies only to the displayed attempt. Do not delete private guard files or force a repeat by restarting.
- A `RebootRequired` or ambiguous write remains blocked even if the stored value already looks correct. Verify the result using the manufacturer’s procedure. If a physical reboot is required, follow the manufacturer's instructions while unplugged. The wizard sends no reset. Once you can confirm the actual charger reboot and observed mode, return to Access and select **Confirm reboot and mode**. Reconnect the child within five minutes for a fresh matching read. The bridge cannot independently prove the physical reboot.
- Use the reverse path to restore the previously recorded value. From 2 return to 1, verify, reconnect and return to 0 if that was the original setting. Stop at the original value. If a read fails, the key is read-only or the observed state differs, use the authorized vendor management method. Do not assume that disabling OCPP restores the prior setting.

The wizard never opens the cable to all users by default. Outside of card-free mode, an empty local tag list requires a matching explicit paired Start. An approved tag can also authorize a local session. Native card-free operation requires an empty local list and may accept a station-originated session without a Home tap or tag match. Anyone reaching the cable may charge. With the optional waiting control enabled, a fresh SuspendedEVSE report can permit one explicit Start once 12 seconds have elapsed since the verified OCPP boot, provided there is no contrary session evidence. Neither option schedules a Start.

## Credentials and private storage

The wizard creates a dedicated public root and a 365-day server certificate with the chosen IP in its subject alternative name. It generates a 20-byte random password. The station receives its 40-character hex representation. The bridge compares the SHA-256 digest of the **decoded bytes**. Never store the original password in ordinary plugin settings.

- The Homebridge account owns the storage root. It must not be writable by group or other users. Its `teltocharge` directory uses `0700` and regular private files use `0600`. Avoid symlinks and shared files.
- `meter-time.json` stores one timestamp and a digest tied to the issued transaction. It only rules out an older end, including after a restart. It cannot establish a session or authorize a request.
- `station.json` stores the accepted registration or a revocation, bound to the endpoint and credentials. A backup must stay private.
- `connection.json` binds the station, digest, network, mode and permissions. New profiles also contain a random private outlet identifier. Older wizard profiles use their first serial for the outlet, so a typo correction may retain that earlier value privately as the outlet identifier. Station checks always use the current serial. Certificate sets use `key.pem`, `cert.pem`, `root.pem` or numbered variants after replacement. Session state, diagnostics and one-use consent records live in the same private directory.
- If the network address must change permanently, plan a new certificate and matching profile with the host administrator. Changing the address in ordinary Homebridge settings alone will not move the listener. Preserve the old private directory and original settings until the replacement works.

### Renew the server certificate

Open **Plugin Config → Security** and look for **Server certificate expires**. Plan to renew before that UTC date, 365 days after the wizard issued the server certificate. The public root has a longer lifetime. A plugin update does not extend either certificate. Homebridge logs the expiry time in UTC starting four weeks in advance, even if the charger is disconnected. Check the date yourself if the child bridge has been offline.

If the original installation used an external certificate, follow the issuer’s renewal procedure with the host administrator. The steps below apply to profiles created in the wizard.

1. End any session, confirm zero power and unplug. Pause Home automations for the outlet. Resolve pending charger changes in **Checks** or **Access** before renewing. [Back up Homebridge and the private storage](#prepare-a-backup). Keep the existing password and public root available for rollback.
2. Open **Plugin Config → Security → Replace or renew credentials**. Read and tick both confirmations, then choose **Replace credentials** once. This **immediately** replaces the server certificate, public root and password on disk. Only the previous set is kept.
3. Save the new **40-character hex password** in your password manager before leaving the screen. It clears after five minutes and cannot be shown again. Choose **Download PEM** and transfer the new public root to Files on your phone. Keep the private key on the bridge.
4. Choose **Restart Child Bridge** for TeltoCharge. Keep the existing pairing, address, identity and access settings.
5. In the Teltonika app, open **Settings → Connectivity → OCPP**. Keep **Level 2**. Use **Certificate Management → +** to import the new PEM and select it under **Root certificate**. Paste the new hex password and tap **Save & Connect** once.
6. Reopen **Plugin Config**. Confirm the new expiry in **Security**. In **Checks**, verify the station identity and a fresh **Available** report with the cable out. Resume your automations after checking the connection.

If the new set fails, [check the connection](#diagnose-a-connection) before replacing anything again. If the previous certificate is still valid and you have its password and public root, open **Security → Replace or renew credentials → Restore previous set** with the vehicle unplugged. Restart the child and select the previous root and password in Teltonika. Repeat the connection checks. Replacing credentials a second time discards the older rollback set.

## Roll back or remove

**Check the vehicle first.** Stop any session with the vehicle controls, confirm zero power and unplug when safe. Pause any Home automations for this outlet. Stopping the bridge neither guarantees that charging stops nor reverses a persistent wallbox setting.

**Unexpected Start, failed Stop or suspected unauthorized access.** Avoid further Home commands. [Stop the affected child](#keep-the-original-pairing) and keep it stopped. If the plugin is suspect or unavailable, use the manufacturer's controls or authorized support to check and restore the station's recorded settings. Keep the car unplugged until the result is clear. [Report security concerns privately](../SECURITY.md#reporting-an-issue).

**Planned rollback or removal with a trusted, connected plugin.** If you enabled monitoring, open **Checks → Live monitoring → Reporting settings**. Select **Restore original reporting** and confirm restoration before withdrawing Home control. A plugin downgrade or backup restore cannot undo changes on the physical charger. If your target version lacks Matter support, review linked automations and make sure you have a working HomeKit pairing before removing the Matter connection.

### Return to charging without the plugin

If you have no trusted earlier installation, return to your previous charging setup. Avoid downgrading to an unpublished test build.

1. If the plugin is trusted and connected, cancel unclaimed changes. If you changed the wallbox mode, [restore and verify the recorded value](#recover-a-mode-change) in Access while OCPP is still connected. Restore the previous OCPP and authorization settings in Teltonika.
2. For a planned pause with a trusted plugin, choose **Recovery guide → Stage Off**, save and restart the dedicated child. Keep its pairing. If the child was isolated because of a suspected fault, leave it stopped.
3. Verify normal charging under supervision before relying on the previous setup or removing a retired plugin through the host's management tool. Uninstall can leave private files behind.

### Restore a trusted version

Use this path only with the exact earlier installer and its verified backup. Leave unchanged wallbox settings alone. If they changed during the upgrade, verify the settings required by the previous installation before reconnecting.

1. Resolve pending commands. [Stop the same child](#keep-the-original-pairing) before importing files. Preserve the newer private state separately. A host restore can overwrite live storage before restarting services. Never start a second bridge with the same identity.
2. Test the restore in an empty private directory with automatic restarts prevented. An overlay can leave newer files behind. Check the complete `teltocharge` directory, credential sets and one-use permissions. Never start an older build with an unreviewed authorization request. A backup may list a version without including its installer.
3. While the child remains stopped, restore the previous package and matching private directory together. Older builds may reject rotated certificate slots or newer recovery records. Check ownership by the service account, directory mode `0700` and file mode `0600` after copying. Review only the affected TeltoCharge settings. Check the UI and bridge ports if using a host restore, which can preserve destination ports and reformat JSON.
4. If the original pairing is missing or data differs unexpectedly, leave the child stopped for review. Never reset or pair a duplicate. Otherwise start that child and verify the loaded version, original paired outlet, secure connection and other bridges. Check charging with the owner present before resuming automations.

Keep backups private. Never post the pairing code, real connection details, native permits, vehicle data, keys or logs publicly.
