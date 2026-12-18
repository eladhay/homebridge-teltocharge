# TeltoCharge on HOOBS

This preview pairs a local terminal guide with the HOOBS client. The guide handles private credentials and permissions. The client manages the bridge. No HOOBS device, client installation or physical charging session has been verified with this path. An existing Homebridge installation can stay where it is. Use only one server for a real station.

## Start with the demo

From the reviewed plugin package directory, run this in a private interactive terminal.

```sh
node tools/hoobs-setup.cjs
```

Choose `demo` to simulate waiting, charging, Stop and Start. It opens no port and requires no storage path. To try an Apple Home outlet on an isolated installation, select **demo** in the HOOBS form. It has a separate identity.

## Prepare a dedicated bridge

1. Confirm a restorable backup, the wallbox’s previous settings, local access to the car and charger, and a time when charging can be interrupted. **Unplug the car.** Inspection denies authorization. Keep OCPP off until the listener is ready.
2. Use an authenticated HOOBS client and a dedicated TeltoCharge bridge. [Guided installation](https://hoobs.com/documentation/guided-installation/) lets you choose a new bridge for a listed plugin. This private preview requires a separately staged, compatible package. Do not install it globally over the hub software.
3. Have the administrator confirm the plugin’s actual bridge storage directory, service account, compatible Node runtime and local OpenSSL or LibreSSL. Use the absolute path returned by Homebridge’s `api.user.storagePath()` for this bridge, with no trailing slash. Stop if the directory is shared, its ownership is unclear or your terminal cannot run as that service account. Keep the host’s permissions intact.
4. Use an unrecorded terminal with alternate-screen support. Run the command above again for each action. Enter private values only at the prompts. Do not pass options, redirect output, share a screen or copy a transcript. The guide cannot check the HOOBS login or prove bridge isolation. Confirm both before typing `BRIDGE`.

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
6. Run `status` again. Look for authenticated OCPP, a verified model and serial, and **Available**. A new inspection can use `correct` for a typo. Save and restart the dedicated bridge after any private profile edit, even if the visible fields stayed the same.

## Enable control or recover

- `manual` requires separate consent for paired Apple Home users and automations. Match **Connection** to `manual` in HOOBS, save, restart and verify again. Pair the bridge in Apple Home with its private HOOBS pairing code. Test from Apple Home with the car app available to confirm power and stop independently.
- `card` permits cable access on compatible modes. Anyone with physical access may be able to charge. `request` separately queues **one persistent** adjacent change between modes 0, 1 and 2. Record the original value first. Check readback with `status`. `cancel` withdraws an unconsumed request. Use `ack` only after independently confirming an actual reboot and the resulting mode. [Recovery details](INSTALL.md#recover-a-mode-change) explain the required checks.
- Grants and wallbox changes need fresh bridge and connector reports within 15 seconds. A stale report requires waiting for the next charger update and repeating the review. Read-only offline authorization settings cannot establish what happens during a real outage.
- Restore any persistent mode changes and verify the original value before using `inspect` to withdraw control. Restore the original OCPP settings in the charger app before selecting `off` in HOOBS. Closing the guide or stopping the bridge cannot stop a real charge or undo a wallbox setting.
- Use `rotate` before certificate expiration or for a lost password. Save the new password, restart the bridge, import the new root and recheck the connection. `rollback` restores only the previous credentials and requires that earlier password. Neither action resets permissions or the charger. Private files remain under `teltocharge/` in the bridge storage. Do not move keys into the client or remove guard files.
