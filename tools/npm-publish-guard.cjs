'use strict'

// A process-local preload for a separately approved npm CLI invocation.
// Cannot start the CLI, authenticate, publish or stage a version by itself.
const {realpathSync, statSync} = require('node:fs')
const {dirname} = require('node:path')
const {isDeepStrictEqual} = require('node:util')
const {client, bindPublisher, guardedTransport, registry} = require('./npm-client.cjs')

try {
  const dir = process.cwd()
  const args = ['publish', '.', '--ignore-scripts', '--no-provenance',
    '--registry=' + registry, '--access=public', '--tag=latest']
  if (!isDeepStrictEqual(process.argv.slice(2), args) ||
      !/^\/(?:private\/)?tmp\/pack-[a-zA-Z0-9]{6}\/package$/.test(dir) ||
      (statSync(dirname(dir)).mode & 0o777) !== 0o700) throw new Error()
  const npm = client(realpathSync(process.argv[1]))
  const guarded = guardedTransport(npm('npm-registry-fetch'), process.env.REVIEWED_NPM_BODY)
  delete process.env.REVIEWED_NPM_BODY
  bindPublisher(npm, guarded)
} catch {
  console.error('npm release blocked before CLI startup. Recheck the client, directory, options and receipt.')
  process.exit(1)
}
