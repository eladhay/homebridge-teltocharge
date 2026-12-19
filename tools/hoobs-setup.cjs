'use strict'
const {createInterface}=require('node:readline/promises')
const {Writable}=require('node:stream')
const {guide}=require('../lib/hoobs')

const messages={
  ACTION:'Choose one of the action names shown.',
  CONSENT:'Confirmation declined. No action was taken.',
  STORAGE:'Use the absolute, isolated bridge storage path as its service owner. Check permissions with the administrator.',
  ADDRESS:'Select an available private address on the charger subnet.',
  PORT:'Choose an unused port between 1024 and 65535.',
  IDENTITY:'Check identity and serial format, case and the repeated serial.',
  ALREADY_CONFIGURED:'A profile already exists. Use status, phone or correct.',
  NOT_CONFIGURED:'Check storage. Use setup only for a new installation.',
  BUSY:'Setup is busy. Close other editors. Never remove a lock without checking the previous operation.',
  STALE:'Settings or an approval changed. Review status and try again.',
  NO_ROOT:'No wizard-issued root. Retain the original certificate and URL.',
  NO_BACKUP:'No previous credential set is available.',
  CERTIFICATE:'Check local OpenSSL or LibreSSL and private temporary storage.',
  VERIFY:'The matching listener must verify an authenticated charger with Available and no session.',
  FRESH_STATUS:'The connector report must be at most 15 seconds old. Keep unplugged, check status and wait for a new report.',
  NEED_AVAILABLE:'Stop safely using the car or charger. Confirm the cable is unplugged and check status.',
  PENDING:'Resolve the outstanding request or guard first. Never delete private markers.',
  CHECK_MODE:'Check permissions and verified mode. A new mode request needs an adjacent writable value and a fresh boot after the last write.',
  REBOOT:'Check the actual reboot and mode independently before acknowledging.',
  CORRECTION_LOCKED:'Only a new inspection profile allows identity correction.'
}

async function main() {
  const {stdin,stdout,stderr}=process
  const args=process.argv.slice(2)
  if (args.length===1 && args[0]==='--help') {
    stdout.write('HOOBS is unsupported. Run node tools/hoobs-setup.cjs in a private interactive terminal and choose demo. See docs/HOOBS.md.\n')
    return
  }
  if (args.length || !stdin.isTTY || !stdout.isTTY || !stderr.isTTY || !process.env.TERM || process.env.TERM==='dumb') {
    stderr.write('Use a private interactive terminal with no arguments, pipes or redirection.\n')
    process.exitCode=2
    return
  }
  let hide=false,showing=false
  const output=new Writable({write(chunk,encoding,done) {
    if (!hide) stdout.write(chunk)
    done()
  }})
  const reader=createInterface({input:stdin,output,terminal:true,historySize:0})
  const abort=new AbortController()
  const stop=()=>abort.abort()
  reader.on('SIGINT',stop)
  reader.on('close',stop)
  process.on('SIGTERM',stop)
  process.on('SIGHUP',stop)
  function clearPrivate() {
    if (showing) stdout.write('\x1b[2J\x1b[H\x1b[?1049l')
    showing=false
  }
  async function ask(prompt,hidden=false) {
    hide=hidden
    if (hidden) stdout.write(prompt+' > ')
    try {
      return (await reader.question(hidden?'':prompt+' > ',{signal:abort.signal})).trim()
    } finally {
      if (hidden) stdout.write('\n')
      hide=false
    }
  }
  async function view(text,secret=false) {
    showing=true
    const timeout=setTimeout(stop,secret?120000:300000)
    try {
      stdout.write('\x1b[?1049h\x1b[2J\x1b[H'+text+'\n')
      await ask('Press Enter to clear this screen. Timeout '+(secret?'2':'5')+' minutes',true)
    } finally {
      clearTimeout(timeout)
      clearPrivate()
    }
  }
  try {
    stdout.write('TeltoCharge simulator lab — use a private, unrecorded terminal. Changes take effect on disk immediately.\n')
    await guide({say:text=>stdout.write(text+'\n'),ask,view})
  } catch (e) {
    // File paths, command output and request bodies must never reach a log.
    const reason=abort.signal.aborted?'Closed. Check status for any saved changes.':
      Object.hasOwn(messages,e?.code)?messages[e.code]:'Check private files, permissions and the recovery guide.'
    stderr.write(reason+'\n')
    process.exitCode=1
  } finally {
    clearPrivate()
    reader.close()
    process.off('SIGTERM',stop)
    process.off('SIGHUP',stop)
  }
}
main().catch(()=>{process.stderr.write('Setup unavailable. Review docs/HOOBS.md.\n');process.exitCode=1})
