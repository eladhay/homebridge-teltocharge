# Security and physical control

This private preview is for a single charger on a trusted network. Use the offline simulator to evaluate the controls. A successful simulation establishes how the software handles a given message sequence. Only a supervised test can establish how a particular wallbox and car behave.

## Before connecting a station

- Keep OCPP off on the wallbox during software tests. Selecting **Inspect** in the plugin still makes it an OCPP server. It denies authorization requests and can interrupt normal plug-in charging. Use it only with the car unplugged during a planned test.
- Treat **Manual** as permission to operate physical equipment. Review everyone and every automation with access to the accessory. Explicitly approved charger tags can authorize a session independently of a tap in Home.
- Keep the listener on one trusted interface. Do not forward its port, expose it to the internet or weaken TLS to get a connection. Verify the certificate chain, server name, charge point identity and serial before attempting control.
- Keep `connection.json`, `key.pem` and `cert.pem` outside the repository, in the service account’s private `teltocharge` directory under Homebridge storage. Use mode `0700` on that directory and `0600` on each file. Treat password hashes and authorization tags as sensitive. Use a unique, randomly generated credential.
- Record the current charger settings and a way back before enabling OCPP. Verify plug-in authorization, vehicle scheduling, current limits and behavior when Homebridge is unavailable. Preserve the charger’s own protections.

Native plug and charge allows anyone at the cable to charge on this verified station. The one-use setup permit can change its persistent authorization mode. Check the value by readback, keep the permit files private, and review backup access. Home control still requires an authenticated HAP session.

## Uncertain behavior

If a command times out or Home loses contact, check the car and charger directly before another action. Closing Homebridge or turning off the plugin cannot confirm that power delivery stopped. Use the manufacturer's controls if necessary.

## Reporting an issue

Contact the repository owner privately. Include the affected revision, Node and Homebridge versions, relevant mode, expected behavior and a sanitized reproduction. Use synthetic event data when possible. Omit credentials, keys, real serials, station URLs, household settings, access tags, unredacted logs and identifying screenshots.
