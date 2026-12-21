# Security and physical control

This plugin is for a single charger on a trusted network. Use the offline simulator to evaluate the controls. A successful simulation establishes how the software handles a given message sequence. Only a supervised test can establish how a particular wallbox and car behave.

## Host versions

Use a maintained Homebridge 2 installation for a new deployment. Homebridge 1.11.4 includes `semver` 7.7.4, which is affected by [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6). This is a host dependency. TeltoCharge does not bundle it. An existing hub may use its own dependency versions. Keep host updates under the control of the administrator or vendor. Do not downgrade Homebridge or replace individual hub libraries for this plugin.

## Before connecting a station

The [experimental generic profile](docs/GENERIC.md) requires a new setup and separate approval for Home control. It binds enrollment and recovery to the configured vendor and model as well as station identity and serial. Generic HTTP Basic accepts only the selected password format. **Text** sends the 40 literal characters shown by the wizard. **Hex** decodes those characters into 20 bytes. Existing generic credentials default to Text. The EVC121 continues to use decoded bytes. Use the documented format and keep certificate validation enabled. Replacing credentials can change the generic format. Restoring the previous set restores its format too.

Never reuse one profile’s credentials, session files or registration on another station. Native authorization and reporting writes are EVC121 features.

- Keep OCPP off on the wallbox during software tests. Selecting **Inspect** in the plugin still makes it an OCPP server. It denies authorization requests and can interrupt normal plug-in charging. Use it only with the car unplugged during a planned test.
- Treat **Manual** as permission to operate physical equipment. Review everyone and every automation with access to the accessory. Explicitly approved charger tags can authorize a session independently of a tap in Home.
- Keep the listener on one trusted interface. Do not forward its port, expose it to the internet or weaken TLS to get a connection. Verify the certificate chain, server name, charge point identity and serial before attempting control.
- Keep `connection.json`, `key.pem` and `cert.pem` outside the repository, in the service account’s private `teltocharge` directory under Homebridge storage. Use mode `0700` on that directory and `0600` on each file. Treat password hashes and authorization tags as sensitive. Use a unique, randomly generated credential.
- Record the current charger settings and a way back before enabling OCPP. Verify plug-in authorization, vehicle scheduling, current limits and behavior when Homebridge is unavailable. Preserve the charger’s own protections.

Native plug and charge may allow anyone with access to the cable to charge. Verify the behavior of a fresh plug-in with the owner present. The one-use setup permit can change its persistent authorization mode. An unclaimed change expires after five minutes or when the listener restarts. Cancel expired requests and verify the station before trying again. Keep backups away from older preview installations, which may still act on recently queued permissions. Check the value by readback, keep the permit files private, and review backup access. The HomeKit outlet requires an authenticated HAP session.

## Local connection history

The owner-only live report keeps counts, timestamps and up to 32 fixed event categories from the current listener. Anonymous connection attempts can include other clients. This history excludes peer addresses, credentials, identifiers, payloads and readings. The last file may remain until replaced. Counters have no control authority. In verified Default ID mode, anyone with access to the cable may request a new session immediately after Off. Keep this in mind when enabling unattended charging.

## Charger identity on reconnect

The listener validates the model and serial on startup. Both inspection and manual mode can store this acceptance in the owner-only `station.json`. Its digest binds it to the identity, serial, listener address and port, password digest, certificate and outlet identity. Registration persists across ordinary reconnects. A rejected identity revokes it. A different credential set requires fresh enrollment. Current control policy and connector evidence are checked independently.

