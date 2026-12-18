# TeltoCharge for Homebridge

[![Verify](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml/badge.svg)](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml)

Check charging status and request a session start or stop from one Apple Home accessory. On supported firmware, [native plug and charge](docs/INSTALL.md#native-plug-and-charge) lets a driver plug in without a card or a Home tap. The car keeps its own schedule and battery target. No XPENG account, Bluetooth adapter or separate HOOBS box is required by the plugin.

**Private preview · 0.1.0-preview.8** · One Teltonika EVC121 wallbox · Target host is Homebridge on a Mac mini.

**Live result on EVC121 firmware 1.16.6** · A paired Apple Home tap started a real charge in [Default ID mode 2](docs/INSTALL.md#supervised-default-id-trial). A second tap stopped it. The driver verified both results in the car app. No NFC card was needed. The test began with the cable already connected and the vehicle schedule disabled. The offline demo needs no changes to the real charger.

## Try it in a browser

1. On GitHub, choose **Code → Download ZIP** and unpack it. Open [demo/TeltoCharge.html](demo/TeltoCharge.html) locally. It needs no server, credentials or build.
2. At **12:59 AM** the virtual car has an open session and is waiting. Select **1:00 AM**. The car starts drawing power in this example. The Home command counter remains at zero.
3. Select **Stop session**, then **Start session**. Try this while the car is waiting too. A session can be open while the car declines power.
4. Select **Offline** or **Charger fault**. The demo shows unknown readings and blocks control. Each example models a selected state. Selecting a new scenario after a disconnect can create a fresh simulated session.

![Offline TeltoCharge demo with an open session and the car waiting](docs/images/preview.png)

[See the charging example on a narrow screen](docs/images/charging.png) · [Mac setup and rollback](docs/INSTALL.md) · [Development](DEVELOPMENT.md) · [Security](SECURITY.md)

## What the switch means

The plugin exposes a standard HomeKit outlet. Turning it on requests a wallbox session. Turning it off requests an end to the identified transaction. The switch does not control mains power or change the car’s charging schedule.

| Example | On | Outlet in use |
| --- | --- | --- |
| Cable unplugged or ready without a session | No | No |
| Station paused, no locally confirmed session | No | No |
| Session open, car or station has paused | Yes | No |
| Wallbox reports charging | Yes | Yes |
| Fault, disconnected or stale data | Fresh read fails | Fresh read fails |

**In use** follows a fresh connector `Charging` report. It cannot establish the battery percentage or measured power. HomeKit can retain a previous value on screen until the next read. Check the car when a command is uncertain. We still need to verify where the Home app displays the second reading.

An idle tile can mean the car is plugged in and waiting. An unmatched paused report cannot authorize Stop. Live commands require an authenticated Apple Home connection, including on Homebridge hosts with insecure accessory access enabled. Use the Home app to test the switch.

## How it connects

The wallbox initiates a secure OCPP 1.6J WebSocket connection over the local network to the Homebridge plugin. The plugin starts with its bridge and does not need a separate service. Keeping the listener disabled is the default. The simulated accessory has its own identity so its automations cannot control a real station.

| Mode | Effect |
| --- | --- |
| `off` | No listener. Previously cached controls are disabled. |
| `demo` | A virtual **EV Charger Demo** in Homebridge. No listener or hardware. |
| `inspect` | An authenticated listener for setup while unplugged. It **denies** charging authorizations and rejects Home writes. |
| `manual` | Explicitly enabled Home control. Use a paired Home request, permitted local tags, or the separately enabled native mode described below. |

The plugin sends no automatic Start on connection, scheduling, power loss or recovery. It never writes charging profiles, firmware, current limits or device schedules. A separate one-use permit can change the charger’s native plug-in permission. See [native setup](docs/INSTALL.md#native-plug-and-charge). It can respond to an explicitly permitted local tag without a Home tap. Whether existing automatic charging can be preserved with OCPP enabled depends on the wallbox configuration and must be tested.

## Evidence and limitations

- In native mode 1, Home correctly displayed a car-initiated charge, but the charger returned `NotSupported` for remote Start in both `Preparing` and `Finishing`. The bridge received no transaction ID for Stop in that test.
- In mode 2 the wallbox accepted a paired Start. The bridge answered the authorization automatically and received a matching transaction. The wallbox reported `SuspendedEV`, then `Charging` four seconds after the tap. A paired Stop closed that transaction and returned the outlet to Off in about one second. A separate paused session had On true and In Use false.
- These results cover the supervised, already-connected car. Automatic operation on a new cable insertion, a vehicle timer, loss of power and bridge downtime still need independent checks.
- Automated checks use real Homebridge libraries, a simulated charge point, a temporary TLS endpoint on loopback and an offline installation of the packed module. See [the workflow](https://github.com/eladhay/homebridge-teltocharge/actions/workflows/verify.yml) and [test instructions](DEVELOPMENT.md).
- A command acknowledgement alone cannot confirm the session. A timeout returns an error to Home. An accepted request may still complete later. No command is replayed automatically.
- A matching `NotSupported` or `NotImplemented` reply without a conflicting transaction fails the write while retaining fresh readings. Home can briefly show an error. Duplicate Start taps are suppressed until a fresh Available report or an observed new session. An unsupported Stop is suppressed for that transaction. These guards live in the child process.
- A reconnect discards the transaction ID. If the wallbox then reports charging, the plugin can report that state but cannot stop the session without a verified transaction. Use the car’s controls. Session recovery across process restarts is outside this preview.
- The physical test used OCPP security Level 2 and a local TLS chain. This project implements a limited OCPP subset and has no vendor, Homebridge or HOOBS certification.

[Teltonika product families](https://wiki.teltonika-energy.com/view/TeltoCharge_product_codes) · [TeltoCharge connectivity](https://wiki.teltonika-energy.com/view/22_kW_TeltoCharge_Functionalities) · [EVC1 firmware notes](https://wiki.teltonika-energy.com/view/Firmware) · [OCPP security](https://openchargealliance.org/ocpp-info-whitepapers/ocpp-1-6-security-whitepaper-4th-edition/)
