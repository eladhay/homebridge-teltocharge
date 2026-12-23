# TeltoCharge – OCPP EV Charger

[![verified-by-homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)
[![Verify](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml/badge.svg)](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml)

See a charging session in Apple Home and request Start or Stop from one outlet. One wallbox connects to Homebridge over your home network using OCPP 1.6J. The plugin needs no vehicle login, cloud service, Bluetooth adapter on the server or separate gateway.

**0.3.5** · [Release notes](CHANGELOG.md) · [Live monitoring and Matter](docs/MONITORING.md) · [Setup and recovery](docs/INSTALL.md) · [Security](SECURITY.md) · [Development](DEVELOPMENT.md) · [HOOBS lab notes · unsupported](docs/HOOBS.md)

**Existing owners can keep their setup.** The display name changed. The package remains `homebridge-teltocharge`, the platform is still `TeltoCharge` and the accessory identities stay the same. Keep your child bridge, settings and pairings. The public 0.2.2 installer does not include the experimental profile.

| Charger profile | Control and readings | Evidence |
| --- | --- | --- |
| [Teltonika TeltoCharge EVC121](#connect-a-real-charger) · default | Home Start and Stop, optional Default ID and optional reporting changes | Prior hardware tests and simulator regressions |
| [Generic OCPP 1.6J](docs/GENERIC.md) · experimental | Home-initiated sessions on connector 1. Shows supported readings already sent by the charger. No automatic or card authorization. | Simulators only. No compatibility claim for another model. |

**Have another charger?** In a new setup, open **Bridge → Generic OCPP 1.6J → Will my charger work?** [Five questions](docs/GENERIC.md#will-my-charger-work) help you check your charger before changing anything. The EVC121 setup below and saved profiles skip this check.

<details>
<summary>Which other chargers might work? Examples from Europe, the US and China</summary>

Only the [EVC121](#what-has-been-tested) has been tested on hardware. These examples describe specific regional versions. Check your exact model and firmware before switching servers.

| Region | Charger | What to check first |
| --- | --- | --- |
| Europe and US | Wallbox Pulsar Max [PLP4](https://support.wallbox.com/en/rn/release-of-27th-october-2025/) and Pulsar Plus e [PUP2](https://support.wallbox.com/na/rn/release-of-25th-nov-2025/) | Promising candidates with documented root certificate import. Verify private IP validation and password format. Check US PUP1 separately. |
| Europe | [Zaptec Go](https://docs.zaptec.com/docs/zaptec-go-ocpp16j-configuration-guide) and [go-e Gemini 2.0](https://go-e.com/en/products/go-e-charger-gemini-2-0) | Verify access to a local backend, certificate checks and HTTP Basic. Zaptec needs native OCPP. |
| Europe | [Easee Direct OCPP](https://developer.easee.com/docs/ocpp-commissioning-api) | Secure setup requires a domain name. The plugin issues an IP-only certificate. |
| US | [Grizzl-E Smart](https://grizzl-e.com/ocpp-access) and [Tesla Universal Wall Connector](https://openchargealliance.org/wp-content/uploads/2024/10/Certificate_OCA.0016.0900.CS_Tesla.pdf#page=5) | Verify third-party access, secure local sign-in and connector 1 reports. |
| US and China | ChargePoint Home Flex (US), Autel MaxiCharger AC, Huawei Home Charger, StarCharge Xingyue and NIO Power Home (China) | The reviewed owner guides do not establish a compatible local connection. Choose **Not sure** if the installer cannot confirm one. |

See the [model notes and sources](docs/GENERIC.md#charger-examples) for firmware, boot labels, test limits and regional differences. Generic control requires a Home request for each new session. The plugin does not configure these chargers for automatic plug-in charging.

</details>

Already using the HomeKit outlet? Keep your pairing. **Live monitoring** and **Matter** are both off by default. Enable monitoring to see six readings in Plugin Config with your existing bridge. Pair the optional Matter outlet separately to show power in compatible apps such as Apple Home.

On a reconnect the EVC121 can send status first, send meter reports first or skip a status update. In Default ID mode the bridge can use repeated fresh readings for one transaction to restore control. [Generic recovery](docs/GENERIC.md#read-status-and-power) also needs a fresh connector status. An open session can show **On · 0 W** while the vehicle waits. See [session recovery](docs/MONITORING.md#when-the-wallbox-resumes-a-session).

**With the car unplugged** and the charger reporting **Available**, tapping **On** on the Matter outlet can briefly show On before it returns to **Off**. The tap does not schedule a charge. [How unplugged taps work](docs/MONITORING.md#when-the-car-is-unplugged).

**For unattended plug-ins, keep the TeltoCharge child bridge running and connected to the wallbox.** Check that your car starts charging as expected before relying on it overnight. The car controls its timer. A scheduled wake remains untested. [What happens during an outage](#will-the-car-charge-if-homebridge-is-down).

<img src="docs/images/setup-welcome.png" width="660" alt="TeltoCharge Plugin Config with separate choices to set up a charger or try a virtual car">

These are screenshots of the plugin editor rendered with Homebridge UI 5.30.2 and sample data. The phone field guide illustrates what to enter in Teltonika. All addresses and names in the images are examples.

**Using Default ID.** Home Off ends the current session. A new valid request from the charger can start a new session on the same cable immediately. Use the car’s own controls for a lasting charging schedule. [See what reached the endpoint](docs/INSTALL.md#diagnose-a-connection) in **Plugin Config → Checks → Connection history**.

## Try it without a charger

After installing the plugin, open **Plugins** and choose **Plugin Actions → Plugin Config → Start → Try the demo** on its card. Choose a sample state and try the meter display. Close the editor to finish without changing settings.

Before creating a charger profile, you can also choose **Stage demo outlet → Save to Homebridge**. Follow the child bridge instructions after saving to see **EV Charger Demo** in Apple Home. This virtual outlet has its own identity and opens no OCPP listener.

When you switch to Inspect or Manual, the bridge removes the saved demo outlet once the real listener starts. Keep the child paired. Add the real outlet to any scenes or automations you want to use. Demo automations never transfer to a physical charger.

Without Homebridge, open [demo/TeltoCharge.html](demo/TeltoCharge.html) locally from this source tree. Move the simulated clock from 12:59 AM to 1:00 AM and try Stop and Start. No software installation or login is required for this offline example.

<details>
<summary>See the interactive simulator</summary>

![Offline simulator showing the vehicle waiting with a session open](docs/images/preview.png)

[See the narrow charging view](docs/images/charging.png)
</details>

## Connect a real charger

**Unplug the vehicle first.** OCPP hands session management to the bridge. Even inspection denies charging authorization. Choose a time when you can interrupt charging, keep access to the original app and save a restorable backup. Record the original OCPP, authorization, current and load management settings. Leave your car schedule and electrical limits alone.

### 1 · Install on the bridge

Use **one backend** for the wallbox. An existing Homebridge server on the same local network can handle this directly. **Homebridge is the only supported host.** [HOOBS experiments](docs/HOOBS.md) are limited to the simulator.

Use Homebridge 2 for a new installation. The reference setup uses Homebridge 2.5.1 and Homebridge UI 5.30.2. Use Node 22.12 or later on the 22 line, Node 24 or Node 26. Existing Homebridge 1.11.4 installations can use Node 22.12+ on the 22 line or Node 24. See the [host dependency notice](SECURITY.md#host-versions).

The wizard needs a host with Unix file permissions, such as macOS or Linux. The UI and bridge must share one service account and storage directory. Creating credentials requires a local OpenSSL or LibreSSL executable.

Read the [installation and backup guide](docs/INSTALL.md#install-on-homebridge) first. In Homebridge UI, open **Plugins**, search for `homebridge-teltocharge` and check that its project link points to [eladhay/homebridge-teltocharge](https://github.com/eladhay/homebridge-teltocharge). Choose **Install**. A new installation waits for configuration. Try the demo before connecting a real station.

Sign in to Homebridge UI on the server itself or over trusted HTTPS. In **Plugins**, choose **Plugin Actions → Plugin Config** on the TeltoCharge card. Select **Start setup**. If you already created a charger profile, the editor opens **Checks** and preserves that profile. Keep the existing child bridge and its pairing.

### 2 · Choose the network and station

Select a stable **Bridge IPv4 address** on the same subnet as the charger. Prefer Ethernet for the bridge if available. Keep port **9443** unless it is occupied. Do not forward this port on your router. Enter an Apple Home name, a short case-sensitive charger identity of your choice and the serial from **Teltonika → Settings → Device Info**. Select **Review security**.

### 3 · Create the secure connection

In **Security**, check the address and identity. Confirm your backup and that the car is unplugged. **Create credentials** writes the private files immediately. The review screen saves the separate platform settings.

- Store the **40-character hexadecimal password** in a password manager now. It disappears when you save, close the editor or hide it permanently, and clears after five minutes. Homebridge retains a hash of the decoded bytes.
- Choose **Download PEM**. Transfer only the public root certificate to Files on the phone. If the download is blocked, save the complete public PEM text as a plain-text file with the `.pem` extension. Keep the server key on the bridge.
- Note the **Server certificate expires** date and set a reminder to [renew before it expires](#renew-the-server-certificate).
- Choose **Stage inspect settings**. On the review screen, tick **I saved the one-time password** if shown, then choose **Save to Homebridge**. Use one window and wait for **Homebridge settings verified**. The outer Save button stays disabled. Close the editor.
- For a new child, choose **Plugin Actions → Set Up Child Bridge**. Turn on **Use Child Bridge** for TeltoCharge. Keep Apple Home (HAP) enabled. Save and restart the parent once for discovery. This briefly interrupts other bridges. For an existing dedicated child, use **Restart Child Bridge**.
- Reopen **Plugin Config → Checks**. Confirm **Dedicated child bridge** shows **Configured** and **Secure listener** shows **Listening** before changing OCPP.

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

In **Access**, allow paired Apple Home users and automations to request Start and Stop if you want Home control. Card-free charging requires Home control and a separate opt-in. Anyone with physical access to the cable may then be able to charge, including after a power interruption.

Confirm the car is unplugged and approve applying your choices. Select **Apply and stage settings**, then **Save to Homebridge**. If the charger report is too old, wait in **Checks** for a fresh **Available** report before returning to **Access**. After **Homebridge settings verified**, close the editor and select **Restart Child Bridge**. Reopen **Checks** and verify the connection again.

**Security Level 2** protects the network connection. **Default ID mode 2** is a separate, persistent wallbox setting. Saving bridge permissions does not change the wallbox mode.

1. For card-free operation, open **Access** again and read the current mode. Record it. If it is already the intended value, leave it alone.
2. The supervised EVC121 pilot used **Default ID (2)**. From mode 0, first select **Set No authorization (1)**. From mode 1 select **Set Default ID (2)**. Review and authorize each step separately, only with a verified, unplugged **Available** connector.
3. Wait for readback in **Checks → Access**. Check the new mode and follow the Access instructions before a second change. An unclaimed request expires after five minutes or when the bridge restarts. Cancel it in Access, confirm the current mode and request a new change only if needed. A required reboot or uncertain result blocks further automatic authorization until [recovery](docs/INSTALL.md#recover-a-mode-change).
4. To reverse a change, use your own record from before setup. An upgraded profile may already have been changed before the guide first read it. Return to the intended value one step at a time. Verify the result before removing access. Turning off the plugin alone leaves the device setting in place.

### 7 · Pair and test in Apple Home

Open **Plugin Actions → Child Bridge Config** in Homebridge to see the dedicated child’s pairing QR code. In Apple Home tap **+ → Add Accessory**, scan the child QR and choose a room. Keep the code private. Skip this for an already paired child.

In Default ID mode the wallbox may ask for authorization before reporting a cable. The bridge can answer that request when the mode and idle connector reading are fresh. This can allow immediate charging. The outlet still waits for a session or a Charging report.

When immediate charging is acceptable, plug the vehicle in and watch the car app. A card-free session may open automatically. If no session is open and **Checks** shows **Start available**, tap On once. Check actual power in the car. When **Stop available** appears, tap Off once and verify power stops. A failed or delayed tap may still complete. Use the vehicle controls if Home cannot stop the session.

| Access | Pairing and first test |
| --- | --- |
| ![Separate wallbox authorization and bridge permissions](docs/images/setup-access.png) | ![Child bridge pairing and supervised Start and Stop instructions](docs/images/setup-home.png) |

## Live monitoring

**Plugin Config → Checks → Live monitoring** shows the latest readings for a confirmed session, including available phase values. On the EVC121, choose **Enable live monitoring** to request all six measurements every 15 seconds. The plugin first saves the original reporting settings, then checks the wallbox after each change. You can keep using your original Apple Home outlet throughout. After a reconnect, **Unverified** can appear while the bridge retries a timed-out meter check. The bridge reads the saved settings again without sending changes. A missing measurement appears as a dash. [Generic stations](docs/GENERIC.md) choose their own reporting interval.

<img src="docs/images/setup-monitor.png" width="660" alt="Live monitoring in Plugin Config showing sample power, cumulative energy, current drawn, current offered, voltage and temperature">

[Phone view in dark mode](docs/images/setup-monitor-mobile.png) · [Set up reporting, check readings or restore the original settings](docs/MONITORING.md)

| Where to look | What you can see |
| --- | --- |
| Existing HomeKit outlet (HAP) | Session On or Off. Clients can also show In Use. |
| Plugin Config | Power, cumulative imported energy, current drawn, available current, voltage and temperature as reported by the station. No Matter pairing required. |
| Optional Matter outlet | Session On or Off. Compatible controllers can read power and energy, plus voltage and current when the station reports them as single values. Per-phase values stay in Plugin Config. Each controller chooses what to display. |

An open session can draw **0 W**. Missing values are left blank or marked unavailable. Readings expire after 45 seconds. The cumulative register can include energy from many sessions. Check the car for battery percentage, charge target and range.

**One charger, one session.** The wallbox reports what is happening on its cable. Homebridge assigns the transaction number when it answers a Start report. Both HomeKit and Matter use that same record. The optional power display is independent. If the connection drops, the bridge asks the wallbox for fresh evidence. No command is replayed.

**Recovering on the same cable.** In Default ID mode, the bridge can check a charger-side pause after a confirmed Stop less than 48 hours ago. Look for **Start available** in Checks. **Off** alone only describes the latest verified state.

If the saved Stop has no record of the next declined Start, a single **On** asks for a new session. The wallbox may refuse. Only an exact match to a recorded refusal can let the bridge close that declined transaction first. Either path could start charging immediately. If the wallbox reconnects and repeatedly reports **Preparing**, the plugin may allow a separate Home request. It never resends your previous command. [Read the conditions and limits](docs/MONITORING.md#starting-again-without-unplugging).

Home reads the latest confirmed charger state while the bridge refreshes it in the background. A delayed heartbeat can briefly suspend commands. When the wallbox accepts **Off** and reports the matching remote end, Home can show **Off** for up to 90 seconds while a fresh connector report is pending. Look for **Home Stop confirmed** in Checks. The previous watts clear. Wait for **Start available** before tapping On again.

If Home says **No Response** or a switch changes during a disconnect, open **Checks** before tapping again. **Start was not confirmed** or **Stop was not confirmed** means that the result is still unknown. After a disconnect, **Recognized** means the same authenticated charger returned with its previously verified identity and matching credentials. The bridge still waits for fresh connector data. Older installations may need [registration on upgrade](docs/INSTALL.md#upgrade-a-previously-registered-charger). The bridge never retries a charging command on reconnect. Check the vehicle for actual power and use its controls if you need to stop. See [When the session is unclear](docs/MONITORING.md#when-the-session-is-unclear) and [connection diagnostics](docs/INSTALL.md#recover-a-session).

**Paused by the car** can appear with current still offered. Check **Power** and **Current drawn** to see what the car is taking. On a three-phase charger, look for L1, L2 and L3 under **Current drawn** and **Voltage**.

Before withdrawing Home control, downgrading or removing the plugin, follow the [recovery guide](docs/INSTALL.md#roll-back-or-remove). If you enabled live monitoring, the reporting settings persist on the charger even when Homebridge stops.

## Optional Matter outlet

In **Plugin Config → Home**, review and save **Matter outlet**. Enable Matter separately in **Child Bridge Config** on a supported Homebridge 2.5.1 or newer host. Keep HAP enabled. Use the Matter pairing code only if you want a second control. Adding both outlets to one home can create duplicate tiles. Check automations before anyone tries a command. The plugin shares one OCPP connection and one session between the outlets.

**You can check pairing without charging.** In a paused session, Apple Home showed **On · 0W** on the Matter tile and a **Power** row in accessory details. During charging the tile showed live kW. The original HomeKit outlet followed the same session. See the [setup guide](docs/MONITORING.md) for the separate pairing codes, how to check power and how to keep just one tile in Home View.

## Renew the server certificate

**Renew before the date shown in Plugin Config → Security.** The wizard issues a server certificate for **365 days**. The date is in UTC. Updating the plugin leaves that date unchanged. If the certificate expires, the charger may fail to reconnect.

The TeltoCharge child logs a warning **28 days, 14 days, 7 days and 1 day** before expiry and again at expiry. If the listener starts or wakes during that window, it logs one reminder for the deadlines it missed. Renewal is manual.

When charging has stopped and the car is unplugged, back up the bridge and keep the current password and public root. Choose **Security → Replace or renew credentials**. Save the new password and PEM, restart the TeltoCharge child and update both on the charger. Follow the steps for [TeltoCharge renewal and rollback](docs/INSTALL.md#renew-the-server-certificate) or [generic credentials and password format](docs/GENERIC.md#change-the-password-format). For certificates issued outside the wizard, contact the original issuer or administrator.

## What the outlet means

| Charger report | On | In Use |
| --- | --- | --- |
| Available or preparing without a session | No | No |
| Session open, vehicle waiting, paused or at its charge limit | Yes | No |
| Charging | Yes | Yes |
| Paused without a confirmed session | Off, or unknown if the session is uncertain | No |
| Disconnected, stale or faulted | Unknown | Unknown |

**On** indicates an open session or a fresh Charging report. **In Use** follows the charger’s status. Its visibility depends on the Home client. Neither characteristic measures kW or battery percentage. Home may briefly retain the last reading. Off requests an end to an identified session, including one waiting for a scheduled charge.

**Why is Home still On after a full charge?** The car can reach its target and stop drawing power while the wallbox keeps the session open. In that case the station can report `SuspendedEV`. Home shows **On** and **In Use** is **No**. The same report can occur while waiting for the car’s timer. Check the car for the reason. Leave the session open if you want the car to be able to resume. To end it while plugged in, tap **Off** once and check the result in the car.

## Will the car charge if Homebridge is down?

**Do not count on offline charging.** Apple Home loses control while the child bridge is down. Two supervised tests on preview.25 showed why the timing matters.

- **Already charging.** After a short child restart, fresh connector and meter reports matched the original session. The driver deliberately tapped Off in Home and charging stopped. Continuous power during the restart was not verified.
- **Plugged in while offline.** The wallbox asked for authorization. The driver saw charging after the bridge returned, but Home had no confirmed session to stop. **Keep the vehicle’s Stop control available.**

After reconnecting, open **Checks**. Look for **Session recovered** and check **Stop available** separately. If you see **Request pending**, check the car before taking another action. The bridge never replays a command. [Recover a session](docs/INSTALL.md#recover-a-session).

**Checks → Offline authorization settings** shows five read-only settings. An Enabled value cannot predict a successful offline start. [Read the outage checklist](docs/INSTALL.md#check-charging-without-the-bridge).

## Reading the logs

Check **Plugin Config → Checks** for current status. Normal logs show session results, connection problems and certificate reminders. Repeated warnings are grouped. Use Homebridge debug logging for protocol details. [How to read the child log](docs/INSTALL.md#read-the-child-log).

## What has been tested

The 0.3.0 test suite includes synthetic OCPP clients with different authorization, ordering and reconnect behavior. The tests include refusing optional reads, lost command replies and replay protection. Each EVC121 observation below applies to the named build and hardware.

| Configuration | Evidence | Limits |
| --- | --- | --- |
| EVC121 and Homebridge 2.6.0 · 0.3.5-preview.9 | The bridge recovered the same paused transaction after a restart and a later connection timeout. Matter Stop and Start worked under load. With the car unplugged, Home returned to Off without a new transaction. | Control can pause while the station confirms its state. Home was sampled periodically, so brief display changes may have gone unobserved. |
| EVC121 and Homebridge 2.6.0 · 0.3.4-preview.1 | With the car unplugged, a Matter On tap returned to Off without a No Response error. The connector stayed Available and no session opened. | One live tap. Home briefly displayed On. The delay can vary by controller. |
| EVC121 and Homebridge 2.5.1 · 0.3.0-preview.1 | The existing Matter child recovered its paused session and Stop availability after an upgrade from 0.2.2. All six measurements returned. Apple Home showed On at 0 W after reopening. | No Start or Stop was sent. This used the TeltoCharge profile. The generic profile has simulator coverage only. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.2-preview.14 | The paired Matter child restarted and recovered the open session on the same cable. Home ended it, opened two more sessions with distinct IDs and ended both. The tile showed On before the first 0 W reading arrived. | The vehicle was waiting. This verified session control at zero power. The station supplied the next status quickly after Stop. Longer delays after Stop were tested in simulation. |
| Same build and hardware · overnight reconnects | After the wallbox declined all three status requests and a meter request, its regular meter reports restored the same session and Stop without unplugging. On one connection, the wallbox went about an hour without a connector status report. | The meter reported 0 W. Home could still show On while Stop was unavailable. No overnight commands were sent. [Check whether Stop is available](docs/MONITORING.md#when-the-wallbox-resumes-a-session). |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.2-preview.13 | A previously paired Matter child recovered the session from recurring meter reports and a dated pause on the same cable. The station sent no new Boot, authorization or Start on reconnect. Home ended the recovered session, opened another and showed On while the vehicle waited at 0 W. | A second confirmed end timed out in Home. A usable connector report came 57 seconds later. This led to a separate fix for delayed status. |
| Encrypted loopback · 0.2.2-preview.9 | A returning station refused all three status requests and a meter request. The bridge waited, received a heartbeat and verified reporting settings. Both Home APIs stayed unavailable until a fresh pause and matching samples allowed recovery. | Simulated reports and controls. No proof that a silent wallbox will resume reporting. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.2-preview.8 | The station reconnected without another startup message. It confirmed Default ID but rejected all three status requests and the meter request. The Matter subscription returned. | Home still showed No Response. No fresh connector report or verified control. [How to interpret Checks](docs/INSTALL.md#connected-without-a-connector-report). |
| Encrypted loopback · 0.2.2-preview.5 | A simulated wallbox returned without a new startup report, including after two disconnects. A matching end cleared the saved session. Fresh status allowed a separate Home request. | A physical same-cable recovery on this version remains unverified. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.2-preview.2 | The paired Matter outlet opened a session and ended it at 0 W. A subsequent disconnect left the bridge waiting for identification while the wallbox sent an end report. | A single successful cycle did not establish recovery. The old log did not capture whether the end matched. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.2-preview.1 | Home showed Off during a verified pause. The station rejected a single Home Start. After an OCPP reconnect it reported Preparing and the earlier reference still blocked Start. | No fresh session or Stop was confirmed. The station gave no reason for rejection. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.1-preview.13 | On a Matter-only child with Default ID enabled, a fresh plug-in started charging without a card or a Home command. The wallbox and Apple Home agreed on 10.03 kW. During a separate charge the car kept charging through a connection loss and the bridge recovered the original session. | Home briefly showed No Response. It recovered without another tap. This test does not establish offline authorization or scheduled wake. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.1 previews | The driver started and stopped a real charge through the Matter-only outlet on preview 10. Preview 11 retained the paired outlet across a child restart and reported Available after unplugging. | The restart had no early authorization burst. A scheduled wake and overnight stability still need independent tests. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · 0.2.0-preview.1 | Recovered a paused session on the original paired HomeKit outlet. The wallbox confirmed both settings and Plugin Config showed all six measurements, including per-phase current and voltage. | One three-phase station. Reporting varies by firmware and session. |
| Apple Home on iPhone · 0.2.0-preview.1 | Paired Matter alongside HomeKit. Off ended a paused session. On started a new charge. Both tiles followed the session. The Matter tile showed live kW and returned to 0 W when the vehicle paused. | One household. Display of cumulative energy in Apple Home remains unverified. |
| 0.2.0 preview · simulated charger | Tested readback, restore, stale samples and a commissioned software Matter controller. Switching to per-phase reports cleared previous single current and voltage values. | Isolated software controller with memory-only storage. Controller apps choose which values to show. |
| Homebridge 2.5.1 and Homebridge UI 5.30.2 · 0.1.0 lab | Installed the packaged plugin via a local test registry. A simulated charger and a paired test controller exercised upgrade, restart, session recovery, Stop and rollback. | Local test clients only. The supervised wallbox tests below used earlier builds. |
| Simulated station · preview.26 | With Default ID verified, a new request after Available → SuspendedEV opened a session even when the station skipped Preparing after a previous Stop. | Lab only. No wallbox validation of this change or offline authorization. |
| EVC121 firmware 1.16.6 and Homebridge 2.5.1 · preview.25 | After an outage, the first online plug-in went straight to SuspendedEV and was declined. The next reported Preparing and started charging without a card or Home Start. | Default ID, car timer off. [Existing and new sessions behaved differently during outages](#will-the-car-charge-if-homebridge-is-down). |
| Same station and Homebridge · preview.22 and preview.24 | On preview.22, Home started, stopped and restarted charging on the same cable. On preview.24, an online plug-in started charging without a card and Home Stop worked. | An offline plug-in on preview.24 prompted for authorization. Charging followed reconnection without a confirmed Home session. |
| EVC121 firmware 1.16.6 · 0.1.0-preview.8 | The driver verified power, Stop and restart from paired Home using Default ID. | Cable already attached and car timer disabled. Mode 1 showed car-initiated charging but refused remote Start and gave no usable session ID in that trial. |
| Local OCPP and Homebridge tests · preview.21 | A TLS simulator sent an insertion request after two connector reports with the same time. A later Preparing confirmed one session. Correcting a setup typo twice preserved one cached outlet and rejected the original serial. | Controlled clocks, simulated station and restored Homebridge accessory. No actual plug-in. |
| Homebridge 2.5.1 · preview.19 | A test HomeKit controller paired with a temporary child over loopback. Tests covered a saved demo, an idle upgrade, Start, Stop, session recovery, restart and rollback with a simulated TLS station. | The test disabled discovery. Apple Home pairing and a live upgrade of this build remain untested. |
| Homebridge UI 5.30.2 and Homebridge 2.5.1 · preview.20 | Two paired test children shared one temporary parent. The second child kept responding and retained its newer settings during a [TeltoCharge upgrade and rollback](docs/INSTALL.md#keep-the-original-pairing). | Direct HomeKit IP clients and the UI’s child control service. No household data or live charger. |
| Homebridge 1.11.4 · preview.20 lab | Standard Homebridge libraries on Node 22 and 24, including the HomeKit write path and simulated OCPP. | No physical pairing or wallbox. See the [host dependency notice](SECURITY.md#host-versions). |
| Homebridge UI 5.30.2 · preview.20 | Signed in and completed all seven steps through local HTTP, WebSockets and the plugin worker, including certificate creation, two saves and reopening. | Isolated Homebridge UI controllers with a sample account, network interface and station reports. No live service restart. |
| HOOBS 5.1.8 and 5.1.17 test channel · unsupported | [Lab notes](docs/HOOBS.md) cover extracted components, simulated settings, [upgrade checks](docs/HOOBS.md#verify-the-installation) and [backup risks](docs/HOOBS.md#protect-backups-and-restores). | Unsupported. No managed hub, native Matter or live charging test. |

Scheduled wake and physical power loss remain untested. This is an independent implementation of part of OCPP 1.6J. It is unaffiliated with Teltonika, Apple, Homebridge and HOOBS.

[Teltonika EVC1 firmware notes](https://wiki.teltonika-energy.com/view/Firmware) · [Default ID](https://wiki.teltonika-energy.com/view/Release_note_v1.10.7) · [OCPP security](https://openchargealliance.org/ocpp-info-whitepapers/ocpp-1-6-security-whitepaper-4th-edition/)

## Support development

If TeltoCharge is useful to you, you can support its development through [PayPal](https://paypal.me/eladhay), [GitHub Sponsors](https://github.com/sponsors/eladhay), or [Ko-fi](https://ko-fi.com/eladhay). Contributions are optional.

## License

Copyright © 2026 [Elad Hayun (eladhay)](https://github.com/eladhay). Released under the [MIT License](LICENSE). Bundled dependencies retain their own license notices.
