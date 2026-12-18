# Mac mini setup and recovery

The first target is a Mac mini running Homebridge 2.5.1. The charger initiates the connection to the Mac. A Wi-Fi connection to an access point alone does not establish that the charger can reach the Mac or trust its certificate. Bluetooth on another host does not participate in this design.

## Start without a charger

1. Try the [standalone demo](../demo/TeltoCharge.html). No Homebridge installation is required.
2. For a developer check, follow [Development](../DEVELOPMENT.md). Run `npm run check`. It exercises Homebridge discovery and accessory handlers in a temporary environment. It uses no live config or pairing.
3. For a separate Homebridge lab instance, package the checked source with `npm pack --offline --ignore-scripts`. Install that tarball into the **lab instance’s** plugin directory using its local package manager. For example, in an isolated lab project run `npm install --offline --ignore-scripts --no-save /path/to/homebridge-teltocharge-0.1.0-preview.8.tgz`. The tarball includes its WebSocket dependency.
4. Add the following platform entry to the lab instance's `platforms` array. Use a separate bridge identity for lab tests. Start that instance. The demo outlet starts ready and reacts to both switch directions. The browser demo is independent and lets you select more sample states.

```json
{
  "platform": "TeltoCharge",
  "name": "EV Charger",
  "mode": "demo"
}
```

The built-in Homebridge configuration form reads [config.schema.json](../config.schema.json). The real station uses a different accessory identity from the demo. Changing a mode takes effect on bridge startup. A cached disabled accessory may remain visible but will reject reads and writes. Avoid linking this preview to any unattended automation.

For an existing isolated Homebridge 2.5.1 lab, the following arguments select its storage and restrict plugin discovery. Substitute the lab’s actual directories. Keep them separate from production and give the lab its own bridge identity and unused HomeKit port.

```sh
homebridge -U /path/to/lab-storage -P /path/to/lab-project/node_modules --strict-plugin-resolution
```

## Before a supervised network test

**Keep the cable disconnected from the car.** Connecting to this plugin makes it the station’s management server. Even inspection can interfere with automatic plug-in charging. Plan a short, attended test away from any scheduled charge. Keep the original app, local access and a rollback available.

- Verify the owner’s approval, the installed Homebridge and Node versions, a restorable Homebridge backup and an isolated child bridge. Preserve existing bridges and pairing identities. Do not install into a working server just to try the browser demo.
- Record original authorization, OCPP, current, load management and schedule settings locally. Check how the car normally behaves on plug-in. Leave vehicle scheduling and all electrical limits alone.
- Choose a stable address on one trusted private interface of the Mac. Confirm local routing from the charger network. Use a certificate with the matching host name or IP in its subject alternative names. Confirm the wallbox trusts the issuer and supports TLS with Basic authentication. Never forward this port or disable certificate validation.
- Establish how the station represents its OCPP password. The plugin checks the SHA-256 digest of the actual decoded Basic password bytes. Use a separate high-entropy random secret of 16 to 64 bytes within the charger’s supported range. Some clients treat a displayed string as hex. Verify the format before provisioning. Do not use a personal password.

### Local binding

The files belong to the Homebridge service account under `<Homebridge storage>/teltocharge/`. The directory must be private (`0700`). Each file must be a regular file owned by that account with mode `0600`. Include the TLS server certificate chain in `cert.pem`, the corresponding private key in `key.pem` and the binding in `connection.json`. Keep all three files out of Git, screenshots and ordinary plugin settings.

Use a dedicated child bridge with its own pairing identity. The first addition requires one restart of the parent. Pair the new bridge from the Homebridge UI child bridge settings. Live Start and Stop require an authenticated HomeKit connection. The listener accepts peers on the selected IPv4 subnet. A different routed network will not connect.

For a TeltoCharge Level 2 field labeled **Password[hex-string]**, provision 20 random bytes represented as 40 hexadecimal characters. Store the SHA-256 digest of the decoded bytes in the private binding. Select the matching public root in the Teltonika app. Keep its private key off the phone. A supervised connection has validated this format on EVC121 firmware 1.16.6.

