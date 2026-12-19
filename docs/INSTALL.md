# Installation and recovery

Use the [illustrated walkthrough](../README.md#connect-a-real-charger) for the normal setup. This guide covers host preparation, existing installations, connection problems and recovery. The current target is one Teltonika EVC121 on Homebridge. Keep the vehicle unplugged until inspection is complete.

For a HOOBS lab, follow the [separate HOOBS steps](HOOBS.md) for the terminal setup tool and client. Do not point a second backend at an installed station.

## Install the private preview

### Prepare a backup

The wizard checks file ownership and Unix permissions as soon as you open it. Use macOS or Linux with one service account for Homebridge and the UI. That account must own the storage directory. Choose a real directory that other users and groups cannot write to. Native Windows lacks the ownership check used by the wizard. The standalone HTML demo works independently of these requirements.

1. Verify the Homebridge and Node versions, the plugin installation directory and that `openssl version` works on the service account’s PATH. The first test host used Homebridge 2.5.1, Homebridge UI 5.30.2 and LibreSSL 3.3.6. Use Homebridge 2 for new installations, with Node 22.12 or later on the 22 line, Node 24 or Node 26. On an existing Homebridge 1.11.4 host, use Node 22.12+ on the 22 line or Node 24 and review the [host dependency notice](../SECURITY.md#host-versions).
2. Save a Homebridge backup using the UI and verify that it is readable and restorable. Keep an independent private copy of the existing plugin version and the whole `teltocharge` directory, if present. Confirm that the backup includes the child bridge settings and pairing data. Never upload a production backup with a bug report.
3. Record the original charger settings on the owner's device. Include the OCPP server, security profile, root certificate, authorization mode, plug-in behavior and existing limits. A station already controlled by another operator needs a plan to restore that service. Do not overwrite it as an experiment.
4. Check local reachability. The charger initiates an encrypted connection to a stable private IPv4 address on the same subnet. Bluetooth is used by the phone app. Avoid interface wildcards, guest isolation, internet exposure and forwarding. Use an authenticated Homebridge UI over HTTPS or locally on the bridge. Do not enter setup secrets over untrusted HTTP.

### Get the package

Use a reviewed private tarball from the project owner. To build it yourself from a private checkout, follow [Development](../DEVELOPMENT.md) to prepare the locked dependencies and Homebridge libraries, then run the following in the repository.

```sh
npm run check
npm pack --offline --ignore-scripts
```

The result is `homebridge-teltocharge-0.1.0-preview.21.tgz`. Keep it private. The two runtime dependencies are bundled. No public npm listing or install hook is needed.

### Check the package on an isolated host

The following creates a disposable plugin directory. Run it on a development host with Homebridge installed.

```sh
lab="$(mktemp -d)"
npm install --prefix "$lab" --offline --ignore-scripts --no-save --no-audit --no-fund ./homebridge-teltocharge-0.1.0-preview.21.tgz
```

To try a virtual accessory, give the lab its own Homebridge storage, unique bridge username, pairing code and free port. Add this **platform entry** to the lab config. Never reuse a real bridge’s identity.

```json
{
  "platform": "TeltoCharge",
  "name": "EV Charger",
  "mode": "demo"
}
```

A CLI lab can start with `homebridge -U "$lab/storage" -P "$lab/node_modules" --strict-plugin-resolution` once that isolated configuration exists. A CLI-only process lacks the graphical setup wizard. Use the offline HTML example if you do not need a Homebridge lab.

### Install on a managed Mac

Only when the desired Homebridge installation discovers plugins under the directory printed by `npm root -g`, use that installation's npm and authorized plugin-management account. From the directory containing the tarball, run the following.

```sh
npm install --global --offline --ignore-scripts --no-audit --no-fund ./homebridge-teltocharge-0.1.0-preview.21.tgz
npm list --global --depth=0 homebridge-teltocharge
```

For a custom plugin path use its supported local package manager and the same tarball. Do not install duplicate copies. If the UI needs a restart for discovery, plan for that interruption. The plugin initially has no listener.

### Configure the child bridge

1. In **Plugins**, open **Plugin Actions → Plugin Config** on the TeltoCharge card. Select **Start setup**, then follow [Bridge and Security](../README.md#2--choose-the-network-and-station). Save inside the wizard, wait for verification and close it. The wizard never restarts a service.
2. For a new child, open **Plugin Actions → Set Up Child Bridge**. Enable **Use Child Bridge**, keep Apple Home (HAP) enabled and save. The child’s HomeKit port is separate from the OCPP port. Restart the parent once for discovery. This interrupts all bridges briefly.
3. Reopen **Plugin Config → Checks** and confirm the secure listener is running before changing OCPP. After connecting the charger and choosing access, use **Plugin Actions → Child Bridge Config** to see the child’s pairing QR code. Pair the child once.

### Keep the original pairing

**For an existing dedicated child on Homebridge 2.5.1 with UI 5.30.2**

1. Verify a restorable backup and keep the previous installer. Resolve pending commands and confirm the car is idle and unplugged. Check that the plugin has exactly one child and no scheduled restart during maintenance. The plugin menu can act on every child of the same plugin.
2. In **Plugins → TeltoCharge → ⋯**, choose **Stop Child Bridge**. Wait for the old child process to exit. A button response or a Down indicator can arrive first. A parent restart can bring the child back. If you cannot confirm which child stopped, pause the upgrade.
3. Install the update in the same place. Choose **Start Child Bridge** if it is still stopped. Look for a new process ID and a fresh child startup log with the expected plugin version. Confirm the child is online and paired, then check the original outlet, secure connection and other bridges. If installation requires a parent restart, plan that interruption separately.
4. If only the plugin and its private state need rolling back, keep other bridges running. Compare the TeltoCharge configuration and pairing with your backup first. If either changed, investigate before proceeding. Restore the previous package and its matching station directory while this child is stopped. Replacing the entire host configuration, pairing store or accessory cache can erase newer changes on other bridges.

**Existing charger profile.** Upgrade only when idle and unplugged with a verified backup. Keep the platform, serial and child bridge identity unchanged. Restart the child when the new version is installed. Existing profiles use their current key, certificate and password hash. The editor opens Checks and never silently reissues credentials. If you have an external issuer or use a DNS name, retain the original trusted URL and root. Automatic replacement is limited to wizard-created profiles.

**Sessions from an older build.** Early builds such as preview.8 did not save a transaction record. After an upgrade, a fresh Charging report can turn the tile On while Stop is unavailable. The plugin refuses to guess the transaction ID. Check power in the car and use the vehicle controls to stop if necessary.

## How saving works

| Action | Effect |
| --- | --- |
| Try the demo | Uses sample states in the editor. Staging the optional demo outlet requires a separate save. |
| Create credentials | Writes the local inspection profile immediately. Store the one-time password before saving, closing the editor or hiding it permanently. It clears after five minutes. Confirm that you saved it when prompted on the review screen. |
| Stage settings | Opens a local review. **Back** discards that review. Use **Save to Homebridge** in the review to submit the platform settings. The outer Save button stays disabled. |
| Apply and stage settings | Applies the private access policy immediately, then stages matching Homebridge settings. A mismatched revision prevents the old listener from approving new starts. Restart the child after saving, even if the visible mode is unchanged. |
| Set a wallbox mode | Queues one owner-approved request on the current listener for up to five minutes. Restarting the bridge expires it. Closing or cancelling the modal does not cancel it. Use Cancel queued request while it is still unclaimed. |
| Stage Off | Save and restart the child to close the listener. This does not stop a car, restore device settings or delete credentials. |

Use one editor at a time. Homebridge replaces the entire platform block, including child metadata. The wizard checks for changes before saving and checks the saved result. Homebridge cannot lock out other editors between these operations. Wait for **Homebridge settings verified**, then close the editor and follow the restart instructions. A save never issues a restart on its own.

If a tab goes stale or a save cannot be confirmed, close it and reopen Plugin Config. Inspect the child settings before retrying. When a private change succeeded but the platform save was cancelled, the profile remains on disk. Review **Checks**, stage the matching settings again and save. Reactivating a manual profile requires reviewing the existing access. To return to inspection, review any persistent device changes and withdraw manual permissions in **Access**. If the profile has local tags, ask the administrator to use the original tag-management method first. The wizard cannot remove those tags or switch that profile to inspection. Leave an existing paired child in place.

## Diagnose a connection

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
| Requires authorisation or NFC prompt | Inspect intentionally denies authorization. Check the private permissions, current device mode and the readback in Access. Keep the original method available until card-free operation has been tested. |
| Home shows No Response | Check the vehicle before tapping again. The plugin refuses ambiguous commands. Unsupported Start can briefly show an error while readings remain fresh. Use Checks to distinguish rejection from disconnection. |
| On but no power | Check the car's timer, battery target and charger status. A suspended session can remain On. The plugin cannot compel a car to draw power. |
| Setup is busy | Close other editors and wait. If interrupted mid-operation, preserve the existing files and have the host administrator inspect the setup lock and backup before continuing. |

## Check charging without the bridge

While the bridge is online, open **Checks → Offline authorization settings**. The plugin asks for the five keys below once per identified OCPP boot. This read is separate from the check for `PlugAndChargeNoAuth`. The [Teltonika OCPP guide](https://wiki.teltonika-energy.com/view/OCPP_1.6_JSON_guide) lists the keys. Factory defaults may differ from your station.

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
3. From idle with the car unplugged, take the child offline again. Plug in and record any authorization prompt, delay and power. Restore the child and note whether charging began only after reconnection.
4. Test a scheduled wake separately. A waiting session with no power cannot prove that the car will start later. Verify the intended schedule and normal availability after testing.

If a test fails, return to the previously working setup before depending on overnight charging. Restore the original authorization method and OCPP settings using [the rollback steps](#roll-back-or-remove).

## Recover a session

If Home reports an unsuccessful Start, check the car before tapping again. The bridge remembers the last 128 Home request tags as station-specific hashes in `session.json`. It uses them only to reject delayed requests that might otherwise look like a new card-free session after restart. The bridge refuses a new Home Start if it cannot save the record. Check storage ownership and available space. Keep the record intact.

Older builds lack this history. When upgrading, end any session, unplug the car and resolve any pending Home command first. When downgrading, restore the storage snapshot taken with the earlier build. A newer session record can prevent an older build from starting.

After a disconnect the plugin discards live authority. The local recovery record is only a candidate. It must contain a transaction issued by this plugin for this station less than 48 hours ago. After authenticated identification, the plugin requires a timestamped active connector status and a current matching meter sample, both from the new connection and less than 30 seconds old. An old meter reading, unknown identifier or fresh charging status alone cannot grant Stop. Conflicts block further starts until an unambiguous cable boundary.

If recovery succeeds, **Checks** reports Stop available. Only a new authenticated Home action can send it. If evidence is missing, use the car's own controls and verify the result independently. Home may retain a stale tile. A Home write waits up to 6.5 seconds. An accepted Start may still produce a matching transaction within 30 seconds on that connection. No automatic command retry is issued.

The bridge may repeat its read-only status and meter queries twice within the recovery window. A matching transaction retry can receive the original reply after a lost response. Repeating a reply cannot establish authority to stop the session. Conflicting status, including a late Finishing report, requires new evidence.

A confirmed Stop suppresses a new unsolicited session on the same cable. The guard survives a bridge restart. A fresh Available followed by a later Preparing can establish a new plug-in, including when Stop and Available share a timestamp. If Available and Preparing share a timestamp, the bridge can hold the charger’s request for up to 12 seconds while it asks for a newer Preparing report. Another identical timestamp or an acknowledgement alone cannot release the request. If confirmation never arrives, check the car and connector state before taking further action. Verify physical plug-in behavior and the car’s timer before relying on overnight charging.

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
- `connection.json` binds the station, digest, network, mode and permissions. New profiles also contain a random private outlet identifier. Older wizard profiles use their first serial for the outlet, so a typo correction may retain that earlier value privately as the outlet identifier. Station checks always use the current serial. Certificate sets use `key.pem`, `cert.pem`, `root.pem` or numbered variants after replacement. Session state, diagnostics and one-use consent records live in the same private directory.
- **Security → Replace or renew credentials** creates a new root and password. Store both, restart the child, import the new public root, update the password on the phone and confirm Checks. Retain the previous password and root until the new set works. **Restore previous set** reselects the last saved credentials. Restart the child and select the prior root and password in the app. The plugin cannot show an old password.
- If the network address must change permanently, plan a new certificate and matching profile with the host administrator. Changing the address in ordinary Homebridge settings alone will not move the listener. Preserve the old private directory and original settings until the replacement works.

## Roll back or remove

Before importing any backup, stop the affected child bridge and keep it stopped until the files and settings have been checked. A host restore can overwrite live storage before it restarts services. If your host automatically restarts the bridge, restore to an isolated destination first. Cancel pending changes before taking a backup. Never start an older build against a backup containing an unreviewed authorization request.

Verify the restore into an empty, private location first. An overlay can leave newer files behind. Check the owner, permissions and contents of the entire station directory, including any previous credentials and pending permissions. The service account needs exclusive access. Use `0700` for the directory and `0600` for its files. A copy can change permissions even if every file still matches. The backup can record a plugin version without containing the installer. Verify access to the exact prior package separately. Check the UI and bridge ports after restoring. Homebridge UI can preserve the destination ports and rewrite JSON formatting.

1. Check the car directly and end any session with the manufacturer’s controls if needed. Unplug once safe.
2. While OCPP is connected, restore the original wallbox mode in Access and verify it. Restore the previous OCPP and authorization settings in Teltonika and verify normal operation.
3. For a temporary disable use **Recovery guide → Stage Off**, then save and restart the dedicated child. Preserve the pairing.
4. To go back a version, keep the car unplugged. Restore the previous private directory and matching configuration and package from the verified backup together. Older builds may be unable to interpret rotated certificate slots or the new recovery records. Review any old one-use permissions before starting. Recheck the prior setup before relying on it.
5. Only after verifying the previous workflow, remove a retired plugin using the host’s normal management tool. Keep backups private. Never post the pairing code, real connection details, native permits, vehicle data, keys or logs publicly.
