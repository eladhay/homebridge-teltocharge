# Generic OCPP 1.6J · experimental

Use this guide for a **new, single-connector station** in version 0.3.2. Only simulated chargers have exercised this profile. A manufacturer’s OCPP logo alone cannot establish compatibility. The EVC121 has its own [setup guide](../README.md#connect-a-real-charger).

Existing TeltoCharge owners can upgrade without rerunning setup. The plugin keeps the current profile, outlet and child bridge. It never selects another profile from a charger’s messages. The generic option appears only before creating credentials.

[Five questions](#will-my-charger-work) · [Europe](#europe) · [United States](#united-states) · [China](#china) · [Setup](#1--create-the-profile) · [Status and recovery](#read-status-and-power) · [Password format](#change-the-password-format)

## Will my charger work?

In a **new** setup, choose **Bridge → Generic OCPP 1.6J · Experimental**. Keep the original charger settings in place. You can answer five questions using the charger manual or installer app. The questions cover the connector, server, authentication, station reports and remote control. Use **Not sure** when a detail is missing.

**Question 3 · Secure sign-in.** Confirm the charger can trust your private root certificate, validate the server's private IPv4 address over WSS and use the charge point identity as its HTTP Basic username. Then check how the firmware handles the password. Both formats use the **same 40 characters** in the charger’s settings. Enter them exactly as shown.

| Answer | When to choose it |
| --- | --- |
| **Yes · Text** | The charger uses all 40 literal characters as its HTTP Basic password. |
| **Yes · Hex** | The charger decodes those 40 hex characters into a 20-byte HTTP Basic password. Let the charger do the decoding. |
| **No** | The charger cannot meet one of the secure connection requirements. |
| **Not sure** | The manual only says “password”, or you cannot confirm certificate, address or sign-in support. Check before changing the backend. |

<img src="images/setup-generic-format.png" width="510" alt="Question 3 with Text, Hex, No and Not sure as the secure sign-in options">

| Result | What to do |
| --- | --- |
| **Looks compatible** | You selected **Text** or **Hex** and answered **Yes** to the other four questions. Continue to setup if you want to inspect a real connection. The result alone cannot verify a model, start a session or grant Home access. |
| **Needs verification** | Check each **Not sure** answer against the manual or local diagnostics. Leave the charger on its original backend while you check. |
| **Currently unsupported** | Any **No** takes priority over **Not sure**. Follow the explanation for the missing requirement. Keep your normal charging setup and certificate checks intact. |

Choose **Edit answers** to correct a response. The quiz runs in the editor without contacting the charger or saving a configuration. Only the password format carries over when you create credentials. Use **Checks** to see what a connected station actually reported. A supervised Start and Stop test is still needed to verify control.

| Questions | Result before setup |
| --- | --- |
| ![First question in the generic compatibility wizard](images/setup-generic-wizard.png) | ![Looks compatible with next steps for inspecting a charger](images/setup-generic-result.png) |

## Check compatibility first

Confirm each requirement with the installer guide or local diagnostics before replacing a backend.

| Requirement | What to check |
| --- | --- |
| One station | One AC connector numbered **1**. No second socket, load controller acting as multiple stations, roaming service or fleet. |
| Network | A custom OCPP 1.6 JSON WebSocket URL using only `ocpp1.6` and no `Origin` header. Keep Homebridge awake at a stable private IPv4 address on the same trusted subnet. Reserve its address on the router and keep the port private. |
| Authentication | WSS with the supplied local root, server IP verification and HTTP Basic using the [selected password format](#will-my-charger-work). |
| First connection | A `BootNotification` including the exact `chargePointVendor`, `chargePointModel` and serial. The plugin uses `chargePointSerialNumber` when present, otherwise `chargeBoxSerialNumber`. Confirm these labels in local diagnostics. Keep both device clocks accurate. |
| Connector reports | Fresh `StatusNotification` messages for connector 1, including **Available** while unplugged and **Preparing** before a new Home Start. After reconnecting without a new Boot, send dated status reports. Chargers that ignore refresh requests or send only undated status changes can become unavailable. |
| Home control | Remote Start and Stop, the original Home request’s tag in `StartTransaction`, and the matching transaction number in `StopTransaction`. The car must have its own way to stop charging. |
| Optional power | `MeterValues` for connector 1 with the current transaction ID, supported measurements, units and sample times. The outlet can operate without power readings. |

**Stop after a connection loss.** A station can pass the initial checks yet lack the [reports needed to recover Stop](#read-status-and-power). Keep an independent way to stop charging in the vehicle.

Chargers restricted to a cloud service, plain `ws://`, DNS-only certificates, client certificates or OCPP 2.x are outside this profile. There is no automatic fallback. Keep certificate verification enabled.

**Plan a way back.** Changing backends can disable app features, billing or the normal authorization process. This profile accepts only Home-initiated sessions. It does not provide tap-card, automatic plug-in, public charging or offline authorization. A charger may separately apply its own offline policy. Keep the original backend details and a working backup. Avoid switching a charger that other people depend on.

## Charger examples

Check the region, product code, firmware and operator permissions on your own station. Only the [TeltoCharge EVC121](../README.md#what-has-been-tested) has hardware evidence, using its dedicated profile. The examples below combine published documentation and simulator checks. Where a boot report is linked, the simulator used its vendor and model fields with a test identity and a compatible connection. That checks label matching only.

### Europe

| Charger | What the evidence means for setup |
| --- | --- |
| Wallbox Pulsar Max PLP4 | [Firmware 6.11.13](https://support.wallbox.com/en/rn/release-of-27th-october-2025/) added root certificate import for security profile 2. Check the [setup guide](https://support.wallbox.com/en/knowledge-base/ocpp-activation-and-setup-guide/), private IP validation and password format. A [6.11.19 boot report](https://github.com/evcc-io/evcc/discussions/26186) used `Wall Box Chargers` and `PLP4-M-2-4`. Using “Pulsar Max” instead failed the simulated identity check. |
| Zaptec Go EU | Check [native OCPP access and firmware](https://docs.zaptec.com/docs/zaptec-go-ocpp16j-configuration-guide) (2.4.2.4+). The native model is `Zaptec Go OCPP`. Cloud mode reports `Zaptec Go`. For native mode, use the uppercase serial as identity and end the server URL at `/ocpp`. Zaptec appends the slash and uppercase serial. [UseAuthorizationKeyWithoutDecoding](https://docs.zaptec.com/docs/ocpp16j-non-standard-implementation-guidelines-on-zaptec-go) set to true means **Text**, false means **Hex**. Confirm the setting, private root and IP support before connecting. |
| [go-e Charger Gemini 2.0](https://go-e.com/en/products/go-e-charger-gemini-2-0) | The [vendor API](https://github.com/goecharger/go-eCharger-API-v2/blob/main/ocpp-en.md) exposes a URL and certificate settings. Verify HTTP Basic credentials and private IP validation on this firmware. Leave server verification on. |
| Easee Direct OCPP | The [home guide](https://developer.easee.com/docs/direct-ocpp) and [operator rules](https://developer.easee.com/docs/ocpp-commissioning-api) require a domain name for WSS. The plugin issues a certificate for a private IP address only. This setup is currently unsupported. |

### United States

| Charger | What the evidence means for setup |
| --- | --- |
| Wallbox Pulsar Plus e PUP2 | [Firmware 6.11.16](https://support.wallbox.com/na/rn/release-of-25th-nov-2025/) added root installation. Verify the [US setup options](https://support.wallbox.com/na/knowledge-base/ocpp-activation-and-setup-guide/), private IP validation, password format and your own boot labels. |
| Wallbox Pulsar Plus PUP1 | The [PUP1 manual](https://support.wallbox.com/wp-content/uploads/ht_kb/2025/10/20250828_MASTER_PUP1_NA_V3.pdf#page=7) lists OCPP 1.6J. A [6.8.12 boot report](https://github.com/lbbrhzn/ocpp/issues/1756) used `Wall Box Chargers` and `PUP1-U-1-6`. Confirm root import separately for PUP1. |
| Grizzl-E Smart | [Third-party access](https://grizzl-e.com/ocpp-access) may need a license. A [boot report](https://github.com/lbbrhzn/ocpp/issues/1426) used `UnitedChargers` and `Grizzl-E Smart`. Confirm WSS, root import and HTTP Basic. A plain WS setup is unsupported. |
| Tesla Universal Wall Connector | The [OCA report for 24.36.3, pp. 2–5](https://openchargealliance.org/wp-content/uploads/2024/10/Certificate_OCA.0016.0900.CS_Tesla.pdf#page=5) covers a subset of OCPP 1.6, leaves Remote Trigger untested and describes a connector 0 meter setting. Verify local WSS, HTTP Basic and actual connector 1 reports before relying on power or Stop recovery. |
| ChargePoint Home Flex | The [owner settings](https://www.chargepoint.com/home-charging/home-flex/resource/features-settings) cover Wi-Fi and app features. [Charge HQ](https://chargehq.net/ev-chargers/chargepoint-home-flex) reports no OCPP support. Leave the existing service in place unless a custom local backend is documented for your Home Flex. |

### China

The following domestic models lack a confirmed path to this listener in the cited material. Choose **Not sure** if local support is undocumented. Choose **No** for a confirmed cloud-only or cellular-only setup. Overseas variants may differ.

| Charger | Detail to verify |
| --- | --- |
| [Autel MaxiCharger AC 7 kW](https://autelenergy.cn/ac-charging-station/) | The Chinese specification lists Wi-Fi, Ethernet and Autel’s own OCPP-based protocol. Check for a configurable standard OCPP 1.6J backend with private WSS and HTTP Basic. |
| [Huawei Home Charger](https://digitalpower.huawei.com/cn/smart-charging-network/home-charging) and [StarCharge Xingyue 星跃 7 kW](https://cn.starcharge.com/Public/Uploads/uploadfile/files/20261014/xingyue7kW-13.pdf#page=2) | The guides describe 4G and app control. Check whether the exact unit can join your LAN and use a custom server. |
| [NIO Power Home 7 kW](https://ph-help.nio.com/) | The guide describes a phone connecting directly to the station over Wi-Fi. Confirm that the station itself can join your home network and connect to a local WSS endpoint. |

## 1 · Create the profile

1. Use a separate test installation with version 0.3.2, an authenticated Homebridge UI and a [verified backup](INSTALL.md#prepare-a-backup). Keep the car unplugged. Leave vehicle schedules, current limits and load management unchanged.
2. Open **Plugins → TeltoCharge – OCPP EV Charger → Plugin Config → Start setup**. In **Bridge**, choose **Generic OCPP 1.6J · Experimental**. Complete the [compatibility questions](#will-my-charger-work) and select **Continue to setup** if the requirements match. If the editor opens an existing station, keep it intact. Do not change its private files to select another profile.
3. Select the private address and port. Enter vendor and model exactly as sent at boot, including case and internal spaces. Each takes 1–20 printable ASCII characters with no leading or trailing spaces. The charge point identity and serial each take 1–25 letters, digits, hyphens or underscores. The identity is also the HTTP Basic username.
4. Choose **Review security**. Confirm the password format chosen in question 3. Read the inspection warning and the separate experimental consent. Creating credentials writes private files immediately. Save the password privately, download the public PEM and save **Inspect** to Homebridge. Follow the editor’s instructions to start the [dedicated child bridge](INSTALL.md#configure-the-child-bridge).

<img src="images/setup-generic.png" width="510" alt="Homebridge setup with the experimental profile selected and sample vendor and model">

## 2 · Inspect the connection

Wait for **Checks** to show a listening endpoint. In **OCPP**, check the full URL. The final path must include the identity exactly once. For example, all three setups below should produce `/ocpp/Garage01`. Use your own address, port and identity.

| What the charger adds | URL to enter |
| --- | --- |
| Nothing | `wss://192.168.42.15:9443/ocpp/Garage01` |
| The identity `Garage01` | `wss://192.168.42.15:9443/ocpp/` |
| A slash and the identity `/Garage01` | `wss://192.168.42.15:9443/ocpp` |

Install only the public root on the station. Paste **all 40 characters** exactly once in either format. The charger handles any decoding. The plugin accepts only the saved format. Keep the private key on the Homebridge server.

In **Checks**, verify the connection, recognized station and connector separately. A connected WebSocket proves neither identity nor readiness. Keep the vehicle unplugged during inspection. The bridge will decline charging requests. If a required identifier is missing, stop here and restore the previous backend. If you made a typo, use **Bridge → Correct station details** when available. Correct only the same station.

If the secure connection fails, check the station's handshake options with its installer. The endpoint requires TLS 1.2 or later, the exact path `/ocpp/<identity>`, a single HTTP Basic authorization header, only `ocpp1.6` as the WebSocket subprotocol and no `Origin` header. A station that always sends an Origin or multiple subprotocols cannot connect to this profile. Keep certificate verification enabled.

During inspection, the bridge asks for a new status every 10 seconds while the station continues reporting **Available**. If the station stops reporting, the bridge slows down. Acknowledging a request does not refresh the connector.

## 3 · Grant Home control

1. Wait for a fresh **Available** report for connector 1. It must be at most 15 seconds old when you apply permissions. Under **Access**, approve Home control separately, then apply and save the matching settings. Restart only the dedicated child. Verify the saved profile and the listener again.
2. Follow **Home** for pairing. HomeKit and optional [Matter](MONITORING.md#add-the-optional-matter-outlet) share one charger and one transaction. Review existing automations before enabling control. Either paired controller can operate the same outlet.
3. For a supervised test with compatible equipment, check the vehicle can take a charge. Once plugged in, wait for **Start available** before requesting On once. Check the car for actual power. When Stop is available, request Off once and verify power stops in the vehicle. If control is uncertain, use the vehicle’s own Stop. Do not repeat an unconfirmed command.

## Read status and power

| Connection guide | Passive live monitor |
| --- | --- |
| ![Example full WSS URL and Basic username on a narrow screen](images/setup-generic-connection.png) | ![Dark mode example with two received readings and four missing measurements](images/setup-generic-monitor.png) |

These screenshots use sample data. **On** can mean a session open at **0 W**. A blank measurement means unavailable. Supported samples expire after **45 seconds** and clear on disconnect or a session change. A charger reporting once a minute can leave a gap of about 15 seconds between displayed readings. **Checks → Live monitoring** works without Matter. Compatible Matter controllers can also show power.

**Recovery after a disconnect.** A registered station can reconnect without another `BootNotification`. Restoring Stop requires a fresh, dated active status on connector 1 and a fresh supported meter sample for that connector with the same transaction ID. In simulation, station-wide samples (connector 0) provided no outlet watts and could not restore Stop. A matching connector 1 sample restored both after fresh active status. Check **Stop available** and use the car’s own Stop if control is uncertain.

The plugin may request an updated status, heartbeat or meter report through standard `TriggerMessage`. It never sets a sampling interval, changes authorization settings, resets the station or sets charging profiles in generic mode. Optional replies alone cannot establish a session. A lost connection never queues another Home command.

## Change the password format

Existing generic profiles without a saved format continue to use **Text**. The EVC121 keeps its own credential handling. New generic profiles save the chosen format when credentials are created. To change it later, replace credentials only after confirming the charger’s requirements.

1. End any session, confirm zero power, unplug and pause automations. [Back up the bridge and private storage](INSTALL.md#prepare-a-backup). Keep the old password, public root and format available privately.
2. In **Security → Replace or renew credentials**, select the required format. Replacement immediately writes a new password and certificates. Save the new password and public root. Restart only the dedicated child, update the station with the matching root and password and verify identity and a fresh **Available** report in **Checks**.
3. If you need to roll back and the previous credentials are still valid, choose **Restore previous set** before another replacement. It restores the previous format too. Restart the child, restore the previous root and password on the station and check the connection again. Only one previous set is kept.

## Leave the generic profile

Stop any charging independently and verify zero power before disconnecting normally. Restore the original backend and verify the charger’s usual authorization behavior. Restore the previous plugin and its matching private storage and Homebridge backup together. A version predating the generic profile cannot interpret its settings. Never point an older listener at a generic profile or mix journals between stations. See [rollback and removal](INSTALL.md#roll-back-or-remove).

When reporting a problem, include software versions, the status sequence, connector number, approximate timings and which optional requests the station supported. Keep credentials, serials, pairing codes, full URLs, private files and raw OCPP payloads out of reports.
