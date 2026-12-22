'use strict'

// A second isolated process replays the pinned CLI's actual directory command
// with an in-memory registry. No credentials, network or npm CLI subprocess.
const assert = require('node:assert/strict')
const {join} = require('node:path')
const {client, registry, npmVersion} = require('./npm-client.cjs')

async function replay() {
  for (const capability of ['net','child','worker']) assert.equal(process.permission.has(capability), false)
  const root = process.cwd()
  const cli = process.env.npm_execpath
  const npm = client(cli)
  const calls = []
  const fake = async (route, opts) => {
    calls.push([route, opts.method])
    return {}
  }
  fake.pickRegistry = () => registry
  const id = npm.resolve('npm-registry-fetch')
  require.cache[id] = {id, filename:id, loaded:true, exports:fake}

  process.chdir(join(root, 'package'))
  process.argv = [process.execPath, cli, 'publish', '.', '--ignore-scripts', '--no-provenance',
    '--registry=' + registry, '--access=public', '--tag=latest']
  require('./npm-publish-guard.cjs')
  const Publish = npm('../lib/commands/publish.js')
  const flags = {tag:'latest', registry, access:'public', 'ignore-scripts':true, provenance:false}
  const config = {
    validate() {}, isDefault:() => false, get:key => flags[key],
    data:new Map([['cli', {raw:flags}]]),
    getCredentialsByURI:() => ({username:'synthetic-publisher'})
  }
  const flatOptions = {registry, npmVersion, offline:true, ignoreScripts:true, cache:join(root, 'cache'),
    access:'public', defaultTag:'latest', provenance:false}
  npm('pacote').packument = async () => ({versions:{}})
  const command = new Publish({config, flatOptions, localPrefix:process.cwd(), silent:true})
  await command.exec(['.'])
  assert.deepEqual(calls, [['homebridge-teltocharge', 'PUT']])
  // This must be stopped before reaching the mock, even with identical bytes.
  flatOptions.defaultTag = 'other'
  await assert.rejects(command.exec(['.']), /changed release payload/)
  assert.equal(calls.length, 1)
  process.stdout.write('verified')
}

replay().catch(() => { process.exitCode = 1 })
