# HOOBS lab notes for TeltoCharge 0.1.0

**HOOBS is unsupported.** Use [Homebridge](INSTALL.md) for a real charger. These experiments use a simulated station, sample credentials and disposable storage. Keep working hubs on their supported software. Do not force installation, replace the runtime, change channels or point a charger at this experiment.

| HOOBS ARM64 package | Embedded bridge | Lab result |
| --- | --- | --- |
| [5.1.8 stable](https://dl.hoobs.org/debian/dists/stable/main/binary-arm64/Packages) | Homebridge 1.8.4, HAP 0.11.19 | Below the plugin’s required Homebridge version. The host declares Node 18 or 20, also outside the plugin’s range. |
| [5.1.17 test channel](https://dl.hoobs.org/debian/dists/bleeding/main/binary-arm64/Packages) | Homebridge 1.11.4, HAP 0.14.3 | Extracted components restored the demo outlet on Node 22.24.0 and 24.24.0. This does not establish compatibility with a managed hub. |

The lab used JavaScript components on macOS. Preview.17 tests covered settings, a simulated restart, recovery and backups. Preview.20 tests included the terminal guide after a simulated reboot and a local registry for the demo. A signed-in hub, native modules, network publication, Apple Home pairing and real charging on HOOBS remain unverified.

## Start with the demo

From the reviewed plugin directory on a development machine, run this in a private interactive terminal.

```sh
node tools/hoobs-setup.cjs
```

Choose `demo` to simulate waiting, charging, Stop and Start. It opens no port and requires no storage path. For a standalone example, open the [offline demo](../demo/TeltoCharge.html) in a browser.

<img src="images/setup-hoobs.png" alt="Experimental HOOBS lab screen with terminal demo and bridge form steps" width="660">

The screenshot uses sample data. The 5.1.8 Mac client and server components restored the accessory name, mode, address and port after a simulated save. When catalog details were missing, the settings form could fail to open. The 5.1.17 editor opened the guide without requesting private settings. **Show bridge fields** asks the host to display its form. The page itself cannot provision a station, save settings or read credentials.

**Wait before saving.** The Mac client collects edits for 250 milliseconds. In the lab an immediate save kept the previous values. In a simulated client, select **demo**, wait at least a second and check **Form reports demo** if shown. This message describes the form in memory. Save, reopen and check the name, mode, address and exact port. Leave Matter off if shown. The client may use a slider.

## Prepare a dedicated bridge

For further testing, isolate the lab from working bridges, real stations and household accounts. Use a dedicated test bridge, a local simulator and a separate private storage directory owned by the test service account. Review [backup risks](#protect-backups-and-restores) before exporting or importing anything. Stop if the lab cannot be isolated.

### Verify the installation

An **Installed** or **Plugin Upgraded** banner can be misleading. In the 5.1.17 lab, npm rejected a missing version and the host reported success. The older build still loaded. A preview label can also lose the letter v.

Both Linux packages used `/var/lib/hoobs/<bridge-id>` for storage and `node_modules/homebridge-teltocharge` inside it for the plugin. Keep the two paths distinct in the test fixture. From the disposable plugin directory, verify the package and tools.

```sh
node -p "const p = require('./package.json'); [p.name, p.version].join(' ')"
node -v
openssl version
```

Compare the exact version with the reviewed archive. Check both the shell and bridge Node versions. The lab startup line omitted the version. A fresh HomeKit read of the **demo outlet’s firmware revision** identified the loaded plugin, even after a failed upgrade. **Stop if the version or restart is uncertain.** Keep the exact previous installer for rollback. The dependency list can contain a version range.

## Connect and inspect

Use only a simulated station and disposable credentials. The terminal guide cannot verify the login or isolation. Confirm both before typing `BRIDGE`. Use a private interactive shell with alternate-screen support. Never pass private values as arguments, redirect output or share a terminal transcript.

1. Run `node tools/hoobs-setup.cjs` for each action. Choose `status` first. Supply the disposable bridge storage path without a trailing slash. An empty profile can be normal in a new fixture.
2. Choose `setup` with the isolated test interface, unused port, simulated identity and synthetic serial. The one-time 40-character hex password clears after two minutes. Keep it out of the form. Never forward the listener port.
3. Use `form` to check the name, `inspect` mode, bridge IPv4 address and secure OCPP port. Save only those settings in the simulated client. Restart the test bridge, check `status` and wait for **Listener ready yes**. Inspection denies authorization.
4. Use `phone` for the sample URL, identity and public PEM. Only the public root goes to the simulator. Test authenticated OCPP and verify the expected model, serial and **Available** report. Use `correct` only for a fresh inspection typo.

## Enable control or recover

These terminal checks apply only to the isolated simulator. Verify the bridge fields, restart the test bridge and check `status` after a profile edit, even if the form is unchanged.

- `manual` requires consent for Home control. `card` also requires a verified mode and an empty local tag list. This permission can let anyone at a real cable charge. Never grant it as a workaround for a failed test.
- Grants and mode changes need fresh bridge and connector reports within 15 seconds. Read-only offline authorization settings cannot predict behavior during an outage.
- **After `request`, keep the test bridge running.** Record the previous mode. Each change is persistent and moves one step between adjacent modes 0, 1 and 2. The listener has five minutes to claim it. Restarting expires an unclaimed request. `cancel` cannot reverse an applied change. Never retry an uncertain write.
- If a reboot is required, use `ack` only after independently confirming the simulated reboot and mode. Reconnect the test bridge within five minutes of confirmation. Look for the expected mode, **Verified yes** and **Reboot required no**. A mismatch blocks the test.
- The guide’s first recorded mode can differ from the original setting. Use your own [rollback record](INSTALL.md#recover-a-mode-change). Restore and verify persistent changes before using `inspect` to withdraw control. Resolve local tags first. Restore original OCPP settings before selecting `off`. Closing the guide or stopping a bridge cannot undo a station setting or stop an actual charge.
- `rotate` replaces credentials. Save the new password, restart the test bridge, import the new root into the simulator and recheck. `rollback` restores only the previous credentials and requires the previous password. Neither action resets permissions. Keep keys and guard files private in `teltocharge/`.

**After a disconnect**, the tested 5.1.17 accessory list could still show the last power state. Fresh HomeKit reads returned unavailable. Check the connection and report age in `status`. **Session recovered yes** means fresh connector and meter reports matched a tracked session. **Stop available** is separate.

**For real charging, use Homebridge and keep it connected for unattended plug-ins.** In a [Homebridge test](../README.md#will-the-car-charge-if-homebridge-is-down), an offline plug-in prompted for authorization. The driver saw charging after reconnection without a confirmed Home session to stop. Check the car directly when a request is pending or Stop is unavailable. Keep vehicle controls available. Scheduled wake remains untested.

## Protect backups and restores

Treat both the single-bridge export (`.bridge`) and the full backup (`.backup`) as secrets. In the 5.1.17 lab both were unencrypted ZIP files and both included the private key. Only the full backup contained the sample pairing and accessory records. Never attach either archive to a support request.

1. Protect the backup location and store an encrypted copy privately. With a file creation mask of `022`, the lab wrote archives with mode `0644`. Access also depends on the parent directories and their access controls.
2. Keep both old and restored test bridges stopped during recovery. Check the destination **and the import staging directory**. The lab retained extra keys and a queued-request marker from earlier attempts, even with a clean destination after an interrupted import. Use empty, isolated locations and preserve existing data separately. Avoid changing global permissions.
3. Compare each restored file with a known-good copy. Verify ownership by the test service account, mode `0700` on `teltocharge/` and `0600` on private files. The lab recreated a directory as `0755` with mask `022`, so the plugin refused it. With mask `077`, the directory and files had the required permissions.
4. Verify the package before enabling the test bridge. Both restore paths asked the package manager to reinstall dependencies. The test intercepted these requests. Keep a separate verified installer for a private build.
5. Start only one test bridge. Run `status`, check the simulated station and mode, and cancel expired requests. A successful restore in the lab cannot establish that a real pairing or live session survived.
