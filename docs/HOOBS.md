# TeltoCharge on HOOBS

**Lab only.** A Homebridge library check cannot establish that a managed HOOBS hub will install and operate the plugin. Leave your working hub on supported software. Never force installation, replace the runtime or change channels for this plugin.

Use Homebridge 2 for new installations. Existing Homebridge 1.11.4 integrations can run the plugin with Node 22.12 or later on the 22 line, or with Node 24. The plugin also accepts Node 26 when the host supports it. Check the versions of both the bridge and Node. Review the [host dependency notice](../SECURITY.md#host-versions) before testing.

| HOOBS ARM64 package | Embedded bridge | Result with a virtual charger |
| --- | --- | --- |
| [5.1.8 stable](https://dl.hoobs.org/debian/dists/stable/main/binary-arm64/Packages) | Homebridge 1.8.4, HAP 0.11.19 | Outside the supported range. The host declares Node 18 or 20. |
| [5.1.17 test channel](https://dl.hoobs.org/debian/dists/bleeding/main/binary-arm64/Packages) | Homebridge 1.11.4, HAP 0.14.3 | The extracted components restored the demo outlet on Node 22.24.0 and 24.24.0. Test only with an administrator on an isolated, compatible bridge. |

The lab used the JavaScript components on macOS. A managed hub install, native modules, Apple Home pairing and live vehicle behavior remain unverified.

**After a disconnect**, the tested HOOBS 5.1.17 accessory list could still show the last power state. Fresh HomeKit reads returned unavailable. Check the vehicle and the current connection in `status` before relying on a dashboard reading.

**After reconnecting**, check the age of the connector report. **Session recovered yes** means fresh connector and meter reports matched a previously tracked session. **Stop available** is shown separately. If it says **no**, use the vehicle controls when needed. If a request is pending, check the car before any further action. Confirm power in the vehicle app.

The terminal guide handles private credentials and permissions. The client manages the bridge. Some clients show the four configuration fields directly. If the client loads the plugin’s custom page, use **Show bridge fields**. This asks the host to show the form. The page itself cannot provision a station, save a configuration or read credentials.

<img src="images/setup-hoobs.png" alt="TeltoCharge setup guide for the HOOBS lab, with terminal demo and bridge form steps" width="660">

The screenshot uses sample data. We tested the settings components from the 5.1.8 Mac client, its form and the 5.1.8 server’s page builder with a simulated hub. The form restored all four fields after a simulated save. In a separate test, the 5.1.17 page builder and editor opened the guide without touching the client’s Save button or requesting private settings. An authenticated client connected to a real hub, pairing and physical charging still need testing.

**Wait before saving.** The Mac client collects edits for 250 milliseconds. In the lab an immediate save kept the previous values. Wait at least one second after your last edit. If the embedded guide is visible, check that **Form reports** shows the intended mode. This message describes the form in memory. Save, reopen settings and check the name, mode, address and exact port. The client may use a slider for the port. If a value differs, stop and correct it before connecting a station. Never rely on a mode change until the restarted bridge confirms it.

## Start with the demo

From the reviewed plugin package directory, run this in a private interactive terminal.

```sh
node tools/hoobs-setup.cjs
```

Choose `demo` to simulate waiting, charging, Stop and Start. It opens no port and requires no storage path. To try an Apple Home outlet on an isolated installation, select **demo** in the HOOBS form. It has a separate identity. Wait at least one second, check **Form reports demo** if shown, save and confirm that the dedicated bridge restarts. Reopen the form to verify the saved values.

## Prepare a dedicated bridge

Continue beyond the demo only on a host that meets both sets of requirements. Use a simulated station for the first test and a single backend for any real charger.

Read [Protect backups and restores](#protect-backups-and-restores) before exporting or importing a bridge.

Search the HOOBS library for `homebridge-teltocharge`. A package on npm may still be missing from the library. In a 5.1.8 client simulation, missing catalog details prevented the settings form from opening. If the listing or form is missing, stop and ask the administrator to check availability and host compatibility.

An **Installed** or **Plugin Upgraded** banner can be misleading. In our 5.1.17 lab, npm rejected a missing version and the host reported a successful upgrade. The older build still loaded. A preview label in the client can also lose the letter v. Check the installed package and the restarted bridge before enabling OCPP.

1. Confirm a restorable backup, the wallbox’s previous settings, local access to the car and charger, and a time when charging can be interrupted. **Unplug the car.** Inspection denies authorization. Keep OCPP off until the listener is ready.
2. Use an authenticated HOOBS client and a dedicated TeltoCharge bridge. [Guided installation](https://hoobs.com/documentation/guided-installation/) lets you choose a new bridge for a listed plugin. This private preview requires a separately staged, compatible package. Do not install it globally over the hub software.
3. Ask the administrator to verify the bridge service account, its Node version, local OpenSSL or LibreSSL and the absolute storage path from Homebridge’s `api.user.storagePath()`. The service account must own that directory. Groups and other users must lack write access. Keep the hub’s permissions intact.
4. Use an existing private, unrecorded, interactive shell as the service account with alternate-screen support. One option where authorized is a host-verified SSH session from Terminal on your Mac to the hub. [HOOBS describes its terminal options](https://hoobs.com/documentation/how-to-access-the-terminal/). Keep the HOOBS login, terminal password and station credentials separate. Avoid typing secrets into a browser terminal. If you cannot verify the account, terminal privacy or bridge isolation, stay in demo. Do not enable remote access or use administrator privileges to work around an access problem.

### Verify the installation

In both Linux packages we examined, the bridge storage path was `/var/lib/hoobs/<bridge-id>`. The plugin directory was `node_modules/homebridge-teltocharge` inside that folder. Confirm the actual locations with the administrator. In the installed plugin directory **on the hub**, run the first three checks.

```sh
node -p "const p = require('./package.json'); [p.name, p.version].join(' ')"
node -v
openssl version
```

Compare the reported name and exact version with the installer you reviewed. Check that the shell and the bridge service both use supported Node versions. After the dedicated bridge restarts, look for the plugin loading without errors. In the lab the startup line omitted the version. A fresh HomeKit read of the **demo outlet’s firmware revision** matched the loaded plugin version, even after a failed upgrade. Use this cross-check if your controller exposes it. This value identifies the plugin in our demo. Check the wallbox firmware in Teltonika.

**Stop if the version or the restart is uncertain.** Keep the exact previous installer for rollback. The bridge’s dependency list can contain a version range.

Run `node tools/hoobs-setup.cjs` from the installed plugin directory and choose `status` first. Supply the **bridge storage path** without a trailing slash when asked. An empty profile can be normal on a new installation. Confirm the path independently before creating one. Run the tool again for each action. Enter private values only at the prompts. Do not pass options, redirect output, share a screen or copy a transcript. The guide cannot check the HOOBS login or prove bridge isolation. Confirm both before typing `BRIDGE`.

## Connect and inspect

1. Choose `setup`. Select a stable IPv4 address on the charger subnet, an unused port (default 9443), a case-sensitive charger identity and the serial from **Teltonika → Device Info**. Keep the listener on the trusted local network. Never forward its port.
2. Store the **one-time 40-character hex password** in a password manager before dismissing the screen. The display clears after two minutes. The bridge stores a hash of the decoded bytes. Use `form` to see the bridge fields again.
3. In [HOOBS Plugin Configuration](https://hoobs.com/documentation/plugin-configuration/) enter only the accessory name, **Connection** (`inspect`), **Bridge IPv4 address** and **Secure OCPP port**. Save and check the dedicated bridge restarted. If only advanced configuration is available, use these same four settings on the `TeltoCharge` platform in the client. Replace the sample address with the guide’s value.

```json
{
  "platform": "TeltoCharge",
  "name": "EV Charger",
  "mode": "inspect",
  "bindAddress": "192.168.8.31",
  "port": 9443
}
```

4. Run `status`. Wait for **Listener ready yes**. Missing reports usually mean the service account, storage directory, address, port or mode differs. Leave the car unplugged.
5. Run `phone`. Save the complete public certificate including the BEGIN and END lines as a plain-text `.pem` file. Transfer only this public file to the phone. In **Teltonika → Connectivity → OCPP**, import it under **Certificate Management → +**. Enter the displayed base URL with its trailing slash and the separate charger identity. Enable security **Level 2**, choose that root and enter the saved hex password. Tap **Save & Connect**.
6. Run `status` again. Look for authenticated OCPP, a verified model and serial, and **Available**. A new inspection can use `correct` for a typo. Restart the dedicated bridge and recheck the same outlet. The charger must match the corrected serial.

## Enable control or recover

**After a profile edit** (`setup`, `correct`, `manual`, `card`, `inspect`, `rotate` or `rollback`), check the four client fields, save any changes and confirm the dedicated bridge restarted. Restart just that bridge if needed, even when the fields stayed the same. Check `status` before continuing.

- `manual` requires separate consent for paired Apple Home users and automations. Match **Connection** to `manual` in HOOBS, save, restart and verify again. Pair the bridge in Apple Home with its private HOOBS pairing code. Test from Apple Home with the car app available to confirm power and stop independently.
- `card` requires manual control, a verified wallbox mode and an empty local tag list. It permits cable access on compatible modes. Anyone with physical access may be able to charge. Restart the dedicated bridge and verify `status` after granting this permission.
- **After `request`, keep the bridge running.** Record the original mode before requesting one persistent change between adjacent modes 0, 1 and 2. The listener must pick it up within five minutes. A restart expires any unclaimed request. Check the reported mode with `status`. Use `cancel` to withdraw an unclaimed request. It cannot undo a change. Never retry an uncertain write.
- **If recovery requires a reboot**, keep the car unplugged and follow the [recovery steps](INSTALL.md#recover-a-mode-change). Use `ack` only after independently confirming the physical reboot and resulting mode. Reconnect the dedicated bridge **within five minutes of that confirmation** so the charger can report its mode on a new connection. If necessary, restart only that bridge. Run `status` again. Look for the expected mode, **Verified yes** and **Reboot required no**. If any check fails, keep the car unplugged and have the administrator review the wallbox and connection.
- Grants and wallbox changes need fresh bridge and connector reports within 15 seconds. A stale report requires waiting for the next charger update and repeating the review. Read-only offline authorization settings cannot establish what happens during a real outage.
- The first guided change records the mode reported at that time. Earlier settings may differ after a migration. Use your own record from before setup to select a [rollback target](INSTALL.md#recover-a-mode-change).
- Restore any persistent mode changes and verify the original value before using `inspect` to withdraw control. If the profile includes local tags, have the administrator use the original tag-management method first. The guide blocks `inspect` while local tags remain. Restore the original OCPP settings in the charger app before selecting `off` in HOOBS. Closing the guide or stopping the bridge cannot stop a real charge or undo a wallbox setting.
- Use `rotate` before certificate expiration or for a lost password. Save the new password, restart the bridge, import the new root and recheck the connection. `rollback` restores only the previous credentials and requires that earlier password. Neither action resets permissions or the charger. Private files remain under `teltocharge/` in the bridge storage. Do not move keys into the client or remove guard files.

## Protect backups and restores

Treat both the single-bridge export (`.bridge`) and the full backup (`.backup`) as secrets. In the 5.1.17 lab both were unencrypted ZIP files and both included the private key. Only the full backup contained the sample pairing and accessory records. Never attach either archive to a support request.

1. Protect the backup location before exporting. Verify access to the archive itself and store an encrypted copy privately. With a file creation mask of `022`, the lab wrote archives with mode `0644`. Access also depends on the parent directories and their access controls.
2. Keep the car unplugged and prevent both the old and restored bridge from running during recovery. Have the administrator check the destination **and the import staging directory**. The lab retained extra keys and a queued-request marker from earlier attempts in either location, even with a clean destination after an interrupted import. Use empty, isolated locations and preserve existing data separately for rollback. Avoid changing the hub’s global permissions.
3. Check each restored file against a known-good copy. Verify ownership by the bridge service account, mode `0700` on `teltocharge/` and `0600` on private files. The lab recreated a directory as `0755` with mask `022`, so the plugin refused it. With mask `077`, the directory and files had the required permissions.
4. Verify the installed package before enabling the bridge. Both restore paths asked the package manager to reinstall dependencies. The test intercepted these requests. Keep a separate verified installer for a private build.
5. Start only one bridge. Run `status`, check the station and current mode and cancel expired requests. Independently confirm pairing and the car’s actual behavior before relying on charging again.
