# Live monitoring and the Matter outlet

Both options are off by default and use the existing secure OCPP connection. Keep your Apple Home (HAP) pairing.

- Choose **Live monitoring** for six readings in Plugin Config.
- Choose **Matter outlet** for Start and Stop through a paired Matter controller.
- Enable both to share readings with compatible controllers.

## Before you start

[Back up your setup](INSTALL.md#prepare-a-backup). Install the plugin for one EVC121 on a [dedicated child bridge](INSTALL.md#configure-the-child-bridge). Keep the car idle and unplugged for installation, access changes, restarts and pairing.

Use an authenticated Homebridge UI over HTTPS or locally on the bridge. Keep passwords, pairing codes and backups private. Keep the bridge on your trusted network without port forwarding.

Open **Plugins → TeltoCharge → Plugin Actions → Plugin Config**. Both options require Home control under **Access → Bridge permissions**. This lets paired users and automations request real charging. Card-free access is optional. In **Checks**, verify the Level 2 connection and charger identity.

## Enable live monitoring

You can change reporting while idle or during a confirmed session, including a pause. Wait for a recent connector report and resolve pending commands first. The plugin sends no Start, Stop, authorization or current limit commands for monitoring.

1. Open **Checks → Live monitoring**. Viewing or refreshing the page leaves settings unchanged.
2. Expand **Reporting settings**, approve all six readings every 15 seconds and choose **Enable live monitoring** once. This queues the request immediately without a separate save or restart.
3. Wait for the charger to confirm the new settings. An unclaimed request expires after 30 seconds. Actual readings depend on the charger and session.

The plugin saves the original measurement list and interval privately for this charger. It reads both settings back after each change and rechecks them on reconnect without reapplying them. [Teltonika’s OCPP guide](https://wiki.teltonika-energy.com/view/OCPP_1.6_JSON_guide) lists `MeterValuesSampledData` and `MeterValueSampleInterval`.

## Read the meter

If a reconnect check times out, the bridge can retry the two settings together after 5, 15 and 45 seconds, measured from each timeout. A busy or uncertain connection can delay the next read. These checks require an existing, completed opt-in for the same charger. A pending restore takes priority. The bridge never repeats a settings write. **Unverified** tells you whether a check is waiting or the attempts have ended. The bridge needs a successful check and a fresh sample for the current session before it can display watts.

The page updates every five seconds. It accepts readings only for the confirmed session on connector 1. **No readings** is normal while idle.

| Reading | Meaning |
| --- | --- |
| Power | Power drawn at the sample time, in W or kW. |
| Energy register | Cumulative imported energy in Wh or kWh. The total can span many sessions. |
| Current drawn | Current the car draws, in A. |
| Current offered | Current available to the car, in A. The car may draw less. |
| Voltage | Reported voltage in V. |
| Temperature | Charger-reported temperature in °C. The sensor location can vary. |

Phase labels such as L1 and L2 identify separate readings. Only power can be summed across three simultaneous readings at the same location.

### Why is the outlet On at 0 W?

**On** can reflect an open session or a fresh Charging report. Check **Stop available** in Plugin Config before relying on remote Stop. While the car pauses, the station can offer current and the car can draw zero on every phase. The car may be full or waiting for a schedule. Check the vehicle app to tell which.

On a paused EVC121 running firmware 1.16.6, the dashboard showed power, the cumulative register, offered current and temperature as single values. The station reported current drawn on L1, L2 and L3 and voltage on L1, L2, L3 and N. It confirmed the 15-second setting. The first three sample timestamps were 16 seconds apart. Check the sample age when comparing screens.

A dash means unavailable. A measured zero appears as zero. **Readings expire after 45 seconds** and clear on session or connector changes. **Offline** means the connection failed or the last verified bridge update is over 15 seconds old.

An outlet can stay **On** while charging is paused. A timed-out command can still take effect. Check power in the car and use the vehicle controls to stop if needed.

### When the session is unclear

If **Start was not confirmed** or **Stop was not confirmed** appears, check the vehicle before doing anything else. Use its controls to stop power if necessary. A command may have reached the charger even when its reply was lost. The bridge asks for connector evidence without repeating the command. The warning can survive an OCPP reconnect during the same child process. Restarting the child clears this temporary warning and does not prove the command succeeded.

A recovered session can still be **On** when the car has paused. After an outage the plugin checks the recovered switch value on the Matter endpoint before making it reachable again. Apple Home can take longer to display the update.

After a Home Stop, the charger can acknowledge the command and confirm that the matching transaction ended before it reports the next connector state. When the previous status is still fresh, Home can show **Off** during this gap. The bridge clears the old measurements and waits for connector confirmation before completing the command. The display expires at the earlier of the original 6.5-second command deadline and the previous status expiry. A conflicting message or disconnect can clear it sooner. Always verify power in the car if the stop is in doubt.

A connected wallbox can keep sending meter reports after a confirmed Stop. If the bridge cannot match them to a known session, **Checks** explains the mismatch. The plugin withholds that stream’s measurements. Home cannot stop an unidentified transaction. A fresh Start may be available under the conditions below. A tap can fail even when Home has a current reading.

- **On** can come from a fresh Charging report. An open, verified session can also stay On while the vehicle draws zero.
- **Off** can appear in card-free mode after a confirmed Stop on the same cable. The preview requires fresh zero active power reports from one stream with a new, timestamped **SuspendedEVSE** report between them. Either an outlet total or all three outlet phases must show zero. Two reports normally suffice. If the meter also shows current, the bridge requires three zero-power readings and an unchanged imported energy register spanning at least 15 seconds. A pause reported by the car, a single zero or a missing measurement cannot establish this. Use the vehicle to check power.
- **No Response** remains possible when the evidence is insufficient, conflicting or stale. The plugin discards this display evidence on disconnect. A meter reference alone never restores control.

If one 15-second reading is missed, the next matching zero with unchanged energy can keep an already confirmed **Off** visible. That reading expires 45 seconds after the last full confirmation. It cannot enable Start or Stop. A conflicting reading clears it immediately.

When a connector report runs late, the bridge can request one extra status between regular checks. This covers Preparing, Finishing and known sessions. If a known session still lacks an update after 95 seconds, the bridge can ask once more when there is room between routine checks. If the bridge cannot match a charger-side pause to a session, consistent zero readings can prompt this check. Only a new dated connector report can refresh the pause. An acknowledgement, a heartbeat reply or continuing zero watts alone cannot do so. Connector readings expire after two minutes.

Check actual power in the vehicle and use the vehicle controls to stop if needed. Wait for **Start available** or **Stop available** before using the corresponding Home control. Keep the pairing in place. A normal unplug after power has stopped can give the station a chance to report **Available**. A new connection may allow immediate charging.

### Starting again without unplugging

In this preview you can use the regular **On** control in Apple Home. **Checks** shows what the bridge can verify. There is no daily reset or recovery action in Plugin Config.

Only request **On** if you want the car to charge now. A command from a paired controller or automation can start charging immediately. Check power in the vehicle. If you need to keep a scheduled session unchanged, leave the tile alone.

The bridge checks for a previously confirmed Stop on the same cable, verified Default ID mode 2 and fresh evidence of a charger-side pause. It needs three zero-power samples with unchanged imported energy over at least 15 seconds and a new charger status between samples. A wallbox that reports only cumulative energy cannot qualify. The bridge rechecks Default ID before sending a command.

Only closing a declined transaction requires the station's [invalid-ID policy](https://wiki.teltonika-energy.com/view/OCPP_1.6_JSON_guide#OCPP_IMPLEMENTATION) to be verified off. The bridge leaves the setting unchanged. The child log lists the result under **Paused session check** without exposing transaction numbers or readings.

| What the bridge verified | What a single Home On can do |
| --- | --- |
| A current meter stream exactly matches a request this bridge declined after the earlier Stop | Close only that declined transaction. Wait for acceptance, a matching stop event and a newer ready connector report, then request one fresh session. The earlier transaction may end even if the new Start fails. |
| The earlier Stop predates session history | Request a new session only. If the previous transaction still occupies the connector, the wallbox may decline. No Stop targets the unknown ID. |
| Contradictory readings, a different ID from the recorded refusal or a missing prerequisite | Keep control blocked. Home can still show the last verified state. |

A matching stop event from the wallbox itself can clear a recorded refusal. No background task starts or stops a charge. A recovery request has one shared 6.5-second window. Off cancels an unsent Start. Once transmitted, a command can still take effect. Check the car after any failed or interrupted request. The plugin never retries it on its own.

These are simulator results. A real wallbox may require a normal disconnect before it accepts another Start. Keep your pairing and vehicle settings in place.

## Restore original reporting

**Restore before withdrawing Home control, rolling back or removing the plugin.** The wallbox can keep these settings after you close the editor, disable Matter or stop Homebridge.

1. While connected, open **Checks → Live monitoring → Reporting settings**.
2. Approve the restore and choose **Restore original reporting** once. Wait for confirmation. This turns off live readings in the editor and Matter. Both outlets retain their control settings.

If a change times out or settings conflict, part of the change may have applied. Keep the private records, recheck the connection and verify the wallbox settings before retrying. If the charger requests a reboot, follow the manufacturer’s instructions when idle. The plugin never reboots it.

## Add the optional Matter outlet

Use Homebridge 2.5.1 or later in the 2.x series, [a supported Node version](INSTALL.md#prepare-a-backup) and a Matter controller. Homebridge 1.11.4 supports HAP and the live monitor. Check [local IPv6 and mDNS discovery](https://github.com/homebridge/homebridge/wiki/mDNS-Options#matter-and-ipv4-mdns).

1. In **Plugin Config → Home → Matter outlet**, select **Expose this charger as a Matter outlet**. Choose **Review Matter setting → Save to Homebridge**. Wait for **Homebridge settings verified**.
2. Open **Plugin Actions → Child Bridge Config** for TeltoCharge. Keep **Enable HAP (Apple Home)** on, select **Enable Matter** and leave **Externals Only (Matter)** off. Save both settings before restarting. On Homebridge 2.5.1, **Restart Child Bridge** applied both changes to the existing child in one restart. A parent restart briefly interrupts other bridges.
3. Reopen **Child Bridge Config**. Under **Enable Matter**, find the [separate Matter QR code](https://github.com/homebridge/homebridge/wiki/Connecting-Homebridge-To-HomeKit#how-to-add-homebridge-to-matter). In Apple Home choose **+ → Add Accessory** and scan this code. Leave the existing HAP pairing in place. Homebridge can trigger an uncertified accessory warning. Confirm that you are adding the intended bridge.
4. Give the new outlet a distinct name. If the dialog still says **Not Paired**, close and reopen it before trying again. On Homebridge UI 5.30.2, both sections showed **Paired** after reopening.

### Check Apple Home without starting a charge

You can pair while idle. To see a power reading, live monitoring needs a confirmed session and a recent meter report. A pause is enough. Touch and hold the Matter tile to view its details without switching it off.

On the tested iPhone the Matter tile showed **On · 0W**. The details showed **Powered On · 0W** and a separate **Power** row. The original HomeKit tile showed **On**. Compare both with **Checks → Live monitoring**. While idle with no confirmed session, the power reading can be unavailable.

### Use one tile in Home View

Both tiles control the same charger. To keep the tile with power visible, touch and hold the original HomeKit tile, choose **Accessory Settings** and turn off **Add to Home View**. Clear **Include in Favorites** if needed. The original stays in its room and keeps its pairing. Existing scenes and automations can still use it. Avoid adding both controls to the same automation.

### Retire the old HomeKit pairing

This is optional. Verify the Matter tile first and move any scenes or automations that use the original outlet. In Apple Home, check which bridge each tile belongs to and what else is on the original bridge. Removing a bridge affects every accessory it serves.

If the original HAP bridge is dedicated to the charger, you can [remove that bridge from Apple Home](https://github.com/homebridge/homebridge/wiki/Connecting-Homebridge-To-HomeKit#how-to-remove-homebridge) under **Home Settings → Home Hubs & Bridges**. Leave the Matter bridge paired and keep the TeltoCharge child running in Homebridge. Adding HAP back may require a reset and a new pairing. If you cannot distinguish the two bridges, hide the original tile instead.

In our test, removing the dedicated HAP bridge from Apple Home left the Matter tile in place and the station continued reporting power. HAP was still enabled in Homebridge with no paired clients.

### Check a charge

During an ordinary charge, compare the Matter tile with **Checks → Live monitoring**. Allow time for a new meter report and for the app to refresh. Divide watts by 1,000 to compare with kW. The cumulative kWh register measures energy over time.

In a supervised test, tapping **Off** on the Matter outlet ended a paused session. Tapping **On** began a new session. Both tiles reflected both changes. The Matter tile showed live kW during charging and returned to 0 W when the car paused. Pairing alone sent no charging commands.

The Matter outlet accepts direct **On** and **Off** commands from an authorized paired controller. The separate Matter **Toggle** command, group commands, timed effects and scene recall are unsupported.

With monitoring enabled, the [Homebridge Matter API](https://developers.homebridge.io/homebridge/interfaces/MatterAPI.html) carries available power and cumulative imported energy. The outlet can also send voltage and current drawn when the charger gives a single value for each. If it reports those readings only by phase, the outlet marks the corresponding attributes unavailable. Use Plugin Config for phase details, current offered and temperature. Controller support varies. Some apps may show only On and Off.

To disable the outlet, clear its checkbox, review, save and restart the child when idle. The existing tile may show **No Response**. Charging and reporting settings stay unchanged.

**Test scope** — A physical EVC121 supplied all six measurements during a pause and under load. Apple Home displayed power on the paired Matter outlet. The iPhone test did not establish whether Apple Home displays cumulative energy. A separate test used a simulated charger and a software controller paired to the Homebridge 2.5.1 Matter runtime on an isolated network. It verified single-value readings and the transition to phase-only data. Restoring the original reporting settings has been tested in simulation.
