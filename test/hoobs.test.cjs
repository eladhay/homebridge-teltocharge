'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {spawnSync}=require('node:child_process')
const {X509Certificate}=require('node:crypto')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {guide}=require(join(root,'lib/hoobs'))
const {createSetup}=require(join(root,'lib/setup'))
const {readBinding}=require(join(root,'lib/server'))
const {digest,bridgeFiles,readCommission}=require(join(root,'lib/commission'))

const ip='192.168.8.31',identity='LAB-OCPP',serial='LAB-SERIAL'
const operator=['BRIDGE','READY']
const denied=(code,promise)=>assert.rejects(promise,e=>e.code===code)
function fixture(t) {
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-hoobs-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  // A fake encrypted config is deliberately unreadable as JSON. The CLI must
  // never open it to infer an identity, permissions or bridge configuration.
  const host=join(storage,'config.json')
  fs.writeFileSync(host,'HOST_PRIVATE_SETTINGS')
  const setup=createSetup(storage,{networkInterfaces:()=>({
    lan:[{address:ip,internal:false,netmask:'255.255.255.0'}]
  })})
  const dir=join(storage,'teltocharge')
  const file=name=>join(dir,name)
  const bridge=()=>bridgeFiles(dir,setup.state().revision)
  const publish=(change={})=>bridge().publishStatus({listening:true,authenticated:true,
    identified:true,connector:'Available',connectorAt:Date.now(),...change})
  const live=()=>readCommission(storage,setup.state())
  const runtime=mode=>readBinding(storage,{mode,bindAddress:ip,port:9443})
  async function run(action,...answers) {
    const inputs=[action,storage,...answers]
    const say=[],views=[],passwords=[]
    await guide({
      say:message=>say.push(message),
      ask:(message,hidden)=>{
        checkInput(message,hidden)
        assert.ok(inputs.length,'unexpected prompt '+message)
        const response=inputs.shift()
        return typeof response==='function'?response():response
      },
      view:(text,secret)=>(secret?passwords:views).push(text)
    },path=>{
      assert.equal(path,storage)
      return setup
    })
    function checkInput(prompt,hidden) {
      if (/storage|IPv4|serial|identity/i.test(prompt)) assert.equal(hidden,true)
    }
    assert.deepEqual(inputs,[])
    assert.equal(fs.readFileSync(host,'utf8'),'HOST_PRIVATE_SETTINGS')
    const output=say.join('\n')
    for (const s of [storage,serial,identity,ip,'HOST_PRIVATE_SETTINGS','PRIVATE KEY','UNTRUSTED']) {
      assert.equal(output.includes(s),false,'Private data reached ordinary messages')
    }
    assert.ok(!/\b[0-9a-f]{40,64}\b/i.test(output))
    return {output,views:views.join('\n'),passwords}
  }
  const start=()=>run('setup',...operator,ip,'',identity,serial,serial,'SETUP')
  return {storage,file,setup,run,start,publish,live,runtime,bridge}
}

test('A terminal is required for setup. Help and the simulator have no storage or network prerequisites',async()=>{
  const script=join(root,'tools/hoobs-setup.cjs')
  for (const args of [[],['--password','SYNTHETIC_SECRET'],['--help']]) {
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8',stdio:'pipe',timeout:5000})
    assert.equal(result.status,args[0]==='--help'?0:2)
    assert.equal(result.signal,null)
    assert.ok(![result.stdout,result.stderr].join('').includes('SYNTHETIC_SECRET'))
  }
  const lines=[]
  await guide({ask:()=> 'demo',say:text=>lines.push(text)},()=>assert.fail('Storage was accessed'))
  assert.match(lines[0],/HOOBS is unsupported.*simulated/i)
  assert.match(require(join(root,'config.schema.json')).headerDisplay,/HOOBS is unsupported/)
  assert.match(lines.join('\n'),/SuspendedEV.*In use no\n1:00 AM.*Charging.*In use yes/)
  assert.match(lines.join('\n'),/Stop requested.*On no.*\nStart requested.*On yes/)
})

