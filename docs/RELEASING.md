# npm release procedure

## Review offline

Follow the [distribution checks](../DEVELOPMENT.md#distribution-checks) and keep the existing compatibility matrix, clean checkout, bundled dependency review, upgrade and rollback tests. Review changes since the last verified revision and check the intended public files, history, author, links, account, version, registry and tag. Keep evidence in a private directory outside the checkout.

Use Node 26.15.0 and npm 11.21.3 on the release machine. These pins apply only to release tooling. The plugin and ordinary CI checks still support the versions in the project matrix. Recheck the client implementation and run the controls again before changing pins. Use a trusted, unmodified client and a clean shell without custom loaders or npm option overrides.

1. Run `npm run check` in a clean release checkout with the isolated Homebridge test libraries configured. It includes metadata tests, a package and README scan, a fresh offline pack, an offline installation and installed-package tests.
2. Inside a private outer directory, use umask 022 for the build. Save the candidate with `npm pack --offline --ignore-scripts --pack-destination "$PRIVATE_DIR"`. Review every member, mode and bundled license. Set `ARCHIVE` to this regular file and `SRI` to the independently verified `sha512-…` integrity from the reviewed build. Never regenerate the expected digest from a file currently under suspicion.
3. Run the mandatory release check below. It verifies the reviewed archive first, then reruns the suite and compares a separate pack from the checkout byte for byte. Require a zero exit status and a final `releaseMetadataVerified: true` result. Keep the first JSON line with the version, commit and approval record. It contains the archive integrity and the SHA-512 fingerprint of npm's complete request body.

```sh
NODE="$(command -v node)"
NPM="$(command -v npm)"
GUARD="$PWD/tools/npm-publish-guard.cjs"
"$NODE" tools/verify.cjs --release "$NPM" "$ARCHIVE" "$SRI"
```

To repeat just the offline metadata check, use `node tools/npm-preflight.cjs "$NPM" "$ARCHIVE" "$SRI"`. This does not replace full verification. Neither command publishes anything.

### What the check proves

Even a relative tarball argument can produce an absolute `_resolved` and a local `_from` in the version record. A CLI dry run stops before npm builds its registry request. Never use an archive as the publication argument.

The preflight works from the approved bytes in a new owner-only temporary directory. It checks the file allowlist, modes and file types, reads npm's directory manifest before and after packing with scripts disabled, and checks the actual version record, README, distribution fields and attachment using npm's own libraries. The repack must equal the entire approved archive, including compression and modes. Private paths, local account names, file URLs, either origin field and unexpected output block the check. Diagnostics omit the rejected values.

The client controls include both unsafe tarball inputs and changes to files, permissions, content, metadata, destination and tag. An isolated second process runs npm's directory command against an in-memory registry and tests the final guard. Node denies network and child-process access to these workers. Temporary files are removed by default. A client change, unexplained failure or uncertain result requires investigation before proceeding.

## Stop for release approval

Present the exact package, version, commit, registry, access, tag, reviewed archive integrity, `bodySHA512` and any remaining concerns. Obtain explicit owner approval for that release before any public action. GitHub, npm and a live installation each need their own scope. A successful check or an npm login supplies no publication approval.

## Only after approval

Recheck the target, current refs, CI results and approved inputs. Use the same checkout, Node and npm executables and the original approved SRI. Recreate the directory immediately before use.

```sh
"$NODE" tools/npm-preflight.cjs "$NPM" "$ARCHIVE" "$SRI" --keep-directory
```

Require the same integrity and body fingerprint. Set `CHECKED_DIR` to the returned directory and `APPROVED_BODY` to the **original approved** 128-character `bodySHA512`. Keep the directory unchanged. If anything changed, the process was interrupted or the review expired, discard the temporary copy and repeat verification. Never substitute a new receipt to bypass a mismatch.

The following is the **live upload step** for an approved release only. The preload restricts npm to that directory form, the pinned client, the public registry and exactly the reviewed request body on every attempt. It runs in this one process. A plain npm invocation bypasses the guard.

```sh
(
  cd "$CHECKED_DIR" || exit 1
  REVIEWED_NPM_BODY="$APPROVED_BODY" "$NODE" --require "$GUARD" "$NPM" publish . \
    --ignore-scripts --no-provenance --registry=https://registry.npmjs.org/ --access=public --tag=latest
)
```

Complete any separate npm account confirmation privately. Remove only the temporary parent created by this invocation after finishing. Never retry an uncertain upload until its registry state is known.

## Verify the new version anonymously

Use a fresh unauthenticated client without account headers, configuration or caches. Limit the review to the newly approved release.

- Read the full package record at `https://registry.npmjs.org/homebridge-teltocharge`. Inspect `versions[version]` and the current tag. Compare with the explicit version endpoint, `/latest` and the installer metadata for that same version.
- Check the public README, nested keys and values, author, support links and registry-generated fields. Require both `_resolved` and `_from` to be absent and no local path, username or workspace detail to appear. Keep findings private and redact values.
- Download the version's public tarball over HTTPS and compare its SHA-512, complete bytes, file names and modes against the approved archive, CI and source tag. Confirm a fresh isolated installation resolves the intended version and lockfile integrity.
- A registry or cache can lag or transform metadata. Retry reads for a bounded interval, record any discrepancy and stop for review. Never treat stale results as permission to re-upload.
