'use strict'

const {createHash} = require('node:crypto')
const {createRequire} = require('node:module')
const {dirname, join} = require('node:path')
const registry = 'https://registry.npmjs.org/'
const npmVersion = '11.21.3'

function check(ok) {
  if (!ok) throw new Error('Unverified npm client or changed release payload')
}

function client(cli) {
  check(process.versions.node === '26.15.0' && cli.endsWith('/npm/bin/npm-cli.js'))
  const npm = createRequire(cli)
  check(npm('../package.json').name === 'npm' && npm('../package.json').version === npmVersion)
  for (const [mod, version] of Object.entries({
    libnpmpublish:'11.2.1', libnpmpack:'9.1.16', 'npm-package-arg':'13.0.2',
    '@npmcli/package-json':'7.0.5', tar:'7.5.22', pacote:'21.5.2'
  })) check(npm(mod + '/package.json').version === version)
  return npm
}

// Bind only this process's pinned publisher. Refuse an already loaded or
// different module. Restore the normal module cache for other npm operations.
function bindPublisher(npm, transport) {
  const command = npm.resolve('../lib/commands/publish.js')
  const publisher = npm.resolve('libnpmpublish')
  const impl = join(dirname(publisher), 'publish.js')
  check(createRequire(command).resolve('libnpmpublish') === publisher)
  check(!require.cache[command] && !require.cache[publisher] && !require.cache[impl])
  const id = createRequire(publisher).resolve('npm-registry-fetch')
  const original = require.cache[id]
  require.cache[id] = {id, filename:id, loaded:true, exports:transport}
  try {
    const build = npm('libnpmpublish').publish
    check(typeof build === 'function' && require.cache[impl]?.exports === build)
    return build
  } finally {
    if (original) require.cache[id] = original
    else delete require.cache[id]
  }
}

function receipt(body) {
  return createHash('sha512').update(JSON.stringify(body)).digest('hex')
}

// The receipt covers the entire serialized request including the attachment.
// npm handles authentication. No account, auth headers or config are inspected.
function guardedTransport(transport, approved) {
  check(typeof approved === 'string' && /^[a-f0-9]{128}$/.test(approved))
  return new Proxy(transport, {
    apply(target, self, args) {
      const [route, opts] = args
      check(route === 'homebridge-teltocharge' && opts?.method === 'PUT' &&
        opts.registry === registry && target.pickRegistry(opts.spec, opts) === registry &&
        opts.ignoreScripts === true &&
        !opts.stage && !opts.provenance && !opts.provenanceFile &&
        opts.body && receipt(opts.body) === approved)
      return Reflect.apply(target, self, args)
    }
  })
}

module.exports = {client, bindPublisher, guardedTransport, receipt, registry, npmVersion}
