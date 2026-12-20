# Development and verification

Homebridge is the only supported host. The initial target is Homebridge 2.5.1 on a Mac mini. The GitHub workflow runs on Linux with Homebridge 2.5.1 on Node 22, 24 and 26, and with Homebridge 1.11.4 on Node 22 and 24. It exercises the Homebridge libraries in isolation. Apple Home rendering, charger firmware behavior and local network access need independent checks.

## Set up the test environment

Use a clean checkout, a current patch release of Node 22 (at least 22.12), 24 or 26, npm and an `openssl` command supporting `req -addext`. The integration test opens a temporary TLS listener on `127.0.0.1`. It creates a temporary test certificate and a simulated station.

Install the locked dependencies and point the tests at an isolated copy of Homebridge. Run the commands from the repository root in the same shell.

```sh
npm ci --engine-strict --ignore-scripts --no-audit --no-fund
host_dir="$(mktemp -d)"
npm install --prefix "$host_dir" --engine-strict --ignore-scripts --no-audit --no-fund --no-save homebridge@2.5.1
export HOMEBRIDGE_ROOT="$host_dir/node_modules/homebridge"
npm run check
```

If a local copy of Homebridge is already available, set `HOMEBRIDGE_ROOT` to the package directory containing its `package.json`. The default is `/usr/local/lib/node_modules/homebridge`. The checks do not start the installed Homebridge service. The optional `host_dir` above can be discarded after testing.

To check an existing Homebridge 1.11.4 integration on Node 22 or 24, repeat the isolated install above with a new temporary directory and `homebridge@1.11.4`. Keep Homebridge 2 on your normal server. The test runner checks both packages’ Node ranges and the plugin’s Homebridge range. CI also sets `HOMEBRIDGE_TEST_VERSION` to the exact selected version. A plugin can otherwise load and run tests after the host logs a version mismatch.

## Checks

| Command | What it does |
| --- | --- |
| `node --test test/station.test.cjs` | Exercises the charging state machine without a network listener. |
| `node --test test/diagnostics.test.cjs test/start-restart-wire.test.cjs` | Checks boot ordering, repeated pre-boot requests and fixed probe budgets over simulated time and loopback TLS. |
| `node --test test/refresh-home.test.cjs test/stop-display.test.cjs test/paused-home.test.cjs test/matter.test.cjs` | Exercises lost reports, tied fault timestamps, the gap after Stop and delayed host updates. Checks that display evidence never enables an operation. |
| `node --test test/hap-authorization.test.cjs` | Sends synthetic HomeKit requests through the host’s write handler and checks per-connection authorization, confirmation, timeout and recovery. |
| `node --test test/native-recovery.test.cjs test/start-restart-wire.test.cjs` | Checks idle read timing and the 15,000 versus 15,001 millisecond authorization boundary, with a separate timed TLS test. |
| `node --test test/meter-commission.test.cjs test/editor-monitor.test.cjs` | Checks bounded verification retries, opt-out priority, late responses, real zero samples and sanitized notices. |
| `node --test test/recovery.test.cjs test/recovery-wire.test.cjs` | Disconnects before a Stop acknowledgement and requires fresh connector and matching meter evidence before a new Stop. |
| `npm test` | Runs the source tests, including HomeKit accessory behavior and the simulated TLS exchange. |
| `npm run demo` | Regenerates the standalone demo from the project sources. |
| `npm run check` | Checks syntax, schema defaults, lockfile and generated demo, runs source tests, packs and installs offline, then runs Homebridge integration tests against the installed copy. |