test('The first guided change records its starting mode independently of pilot changes',async t=>{
  const {start,run,publish,file,bridge,live}=fixture(t)
  await start()
  publish()
  await run('manual',...operator,'MANUAL')
  const reading=value=>({native:{value,verified:true,readOnly:false,state:'verified'}})
  publish(reading('2'))
  await run('card',...operator,'CARD')
  // Pilot files do not prove the result of earlier device writes.
  for (const [name,from,to] of [['native-permit-used.json','0','1'],['default-id-used.json','1','2']]) {
    fs.writeFileSync(file(name),JSON.stringify({from,to}),{flag:'wx',mode:0o600})
  }
  const listener=bridge()
  const idle={listening:true,authenticated:true,identified:true,connector:'Available',connectorAt:Date.now()}
  listener.publishStatus({...idle,...reading('2')})
  assert.equal(live().original,null)
  assert.doesNotMatch((await run('status')).output,/first guided|original wallbox/i)
  await run('request',...operator,'1','REQUEST 2 TO 1')
  assert.equal(listener.claim('2','1'),true)
  listener.publishStatus({...idle,...reading('1')})
  const {output}=await run('status')
  assert.equal(live().original,'2')
  assert.match(output,/Before the first guided change attempt, the charger reported mode 2/)
  assert.match(output,/Earlier settings may differ/)
  assert.match(output,/Wallbox mode 1 +\| +Verified yes/)
  assert.doesNotMatch(output,/original wallbox mode/i)
})

test('The HOOBS handoff contains only platform fields. Credentials and public root are separate',async t=>{
  const {run,start,setup,runtime,storage}=fixture(t)
  await denied('CONSENT',run('setup','yes'))
  await denied('CONSENT',run('setup',...operator,ip,'',identity,serial,serial,'no'))
  assert.deepEqual(fs.readdirSync(storage),['config.json'])
  const result=await start()
  assert.equal(result.passwords.length,1)
  const secret=result.passwords[0].match(/\b[a-f0-9]{40}\b/)[0]
  assert.equal(runtime('inspect').hash.toString('hex'),digest(Buffer.from(secret,'hex')))
  assert.equal(runtime('inspect').manual,false)
  assert.throws(()=>runtime('manual'))
  const {views}=await run('form')
  assert.ok(views.includes(ip) && views.includes('9443') && views.includes('inspect'))
  const phone=await run('phone')
  assert.ok(phone.views.includes(identity) && phone.views.includes('wss://'+ip+':9443/ocpp/'))
  const pem=phone.views.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)[0]
  assert.equal(new X509Certificate(pem).fingerprint256,setup.state().rootFingerprint)
  assert.equal(phone.passwords.length,0)
  for (const text of [views,phone.views,result.views]) {
    for (const sensitive of [secret,serial,'PRIVATE KEY','HOST_PRIVATE_SETTINGS']) assert.ok(!text.includes(sensitive))
  }
  assert.ok(!views.includes(identity))
  await denied('ALREADY_CONFIGURED',start())
  await run('correct',...operator,'New-CP','NEW-SERIAL','NEW-SERIAL','CORRECT')
  assert.equal(setup.state().identity,'New-CP')
  assert.equal(runtime('inspect').hash.toString('hex'),digest(Buffer.from(secret,'hex')))
})

test('Terminal status keeps a recovered transaction separate from Stop availability',async t=>{
  const {run,start,publish}=fixture(t)
  await start()
  publish({session:true,recovered:true,connector:'Charging',canStop:false})
  const {output}=await run('status')
  assert.match(output,/Session recovered yes/)
  assert.match(output,/Stop available no/)
  publish({session:true,recovered:false,connector:'SuspendedEV',canStop:true})
  const later=await run('status')
  assert.match(later.output,/Session recovered no/)
  assert.match(later.output,/Stop available yes/)
})

