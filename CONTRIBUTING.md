# Contributing

Keep changes focused on charging status and manual session control. Preserve the vehicle’s schedule and the wallbox’s electrical configuration.

1. Follow [Development](DEVELOPMENT.md) for a local test environment. Reproduce the behavior with a synthetic station before changing the runtime.
2. Add a regression test for the observed event order. For command changes, assert both the number of physical requests the simulator would receive and the HomeKit state before and after confirmation. Include interrupted and delayed replies.
3. Regenerate the offline demo when its inputs change. Run `npm run check` and review the final package contents. If a dependency changes, review the lockfile, bundled files and licenses together.
4. Describe which results came from the simulator, Homebridge libraries, a live installation or a supervised physical test. Keep live access and charger credentials out of CI. See [Security](SECURITY.md) for reporting sensitive issues.

Changes to repository visibility, publication, live bridge configuration and charging tests are separate decisions.

Maintainers must follow the [npm release procedure](docs/RELEASING.md) before any upload. The offline release check verifies both the reviewed archive and the metadata npm generates. Use the guarded directory workflow for an approved release. Passing a tarball to npm can disclose local paths even when its contents are clean.
