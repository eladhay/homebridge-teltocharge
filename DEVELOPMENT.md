# Development and verification

The initial target is Homebridge 2.5.1 on a Mac mini. The GitHub workflow runs on Linux with Node 22, 24 and 26. It exercises the Homebridge libraries in isolation. Apple Home rendering, charger firmware behavior, local network access and HOOBS host compatibility need independent checks.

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

## Checks

| Command | What it does |
| --- | --- |
| `node --test test/station.test.cjs` | Exercises the charging state machine without a network listener. |
| `npm test` | Runs the source tests, including HomeKit accessory behavior and the simulated TLS exchange. |
| `npm run demo` | Regenerates the standalone demo from the project sources. |
| `npm run check` | Checks syntax, schema defaults, lockfile and generated demo, runs source tests, packs and installs offline, then runs Homebridge integration tests against the installed copy. |

The release check uses an empty npm cache for packing and installation. It verifies the packaged file list, compares installed bytes to the source, and checks that WebSocket code resolves from the bundled dependency. Homebridge plugin discovery is limited to the temporary installation. The verifier removes only its own temporary directory.

To retain a local candidate after the checks pass, run `npm pack --offline --ignore-scripts` in the checkout. This creates a local archive. The workflow has read-only repository access and has no deployment or publication step.
