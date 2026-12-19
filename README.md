# TeltoCharge for Homebridge

[![Verify](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml/badge.svg)](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml)

See a charging session in Apple Home and request Start or Stop from one outlet. A Teltonika EVC121 connects to Homebridge over your home network using OCPP 1.6J. The plugin needs no vehicle login, cloud service, Bluetooth adapter on the server or separate gateway.

**Private preview 0.1.0-preview.16** · [Setup and recovery](docs/INSTALL.md) · [HOOBS lab guide](docs/HOOBS.md) · [Security](SECURITY.md) · [Development](DEVELOPMENT.md) · [Changes](CHANGELOG.md)

**Before you rely on overnight charging**, check how your own car and station respond to a fresh plug-in and to a bridge outage. The plugin keeps your car’s timer and electrical limits unchanged. Wallbox authorization can affect whether a session ever opens. [What to check during an outage](#will-the-car-charge-if-homebridge-is-down).

<img src="docs/images/setup-welcome.png" width="660" alt="TeltoCharge Plugin Config with separate choices to set up a charger or try a virtual car">

These are screenshots of the plugin editor rendered with Homebridge UI 5.30.2 and sample data. The phone field guide illustrates what to enter in Teltonika. All addresses and names in the images are examples.

## Try it without a charger

Open **Plugins → TeltoCharge → Plugin Config → Start → Try the demo**. Choose Ready, Waiting, Charging or Offline. You can also stage a separate demo outlet on a new installation. It has its own identity and opens no network listener.

Without Homebridge, download the repository ZIP, unpack it and open [demo/TeltoCharge.html](demo/TeltoCharge.html) locally. Move the simulated clock from 12:59 AM to 1:00 AM and try Stop and Start. No software installation or login is required for this offline example.

<details>
<summary>See the interactive simulator</summary>

![Offline simulator showing the vehicle waiting with a session open](docs/images/preview.png)

[See the narrow charging view](docs/images/charging.png)
</details>

## Connect a real charger

**Unplug the vehicle first.** OCPP hands session management to the bridge. Even inspection denies charging authorization. Choose a time when you can interrupt charging, keep access to the original app and save a restorable backup. Record the original OCPP, authorization, current and load management settings. Leave your car schedule and electrical limits alone.

### 1 · Install on the bridge

Use **one backend** for the wallbox. An existing Homebridge server on the same local network can handle this directly. HOOBS 5.1.8 falls outside the supported range. The 5.1.17 test build includes a compatible bridge library, but a managed hub remains unverified. For a separate simulator experiment, see the [HOOBS setup screen and terminal guide](docs/HOOBS.md).

Use Homebridge 2 for a new installation. The reference setup uses Homebridge 2.5.1, Homebridge UI 5.30.2 and a local OpenSSL or LibreSSL executable. Node 22.12 or later on the 22 line, Node 24 and Node 26 are supported. Existing Homebridge 1.11.4 installations can use Node 22.12+ on the 22 line or Node 24. See the [host dependency notice](SECURITY.md#host-versions). The UI and bridge must share the same service account and storage. Use the private package on an isolated test host first. [Installation instructions](docs/INSTALL.md#install-the-private-preview) cover packaging, the Homebridge plugin directory, permissions and rollback.

Open the plugin settings in an authenticated Homebridge UI on the server itself or over trusted HTTPS. Select **Start setup**. For an existing installation, the editor opens **Checks** and preserves the existing profile. There is no need to pair an existing child again.

### 2 · Choose the network and station

Select a stable **Bridge IPv4 address** on the same subnet as the charger. Prefer Ethernet for the bridge if available. Keep port **9443** unless it is occupied. Do not forward this port on your router. Enter an Apple Home name, a short case-sensitive charger identity of your choice and the serial from **Teltonika → Settings → Device Info**. Select **Review security**.

### 3 · Create the secure connection

In **Security**, check the address and identity. Confirm your backup and that the car is unplugged. **Create credentials** writes the private files immediately. The review screen saves the separate platform settings.

- Save the **40-character hexadecimal password** in a password manager before closing the editor. It clears after five minutes. Homebridge retains a hash of the decoded bytes.
- Choose **Download PEM**. Transfer only the public root certificate to Files on the phone. If the download is blocked, save the complete public PEM text as a plain-text file with the `.pem` extension. Keep the server key on the bridge.
- Choose **Stage inspect settings**, then **Save to Homebridge** inside the editor. Use one window and wait for **Homebridge settings verified**. The outer Save button stays disabled. Close the editor, then set up a dedicated TeltoCharge child in the plugin’s **Bridge Settings**. Save those bridge settings and restart the parent once for initial discovery. This briefly interrupts other bridges. Later restarts can target just this child.
- Reopen **Checks** and confirm the child and secure listener are running. If they are not, resolve the message before changing OCPP.

<img src="docs/images/setup-save.png" width="660" alt="Reviewing an inspection profile before saving it to Homebridge">

| Bridge | Security |
| --- | --- |
| ![Bridge address, port, identity and serial fields](docs/images/setup-bridge.png) | ![Reviewing connection details and confirming the backup before creating credentials](docs/images/setup-security.png) |

### 4 · Enter the details in the Teltonika app

Connect to the station over Bluetooth. Go to **Settings → Connectivity → OCPP**. The plugin’s **Phone** page shows the two values to copy.

| Teltonika field | What to enter |
| --- | --- |
| Enable OCPP | On |
| URL | Copy the base URL from Phone, including the final slash. Its format is `wss://<bridge-ip>:<port>/ocpp/`. The station appends the identity. |
| Charger point identity | Copy the separate identity exactly, including letter case. |
| Enable security profile | On |
| Security profile | Choose **Level 2** and save the small picker. |
| Password[hex-string] | Paste the dedicated 40 hex characters. The public root has no password. |
| Root certificate | Open **Certificate Management → +**, import the public PEM from Files, return and select it under **Root certificate**. |

Tap **Save & Connect** once and allow the status to refresh. If the app briefly shows **URL invalid**, check **Checks** before changing anything. A persistent error needs the [connection troubleshooting steps](docs/INSTALL.md#diagnose-a-connection).

### 5 · Verify the wallbox

**Checks** distinguishes a running listener, authenticated OCPP, a matching model and serial, and fresh connector status. With the vehicle unplugged, look for **Available** and a charger report no more than 15 seconds old. The separate bridge update time shows when the plugin last checked in. A green Connected label in the app alone cannot establish that Home can operate a session.

| Phone guide | Connection checks |
| --- | --- |
| ![Teltonika OCPP form guide with sample URL and separate identity](docs/images/setup-phone.png) | ![Verified identity and Available connector in inspection mode](docs/images/setup-checks.png) |

[Phone-width guide](docs/images/setup-mobile.png) · [Dark mode checks](docs/images/setup-dark.png)

### 6 · Choose access and optional card-free charging

In **Access**, choose whether to allow paired Home users and automations to request Start and Stop. Card-free charging is a separate opt-in. Anyone with physical access to the cable may be able to charge, including after a power interruption. With the car unplugged, review the choices and select **Apply and stage settings**, then **Save to Homebridge**. Wait for confirmation and close the editor. Restart only the child. Reopen **Checks** and verify the connection again.

**Security Level 2** protects the network connection. **Default ID mode 2** is a separate, persistent wallbox setting. Saving bridge permissions does not change the wallbox mode.

1. For card-free operation, open **Access** again and read the current mode. Record it. If it is already the intended value, leave it alone.
2. The supervised EVC121 pilot used **Default ID (2)**. From mode 0, first select **No authorization (1)**. From mode 1 select **Default ID (2)**. Review and authorize each step separately, only with a verified, unplugged **Available** connector.
3. Wait for readback in **Checks → Access**. Reconnect the child for a new verified boot before a second change. An unclaimed request expires after five minutes or when the bridge restarts. Cancel it in Access, confirm the current mode and request a new change only if needed. A required reboot or uncertain result blocks further automatic authorization until [recovery](docs/INSTALL.md#recover-a-mode-change).
4. To reverse a change, return to the original value one step at a time. Verify the result before removing access. Turning off the plugin alone leaves the device setting in place.

### 7 · Pair and test in Apple Home

Open the dedicated child bridge’s pairing view in Homebridge. In Apple Home tap **+ → Add Accessory**, scan the child QR and choose a room. Keep the code private. Skip this for an already paired child.

When immediate charging is acceptable, plug the vehicle in and watch the car app. A card-free session may open automatically. If no session is open and the plugin reports Start available, tap On once. Check the actual power draw in the car. Tap Off once and confirm that power stops. A failed or delayed tap may still complete. Check the car before trying again.

| Access | Pairing and first test |
| --- | --- |
| ![Separate wallbox authorization and bridge permissions](docs/images/setup-access.png) | ![Child bridge pairing and supervised Start and Stop instructions](docs/images/setup-home.png) |

## What the outlet means

| Charger report | On | In Use |
| --- | --- | --- |
| Available or preparing without a session | No | No |
| Open session, vehicle waiting or paused | Yes | No |
| Charging | Yes | Yes |
| Paused without a locally confirmed session | Usually off | No |
| Disconnected, stale or faulted | Unknown | Unknown |

**On** indicates an open session or a fresh Charging report. **In Use** follows the charger’s status. Its visibility depends on the Home client. Neither characteristic measures kW or battery percentage. Home may briefly retain the last reading. Stop ends the identified transaction, including one waiting for a scheduled charge.

## Will the car charge if Homebridge is down?

**That depends on the station and how the session started.** Apple Home loses control while the bridge is unavailable. The plugin cannot guarantee that an existing charge will continue, that a new cable insertion will be accepted, or that a waiting car will start at its scheduled time.

Open **Checks → Offline authorization settings** to see the wallbox’s last reported policy. These five settings are read-only. Missing or unsupported values appear as **Unknown**. A value of Enabled does not prove that this car can charge offline. Test each case separately with the car’s own controls available. [Read the outage checklist](docs/INSTALL.md#check-charging-without-the-bridge).

After a reconnect or child restart, the plugin only recovers a previously issued session after a matching fresh meter sample and active connector report. Without that evidence, Home may show On while Stop is unavailable. Use the vehicle controls. No command is replayed. See [recovery and removal](docs/INSTALL.md#recover-a-session).

## What has been tested

| Configuration | Evidence | Limits |
| --- | --- | --- |
| EVC121 firmware 1.16.6 · preview.8 | The driver verified power, Stop and restart from paired Home using Default ID. | Cable already attached and car timer disabled. Mode 1 showed car-initiated charging but refused remote Start and gave no usable session ID in that trial. |
| Homebridge 2.5.1 · preview.16 | Isolated server startup, outlet cache, simulated TLS station, offline installation, approvals and recovery. | Apple Home pairing and a live upgrade of this build remain untested. |
| Homebridge 1.11.4 · preview.16 lab | Standard Homebridge libraries on Node 22 and 24, including the HomeKit write path and simulated OCPP. | No physical pairing or wallbox. See the [host dependency notice](SECURITY.md#host-versions). |
| Homebridge UI 5.30.2 · preview.16 | Signed in and completed all seven steps through local HTTP, WebSockets and the plugin worker, including certificate creation, two saves and reopening. | Isolated Homebridge UI controllers with a sample account, network interface and station reports. No live service restart. |
| HOOBS 5.1.8 · preview.16 lab | Extracted server code and Mac client settings components, simulated form save and reopen, terminal guide, demo commands and cache restore. | Unsupported host versions. [Wait before saving](docs/HOOBS.md) and check the saved form. No signed-in hub, network publication, native Matter or live charging test. |
| HOOBS 5.1.17 test channel · preview.16 lab | The extracted editor, installer, form, demo and backup tools ran in the lab on Node 22 and 24. Read the [restore precautions](docs/HOOBS.md#protect-backups-and-restores). | The lab used a local package and a simulated hub. No managed hub or charger test. |

A fresh plug-in, scheduled wake, actual backend outage, recovery on the wallbox and physical power loss remain unverified on this build. This is an independent implementation of part of OCPP 1.6J. It is unaffiliated with Teltonika, Apple, Homebridge and HOOBS.

[Teltonika EVC1 firmware notes](https://wiki.teltonika-energy.com/view/Firmware) · [Default ID](https://wiki.teltonika-energy.com/view/Release_note_v1.10.7) · [OCPP security](https://openchargealliance.org/ocpp-info-whitepapers/ocpp-1-6-security-whitepaper-4th-edition/)

## License

Copyright © 2026 [Elad Hayun (eladhay)](https://github.com/eladhay). Released under the [MIT License](LICENSE). Bundled dependencies retain their own license notices.