The release check uses an empty npm cache for packing and installation. It verifies the packaged file list, compares installed bytes to the source and checks that both WebSocket and [Homebridge Plugin UI](https://github.com/homebridge/plugin-ui-utils) code resolve from the bundled dependencies. Homebridge plugin discovery is limited to the temporary installation. The verifier removes only its own temporary directory.

The host lifecycle test starts the Homebridge Server with a disposable configuration and an isolated plugin directory. It intercepts HAP publication, pairing URI and port checking. It verifies an inert configuration, one simulated outlet and a restored accessory cache. Physical pairing and a managed child upgrade require separate tests. [HOOBS experiments](docs/HOOBS.md) are unsupported and limited to simulations.

## Logging checks

Use Homebridge's logger. Reserve normal messages for setup, confirmed sessions, important changes and actionable failures. Use debug for redacted protocol details. Limit noisy categories with fixed local event names. Never use a frame, tag, session ID or other input as a log key. Logging must not short-circuit a reply, read, cleanup attempt or command.

Run `node --test test/diagnostics.test.cjs test/start-restart-wire.test.cjs test/matter.test.cjs` to exercise the rate window, duplicate traffic, slow identification and sustained Matter failures. Wait for both sides of an isolated TLS connection to close before switching between real and simulated timers.

## Distribution checks

Previews require `private: true` and no publish configuration. The allowlist in `tools/distribution.cjs` accepts the release at exactly `0.2.1` after a deliberate manifest and lockfile change. That path requires the public npm registry, public access, removal of the private flag, MIT, the intended repository and the three discovery keywords `homebridge-plugin`, `supports-hap` and `supports-matter`. All builds reject unexpected scripts. No check or workflow publishes anything.

Review all tracked files and history, private data risks, supported host evidence and rollback before changing the manifest. Run the complete verification suite on the final clean revision. Check the exact packed archive in an isolated installation and dry run. Compare the resulting SHA-512 integrity against the registry after publication. Keep public source, release tag and archive on the same version. A new version requires another explicit review.

## Respond to a faulty release

1. Treat unexpected starts, failed Stops, unauthorized access and exposed credentials as urgent. Pause promotion and direct owners to [safe recovery](docs/INSTALL.md#roll-back-or-remove). Use [private reporting](SECURITY.md#reporting-an-issue) for security concerns. Track routine defects with a sanitized example. Never ask someone to charge a car to reproduce a fault.
2. Record the impact, plugin and Node versions, station model and firmware, and whether the report covers a simulation or hardware. For Homebridge, record the bridge and UI versions, child status and whether pairing survived. For unsupported HOOBS experiments, record hub and client versions, installation result and actual loaded version. Track each report's link or reference, date, status and next check privately.
3. Flag the affected release with the impact and recovery steps. When warranted, [deprecate the exact npm version](https://docs.npmjs.com/deprecating-and-undeprecating-packages-or-package-versions/) with a clear warning. Installed copies still need attention. Follow the [npm unpublish policy](https://docs.npmjs.com/policies/unpublish/). Never reuse a published version.
4. Add a regression test. Approve a fresh patch number in `tools/distribution.cjs` and `test/release.test.cjs`, keeping the exact version check. Update the manifest, lockfile and versioned links. Run the [distribution checks](#distribution-checks) and test upgrade and rollback. After publication, verify registry integrity and the running version, then update release notes and affected reports.

## Editor and screenshots

The custom editor uses Homebridge UI's existing settings API. The UI server is forked on demand. The bridge writes a reduced status report under private storage. The UI never connects directly to a charger. The tests run a real UI child process with test-only storage. Keep platform edits distinct from private file writes. Re-read both revisions when staging changes and preserve the child bridge block.

For the optional browser pass, use an isolated development installation of Homebridge UI 5.30.2, Playwright and a Chromium browser. Set `HOMEBRIDGE_UI_ROOT` to the Homebridge UI package root, `PLAYWRIGHT_ROOT` to a local Playwright package path if it is outside the module search path, and `CHROME_EXECUTABLE` to a local Chromium executable if needed. Run from the repository root.

```sh
node tools/check-editor.cjs
node tools/check-editor.cjs /path/to/empty-preview-directory
```

The second command also captures the real editor with synthetic state. Inspect the twelve Homebridge PNG files before copying them into `docs/images`. The test uses the installed UI page builder and browser library, a synthetic parent window, a temporary profile and a mock network interface. Browser requests are intercepted locally. It checks the public PEM download, private data isolation, editor flow, automatic status refresh, stale changes and mobile widths. It does not administer a running Homebridge instance. The browser pass is separate from the GitHub matrix.

## Meter and Matter checks

Run `node --test test/paused.test.cjs test/paused-wire.test.cjs test/history.test.cjs test/matter-controller.test.cjs` when changing session recovery. Preserve the distinction between accepted, declined, ended and unknown references. Exercise the tagged Start, acknowledgement and a matching transaction as separate events. Verify cancellation on Off with a commissioned controller and test both legacy and current storage. Leave the physical endpoint alone during lab runs.

The meter tests use a simulated OCPP peer and disposable files. Verify both keys on the initial read and after each write. Exercise interrupted restore, changed settings, repeated messages, stale timestamps across connector events, missing phases and measured zero. Confirm no Start or Stop was sent during setup. Keep raw frames and identifiers out of screenshots and logs.

On Homebridge 2.5.1 the runtime tests construct the host's Matter endpoint with an isolated network and memory-only storage. They check state, units, cached identity and command authorization. Legacy hosts skip native Matter tests. Verify actual commissioning, display, unavailability and both control paths separately before claiming controller support.

Before release, replace preview notices, check README images and relative links on GitHub and npm, and verify rollback from the exact archive with a paired disposable HomeKit client.

## Recovery tests

Test an existing session through a child restart separately from a new plug-in while disconnected. Record connector and meter evidence, actual vehicle power when observed, and the result of a deliberate Stop. A recovered session cannot establish continuous power or scheduled wake.

Use `node --test test/diagnostics.test.cjs test/direct-insertion.test.cjs` for preview.26 diagnostics and online requests after a previous Stop. Check the normal Preparing path, a direct transition to SuspendedEV, stale or repeated reports and a same-cable retry. Keep simulator results separate from the [supervised preview.25 observations](README.md#will-the-car-charge-if-homebridge-is-down).

Use `node --test test/recovery*.test.cjs test/native*.test.cjs` for the state machine and encrypted loopback fixtures. Missing or conflicting evidence must never restore authority to stop an unknown session. A matching report can unlock a new owner action. Never restore or replay a pending command. The persisted mode guard can only clear after the required evidence and owner confirmation. Preserve this distinction when extending firmware support.

To retain a local candidate after the checks pass, run `npm pack --offline --ignore-scripts` in the checkout. This creates a local archive. The workflow has read-only repository access and has no deployment or publication step.
