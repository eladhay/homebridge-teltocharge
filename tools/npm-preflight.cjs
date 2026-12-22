'use strict'

// Offline only. Never run the npm CLI, read npm configuration or send a request.
const {spawnSync} = require('node:child_process')
const fs = require('node:fs')
const {dirname, join} = require('node:path')
const {assertArchive} = require('./npm-metadata.cjs')
const releaseFiles = require('./release-files.cjs')

function requireCheck(ok) {
  if (!ok) throw new Error('Check failed')
}

function runIsolated(cli, tmp, script, integrity, receipt = '') {
  const result = spawnSync(process.execPath, ['--permission',
    '--allow-fs-read=' + dirname(dirname(cli)), '--allow-fs-read=' + __dirname,
    '--allow-fs-read=' + join(__dirname, '../package.json'),
    '--allow-fs-read=' + tmp, '--allow-fs-write=' + tmp, join(__dirname, script)
  ], {cwd:tmp, encoding:'utf8', timeout:45000, stdio:['ignore','pipe','pipe'],
    env:{HOME:tmp, TMPDIR:tmp, npm_execpath:cli, REVIEWED_INTEGRITY:integrity, REVIEWED_NPM_BODY:receipt}})
  return result
}

function preflight(command, archive, integrity, keep = false) {
  let root, retained = false
  let phase = 'client'
  try {
    requireCheck(process.versions.node === '26.15.0')
    const cli = fs.realpathSync(command)
    requireCheck(cli.endsWith('/npm/bin/npm-cli.js'))
    phase = 'reviewed archive'
    const stat = fs.lstatSync(archive)
    requireCheck(stat.isFile() && stat.size > 0 && stat.size <= 32 * 1024 * 1024)
    const reviewed = fs.readFileSync(archive)
    assertArchive(reviewed, reviewed, integrity)

    phase = 'private directory'
    const base = fs.realpathSync('/tmp')
    requireCheck(['/tmp','/private/tmp'].includes(base))
    for (let parent = base; ; parent = dirname(parent)) {
      for (const name of ['.git','.npmrc','package.json']) {
        requireCheck(!fs.existsSync(join(parent, name)))
      }
      if (dirname(parent) === parent) break
    }
    root = fs.mkdtempSync(join(base, 'pack-'))
    requireCheck((fs.statSync(root).mode & 0o777) === 0o700)

    phase = 'client controls'
    const controls = runIsolated(cli, root, 'npm-preflight.test.cjs', integrity)
    requireCheck(controls.status === 0 && !controls.stderr && /\bpass 7\b/.test(controls.stdout))
    fs.writeFileSync(join(root, 'reviewed.tgz'), reviewed, {flag:'wx', mode:0o600})
    phase = 'isolated preflight'
    const result = runIsolated(cli, root, 'npm-preflight-worker.cjs', integrity)
    if (['client','archive','manifest','repack','payload'].includes(result.stdout)) phase = result.stdout
    requireCheck(result.status === 0 && !result.stderr && /^[a-f0-9]{128}$/.test(result.stdout))
    phase = 'guard replay'
    const replay = runIsolated(cli, root, 'npm-guard.test.cjs', integrity, result.stdout)
    requireCheck(replay.status === 0 && !replay.stderr && replay.stdout === 'verified')
    if (keep) {
      // Only the checked directory survives an explicit local handoff.
      for (const item of fs.readdirSync(root)) {
        if (item !== 'package') fs.rmSync(join(root, item), {recursive:true, force:true})
      }
      retained = true
    }
    return {offline:true, input:'directory', files:releaseFiles.length, bytes:reviewed.length,
      integrity, bodySHA512:result.stdout, identical:true, outgoingVersionChecked:true,
      fromAbsent:true, resolvedAbsent:true,
      ...(keep ? {directory:join(root, 'package')} : {})}
  } catch {
    throw new Error('npm preflight blocked at ' + phase)
  } finally {
    if (root && !retained) {
      try { fs.rmSync(root, {recursive:true, force:true}) }
      catch { throw new Error('npm preflight cleanup failed') }
    }
  }
}

if (require.main === module) {
  const [cli, archive, integrity, flag] = process.argv.slice(2)
  if (![5,6].includes(process.argv.length) || (flag !== undefined && flag !== '--keep-directory')) {
    console.error('Usage: node tools/npm-preflight.cjs <npm executable> <reviewed archive> <reviewed SHA-512 SRI> [--keep-directory]')
    process.exitCode = 1
  } else {
    try { console.log(JSON.stringify(preflight(cli, archive, integrity, !!flag))) }
    catch (error) { console.error(error.message); process.exitCode = 1 }
  }
}
module.exports = {preflight}