The optional [offline migration](docs/INSTALL.md#upgrade-a-previously-registered-charger) imports only evidence of prior enrollment. Run it only on an owner-verified private backup from a version that required an accepted Boot. The old report itself cannot prove its source version or exclude a subsequent mismatch. Anyone who can replace the service account’s private files can compromise local records. Verify backup provenance and integrity separately. Never copy the report into live storage or overwrite a revocation.

Every connection still needs the configured TLS endpoint, credential, path and OCPP subprotocol. Level 2 authenticates the client using a shared credential. Anyone who copies that credential might impersonate the wallbox. Keep the setup bundle private. Change credentials if they may have leaked. A prior device check cannot restore commands, cached power, automatic permissions or the authority to stop a transaction.

## Editor and recovery boundary

Use the authenticated Homebridge UI over HTTPS or locally on the server. Any administrator with access to these settings can provision the station, replace its credentials or approve card-free access. The wizard uses Homebridge UI's own child process and request channel. It exposes no additional HTTP service or Start and Stop buttons for real hardware.

Treat the entire private directory and its backups as sensitive. It may contain numbered certificate sets, one previous credential set, a station-bound session record, live status, a mode rollback reference and one-use requests. Keep them together. The wizard returns the generated password once and clears its view after five minutes. A password manager, download folder or clipboard is outside that control.

The HOOBS 5.1.17 backup lab found unencrypted archives with private keys and files surviving interrupted imports. Follow the [restore precautions](docs/HOOBS.md#protect-backups-and-restores).

HOOBS is unsupported. Its 5.1.8 and 5.1.17 custom UI handlers log messages. Use only the simulator in an isolated lab with synthetic data. Never enter real station credentials in the HOOBS form or terminal guide. The embedded guide opens the bridge form and shows the mode the client reports.

Without both runtime markers set by Homebridge UI 5.30.2 (`UIX_BASE_PATH` and `UIX_PLUGIN_NAME`), the helper advertises a static page and exits before registering any private routes. The markers select a host integration. Authentication remains the host’s responsibility.

Certificate creation uses a temporary owner-only directory inside bridge storage. The one-use issuer key is encrypted with a random passphrase delivered to OpenSSL through a pipe. The wizard removes the workspace on success or error. After an abrupt process termination a private signing directory may remain. Treat it as sensitive because it can contain the server key. Keep it out of support requests.

Profile writes and device requests take effect independently of the platform save. The bridge rechecks its profile before accepting new sessions. A mismatch disables new starts and authorizations. Restart the child to load new settings. State recovery never restores a pending command. Stop requires a known transaction and an authenticated request from a paired HomeKit or Matter controller. In Default ID mode, an explicit Home On can include a Stop for a previously declined request if this bridge assigned its ID and verified the current paused stream. This applies to automations too. A matching stop event, acceptance and a newer ready connector report must precede a new Start. Meter IDs alone never authorize Stop. See [recovery procedures](docs/INSTALL.md#recover-a-session).

The private `meter-time.json` records the most recent validated transaction sample time with a digest, even when the optional dashboard is disabled. It stores no energy readings or transaction number. Protect it with the other recovery data.

Keep the owner-only `history.json` with the private bridge backup. It records up to eight retired IDs and one declined event fingerprint with its assigned ID and timestamp. Its digest binds it to the configured station. The record contains no raw authorization tag, controller credential or permission to start charging. Editing or copying it between stations can prevent recovery.

Keep a single editor open. The plugin checks the host revision twice during **Save to Homebridge** and verifies protected settings on disk afterward. In secure browser contexts it also compares the complete configuration block with the host digest. The Homebridge save API can still replace a simultaneous edit between the final check and the write. Close the editor and verify the child settings if any save is uncertain.

## Metering and optional Matter control

Treat charging patterns as private. The plugin stores a current numeric snapshot in the private bridge status file. Metering adds a station-bound record of the original reporting settings. Keep these files and all backups out of shared folders, logs and support requests. Homebridge and controllers may cache values. A stale value can remain visible while a client reconnects.

The authenticated editor can approve a reporting change for the verified wallbox. Each unclaimed request expires after 30 seconds or on listener replacement. The requested list and interval can persist on the wallbox. Keep the original record until a verified restore. A bridge restart checks a saved record without resending setting changes.

Enabling the optional Matter outlet grants an additional control path to commissioned controllers. Treat every paired household and automation as capable of starting a charge. Review controller permissions and keep pairing codes private. The outlet accepts explicit On and Off from a verified controller session. The plugin rejects uncommissioned requests, local UI commands, Toggle, timed control and scene recall on this endpoint.

## Uncertain behavior

Before requesting Start, the bridge saves a one-way hash of the random Home request tag in the station’s private session record. The last 128 hashes prevent delayed requests from being accepted as new card-free authorizations. They cannot grant Start or Stop. Protect this record with the rest of the profile. Restoring an older backup also restores its earlier history.

If a command times out or Home loses contact, check the car and charger directly before another action. Closing Homebridge or turning off the plugin cannot confirm that power delivery stopped. Use the manufacturer's controls if necessary.

## Reporting an issue

For a suspected vulnerability, use [GitHub private vulnerability reporting](https://github.com/eladhay/homebridge-teltocharge/security/advisories/new) when available. If the form is unavailable, request a private contact from the maintainer without disclosing technical details publicly. Include the affected revision, Node and Homebridge versions, relevant mode, expected behavior and a sanitized reproduction. Use synthetic event data when possible. Omit credentials, keys, real serials, station URLs, household settings, access tags, unredacted logs and identifying screenshots.

The private `refusal.json` holds at most one transaction number, time and binding-specific fingerprint for duplicate refusal detection. It never supplies a command target. Protect it with the other local station records. Restore backups only for the original wallbox.
