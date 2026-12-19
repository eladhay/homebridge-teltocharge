'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {X509Certificate}=require('node:crypto')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {issueCertificate}=require(join(root,'lib/certificates'))
const {readBinding,openServer}=require(join(root,'lib/server'))
const day=86400000

// Exercise the real TLS listener without a client. Only the clock and its
// periodic ticks are virtual, so a year of idle operation takes milliseconds.
async function listener(t,daysLeft,managed=true) {
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-expiry-'))
  const dir=join(storage,'teltocharge')
  fs.mkdirSync(dir,{mode:0o700})
  const config={mode:managed?'inspect':'manual',bindAddress:'127.0.0.1',port:9443}
  const profile={...config,identity:'SAMPLE-ID',serial:'SAMPLE-SERIAL',passwordHash:'a'.repeat(64)}
  const credentials=issueCertificate(config.bindAddress,storage)
  const expires=Date.parse(new X509Certificate(credentials.cert).validTo)
  const save=(name,value)=>fs.writeFileSync(join(dir,name),value,{mode:0o600})
  if(managed) Object.assign(profile,{setupVersion:1,tlsSlot:2})
  save('connection.json',JSON.stringify(profile))
  for(const name of ['cert','key','root']) save(name+(managed?'-2':'')+'.pem',credentials[name])
  let now=expires-daysLeft*day
  t.mock.method(Date,'now',()=>now)
  t.mock.timers.enable({apis:['setInterval']})
  const warnings=[]
  const server=openServer({...readBinding(storage,config),port:0},()=>{},
    {warn:message=>warnings.push(message),info(){},error:assert.fail})
  t.after(()=>{
    server.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  await server.ready
  function at(remaining) {
    now=expires-remaining
    t.mock.timers.tick(60000)
  }
  return {warnings,at,close:server.close,expiry:new Date(expires).toISOString()}
}

test('An idle listener warns once per deadline for the active server certificate',async t=>{
  const {warnings,at,expiry}=await listener(t,364)
  let count=0
  for(const days of [28,14,7,1,0]) {
    at(days*day+1)
    assert.equal(warnings.length,count)
    at(days*day)
    assert.equal(warnings.length,++count)
    const warning=warnings.at(-1)
    assert.match(warning,/OCPP server certificate/)
    assert.match(warning,days?/expires/:/expired/)
    assert.ok(warning.includes(expiry))
    assert.match(warning,/Plugin Config.*Security.*Replace or renew credentials/)
    assert.doesNotMatch(warning,/SAMPLE|127\.0\.0\.1|BEGIN|aaaaaaaa/)
    at(days*day-1)
    assert.equal(warnings.length,count)
  }
})

test('Startup and wake coalesce missed reminders, and shutdown ends them',async t=>{
  const {warnings,at,close}=await listener(t,10)
  assert.equal(warnings.length,1)
  assert.match(warnings[0],/10 days/)
  at(day/2)
  assert.equal(warnings.length,2)
  assert.match(warnings[1],/1 day\b/)
  at(27*day)
  at(day/2)
  assert.equal(warnings.length,2)
  close()
  at(0)
  assert.equal(warnings.length,2)
})

test('An expired external profile points to its issuer on startup',async t=>{
  const {warnings,at,expiry}=await listener(t,-1,false)
  assert.equal(warnings.length,1)
  assert.match(warnings[0],/expired/)
  assert.ok(warnings[0].includes(expiry))
  assert.match(warnings[0],/issuer/)
  assert.doesNotMatch(warnings[0],/Replace or renew/)
  at(-30*day)
  assert.equal(warnings.length,1)
})