The optional local `allowWaitingStart` field defaults to false. With manual mode and no allowed tags, true permits a single user-requested Start from a fresh `SuspendedEVSE` report after a 12-second startup observation period. A pause does not prove the connector is free. The station may decline. A meter report with a transaction ID, an observed active session or a previous attempt blocks this waiting request until a verified stop or unplug. A meter report never supplies a Stop ID. No command is sent automatically. Never use the control to test whether an existing session is active. Make sure immediate charging is acceptable before tapping.

This example is deliberately incomplete. The loopback address is for local tests only. The password hash and station identifiers must be supplied privately. The server never needs an XPENG login.

```json
{
  "mode": "inspect",
  "bindAddress": "127.0.0.1",
  "port": 9443,
  "identity": "SAMPLE-OCPP",
  "serial": "SAMPLE-121",
  "passwordHash": "<64 lowercase hexadecimal characters>",
  "allowedTags": []
}
```

In Plugin Config set **Connection**, **Bridge IPv4 address** and **Secure OCPP port** to match the private file. Use the chosen private address on the Mac for a physical pilot. The plugin refuses wildcard addresses, mismatched settings, missing files and insufficiently private permissions. Only the controlled test harness uses a throwaway certificate.

### First supervised check

1. Use `inspect` with the car unplugged. Start the isolated child bridge only after approval. Keep the station disconnected until the secure listener is ready. Nothing in the plugin enables OCPP on the charger.
2. The tested server base URL is `wss://<trusted-host>:<port>/ocpp/`. The charger must append the case-sensitive identity, use it as the Basic username, and negotiate `ocpp1.6`. The plugin expects one authenticated connection and a matching BootNotification. Verify this behavior separately on other firmware.
3. Confirm the identity check and look for `Inspection · connector 1 · Available` in the isolated bridge log. Compare it with the official app and the disconnected cable. Home shows Off in both Available and Preparing. Its switch alone cannot confirm the cable state. Generic model strings, a missing or mismatched serial, and unrecognized vendor names prevent verification. If the format differs, stop and review a sanitized example.
4. Restore the original OCPP setting before connecting a vehicle. Confirm the prior app behavior. If anything is unclear, leave the bridge in `off`.

### Physical controls require a separate test