test('Control requires consent and a fresh connector from the exact running profile, including after prompts',async t=>{
  const {run,start,setup,runtime,publish,live}=fixture(t)
  await start()
  for (const change of [null,{listening:false},{identified:false},{authenticated:false},
    {connector:'Preparing'},{pending:true},{session:true},{uncertain:true},{error:'disconnected'}]) {
    if (change) publish(change)
    await denied('VERIFY',run('manual'))
  }
  publish({connectorAt:Date.now()-16000})
  await denied('FRESH_STATUS',run('manual'))
  publish()
  await denied('CONSENT',run('manual','BRIDGE','not ready'))
  await denied('FRESH_STATUS',run('manual',...operator,()=>{
    publish({connectorAt:Date.now()-60000})
    return 'MANUAL'
  }))
  publish()
  await denied('STALE',run('manual',...operator,()=>{
    setup.correct({confirm:true,revision:setup.state().revision,identity,serial})
    return 'MANUAL'
  }))
  assert.equal(live().live,null)
  assert.equal(setup.state().mode,'inspect')
  publish({offlineSettings:{LocalAuthorizeOffline:true},idTag:'UNTRUSTED'})
  assert.match((await run('status')).output,/LocalAuthorizeOffline  yes/)
  const result=await run('manual',...operator,'MANUAL')
  assert.ok(result.views.includes('manual'))
  assert.throws(()=>runtime('inspect'))
  assert.equal(runtime('manual').manual,true)
  assert.equal(setup.state().nativeNoAuth,false)
  assert.equal(live().live,null)
  assert.equal(live().queued,null)
  await denied('CORRECTION_LOCKED',run('correct'))
})

test('Credential rotation and rollback cannot act on a known busy charger and require independent consent',async t=>{
  const {start,run,setup,publish,runtime}=fixture(t)
  await start()
  const hash=runtime('inspect').hash
  const original=setup.state().rootFingerprint
  publish({session:true})
  await denied('NEED_AVAILABLE',run('rotate'))
  publish()
  const result=await run('rotate',...operator,'ROTATE')
  assert.equal(result.passwords.length,1)
  assert.notEqual(setup.state().rootFingerprint,original)
  assert.notDeepEqual(runtime('inspect').hash,hash)
  await denied('CONSENT',run('rollback',...operator,'no'))
  const restored=await run('rollback',...operator,'ROLLBACK')
  assert.equal(restored.passwords.length,0)
  assert.equal(setup.state().rootFingerprint,original)
  assert.deepEqual(runtime('inspect').hash,hash)
})

test('Cable access, one adjacent change, cancellation and real reboot acknowledgement stay separate',async t=>{
  const {run,start,file,publish,bridge,live,setup}=fixture(t)
  await start()
  publish()
  await run('manual',...operator,'MANUAL')
  const reported={native:{value:'1',verified:true,readOnly:false,state:'verified'}}
  publish(reported)
  await denied('CONSENT',run('card',...operator,'MANUAL'))
  await run('card',...operator,'CARD')
  assert.equal(live().queued,null)
  assert.equal(setup.state().nativeNoAuth,true)
  publish(reported)
  await denied('CHECK_MODE',run('request',...operator,'1'))
  const requested=await run('request',...operator,'2','REQUEST 1 TO 2')
  assert.match(requested.output,/Keep this bridge running/)
  assert.match((await run('status')).output,/Keep this bridge running/)
  assert.equal(live().queued.to,'2')
  await denied('PENDING',run('rotate'))
  await denied('STALE',run('cancel','BRIDGE',()=>{
    const name=file('native-request.json')
    const data=JSON.parse(fs.readFileSync(name))
    fs.writeFileSync(name,JSON.stringify({...data,token:'a'.repeat(32)}))
    return 'CANCEL'
  }))
  assert.ok(live().queued)
  await run('cancel','BRIDGE','CANCEL')
  assert.equal(live().queued,null)
  const guard={from:'1',to:'2',token:'f'.repeat(32)}
  bridge().writeNativeGuard(guard)
  publish({native:{value:'2',rebootRequired:true,state:'rebootRequired'}})
  await denied('REBOOT',run('ack',...operator,'1'))
  assert.match((await run('status')).output,/before using ack/)
  const ack=await run('ack',...operator,'2','ACK')
  assert.ok(live().guard.acknowledged)
  const pending=(await run('status')).output
  for (const text of [ack.output,pending]) {
    assert.match(text,/Reconnect the dedicated bridge within five minutes of ack/)
    assert.match(text,/Verified yes/)
  }
  assert.doesNotMatch(pending,/before using ack/)
  assert.equal(bridge().ackNativeReboot(guard,'2'),true)
  bridge().writeNativeGuard(null)
  publish(reported)
  assert.doesNotMatch((await run('status')).output,/within five minutes of ack/)
  await denied('CONSENT',run('inspect',...operator,'no'))
  await run('inspect',...operator,'REVIEWED','INSPECT')
  assert.equal(setup.state().nativeNoAuth,false)
  assert.equal(setup.state().mode,'inspect')
})