Manual control needs `manual` in both places. The enabled setting allows Home users and automations to operate a real charger. An empty authorization list permits only a fresh, explicit Home request. An existing plug-and-charge mode may require a verified local tag. Adding an allowed tag can authorize charging without a Home request. Without a separate one-use local permit this plugin never changes the native setting. Do not assume the original behavior survives enabling OCPP. See [Teltonika’s discussion of plug-in authorization](https://community.teltonika.lt/t/no-plug-and-chagre-function-with-ocpp-problems-with-authorisation-in-remote-connection/12555).

Check a supervised start, car-side wait, charge, stop and restart without unplugging. Compare Home with the car and charger after each step, including power readings. Verify that charging does not begin early when the car is waiting. Test what happens if the bridge is unavailable before relying on an overnight session. Verify the expected current limit independently. Schedule and electrical settings are outside this plugin.

Home requests wait up to 6.5 seconds. If the station already accepted a start, the original tag can still match one delayed transaction for up to 30 seconds from the tap on that connection. A timeout is uncertain. Check the vehicle before taking another action. Home can retain a stale tile after a disconnect. The plugin forgets the transaction ID and cannot safely stop a session it did not observe. Use the vehicle or wallbox controls.

## Roll back

First confirm the actual charging state independently and finish any needed stop using the manufacturer’s controls. Unplug once safe. Restore the wallbox’s previous OCPP and authorization settings in the original app before withdrawing the server. Verify the restored settings and ordinary behavior. Return the plugin to `off` in the isolated bridge and restart only that bridge with approval. Preserve prior pairings and the rollback backup until the original workflow has been checked.

## Native plug and charge

The station can grant access to anyone with physical use of the cable. This can allow immediate power draw and recovery after a power cut. [Teltonika documents mode 1 as no authorization](https://wiki.teltonika-energy.com/images/1/13/Release_note_FW_1.11.6.pdf#page=4). The vehicle still controls its own schedule. Obtain approval for this charger-wide change and verify a fallback first.

Use manual mode with empty allowedTags. In the private connection file set nativeNoAuth to true to check PlugAndChargeNoAuth after authenticated boot. An existing value of 1 enables charger-originated sessions. The flag alone does not write to the charger.

To commission a verified writable value of 0, a host administrator can place a single-use enable-no-auth.json file beside the binding. It requires the same ownership and permissions as the binding. Its exact fields are key (PlugAndChargeNoAuth), from (string 0), to (string 1), identity and serial matching the binding, and created (Unix milliseconds). It expires in five minutes. When the connector is fresh and available or preparing, the server consumes the permit as native-permit-used.json before sending one ChangeConfiguration. It checks the value again. No reset or automatic write retry is issued. A reboot-required result needs separate assessment. Check the actual charger before assuming a session is active.

The station initiates plug-in transactions. The server never sends an automatic Start. A locally confirmed stop suppresses another unsolicited session on the same cable until an observed unplug and replug, or explicit Home start. This latch is in memory. Test restart behavior separately. Turning off the plugin cannot reverse a device setting. For rollback, return OCPP to its original off state and restore the recorded original key using an authorized charger management tool if reverting the persistent setting is needed.

An EVC121 on 1.16.6 with the cable already connected during the switch to mode 1 reported Finishing. The station answered a paired Start request with `CALLERROR NotSupported` before any authorization exchange. It reported no new session. [Teltonika’s restart fix](https://community.teltonika.lt/t/re-starting-charging-via-ocpp-fails/13750/4) addresses a different sequence after a confirmed stop. The cause of the commissioning refusal is still open.

If that happens, check the vehicle and station before relying on a scheduled charge. Avoid repeated taps. At the next ordinary unplug, check for Available. When ready for immediate power, connect the car and watch for a confirmed transaction before pressing any control. Confirm power independently. Test Stop and restart only in a supervised window when a missed charge is acceptable.

### Supervised Default ID trial

Teltonika [also documents a default ID without an NFC card](https://wiki.teltonika-energy.com/view/Release_note_v1.10.7). Mode 2 can persist and resume after a power failure. It may require a working backend. Enabling it does not guarantee remote session control. Confirm access, immediate charging and rollback with the owner first.

**Tested setup** · A single EVC121 on firmware 1.16.6 used OCPP security Level 2 for the connection and `PlugAndChargeNoAuth` value `2` for card-free operation. These are independent settings. Leave the app’s connection credentials intact. The second setting is a firmware configuration key. Use the private binding only on the approved station. If it already reports value 2, no configuration write is necessary.

In the supervised test the cable stayed connected. With the vehicle timer disabled, a paired Start produced an automatic authorization, a confirmed transaction and a Charging report. Stop produced a matching transaction end and Finishing. The owner verified power started and stopped in the vehicle app. Before relying on a timed charge, check that the vehicle is waiting for its scheduled time and that the outlet has an open session. A manual Off ends the session.

With native mode already enabled, the optional private binding flag `allowDefaultId` permits handling mode 2 when verified by readback. The flag alone cannot switch modes. To test once from mode 1, an administrator can stage `try-default-id.json` using the same private format described above, from string 1 to string 2. A separately authorized `restore-no-auth.json` goes from string 2 to string 1 and requires the original trial record. Stage just one request at a time before connecting the idle station. Commissioning allows Available or Preparing. A trial or restore also allows Finishing without a known transaction. A new boot checks the value. A consumed marker prevents replay. Never remove the markers to force a second write. Verify the actual value and the car after each step.
