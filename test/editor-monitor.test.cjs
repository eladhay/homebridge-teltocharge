'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {join}=require('node:path')
const {runInNewContext}=require('node:vm')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const editor=join(root,'homebridge-ui/public/editor.js')
const {meterSnapshot,meterAccess,buildMatter,build,blocks}=require(editor)
const now=Date.now()
const meter={at:now-9000,powerW:7000,energyWh:43000,currentA:0,offeredA:32,voltageV:230,temperatureC:-3}
const live={at:now,authenticated:true,listening:true,identified:true,connector:'Charging',connectorAt:now-40000,
  session:true,uncertain:false,pending:false,canStop:true,native:{},meterRevision:'sample-1',
  monitoring:true,meter,reporting:{state:'enabled',busy:false,canRestore:true}}
const state={configured:true,hostMode:'manual',mode:'manual',addresses:[],address:'192.168.42.15',port:9443,
  child:true,aligned:true,hostMatterOutlet:false,revision:'profile',hostRevision:'host',live}
const text=html=>html.replace(/<[^>]+>/g,'')
// Localized sample times can contain strings like "0 AM" or "29 PM".
function meterValues(html){
  const match=html.match(/<dl id="tc-meter-values">([\s\S]*?)<\/dl>/)
  assert.ok(match,'meter list missing')
  return text(match[1])
}

test('Meter cards show six labelled readings with units and zero only where reported',()=>{
  const full=meterSnapshot(live,now)
  assert.match(full,/Fresh/)
  assert.match(full,/9 s ago/)
  assert.ok(full.includes(new Date(meter.at).toISOString()))
  for(const label of ['Power7 kW','Energy register43 kWh','Current drawn0 A','Current offered32 A',
    'Voltage230 V','Temperature-3 °C'])assert.ok(text(full).includes(label),label)
  const partial=meterSnapshot({...live,meter:{at:meter.at,powerW:75,energyWh:350,currentA:null,
    offeredA:'0',temperatureC:NaN,voltageV:Infinity}},now)
  assert.match(text(partial),/Power75 WEnergy register350 Wh/)
  assert.equal(partial.match(/class="no-value"/g)?.length,4)
  assert.doesNotMatch(meterValues(partial),/0 A|NaN|Infinity/)
})

test('Phase labels come from an allowlist and never imply a total or fill a missing phase',()=>{
  const phaseMeter={at:meter.at,currentA:null,privateId:'PRIVATE',phases:{
    L1:{currentA:15},L3:{currentA:14},'L1-N':{voltageV:231},'L2-L3':{voltageV:400},
    '<b>PRIVATE</b>':{currentA:1234},L2:{voltageV:'<script>PRIVATE</script>'}}}
  const html=meterSnapshot({...live,meter:phaseMeter},now)
  assert.match(text(html),/Current drawnL115 AL314 A/)
  assert.match(text(html),/VoltageL1-N231 VL2-L3400 V/)
  assert.doesNotMatch(html,/PRIVATE|script/)
  assert.doesNotMatch(meterValues(html),/1234|29 A|0 A/)
  assert.equal(html.match(/class="phase"/g)?.length,4)
})

test('A paused three-phase session shows measured zeros, neutral and offered current separately',()=>{
  const paused={at:meter.at,powerW:0,energyWh:123450,offeredA:20,temperatureC:24.5,
    phases:{L1:{currentA:0,voltageV:0},L2:{currentA:0,voltageV:0},L3:{currentA:0,voltageV:0},N:{voltageV:0}}}
  const html=meterSnapshot({...live,connector:'SuspendedEV',meter:paused},now)
  assert.match(html,/Paused/)
  assert.equal(html.match(/class="phase"/g)?.length,7)
  for(const label of ['Power0 W','Energy register123.45 kWh','Current drawnL10 AL20 AL30 A',
    'Current offered20 A','VoltageL10 VL20 VL30 VN0 V','Temperature24.5 °C'])
    assert.ok(text(html).includes(label),label)
  assert.doesNotMatch(html,/class="no-value"/)
})

const connectorOnly={...live,connector:'SuspendedEVSE',session:false,uncertain:true,sessionMismatch:true,
  displayStopped:true,canStop:false,canStart:false,meter:null,connectorMeter:{...meter,powerW:0,energyWh:123450}}

test('Connector readings are distinct from session readings and use only reported fields',()=>{
  const source={...connectorOnly.connectorMeter,currentA:null,voltageV:null,transactionId:'PRIVATE',
    phases:{L1:{currentA:0,voltageV:231},L2:{currentA:0.1,voltageV:'<em>PRIVATE</em>'},
      '<script>PRIVATE</script>':{voltageV:432}}}
  const view=meterSnapshot({...connectorOnly,connectorMeter:source},now)
  assert.match(view,/role="status">Connector only</)
  assert.match(view,/9 s ago/)
  assert.match(view,/do not confirm a session/)
  assert.doesNotMatch(view,/PRIVATE|432|>Fresh<|>Paused<|require a confirmed|Stop available|Start available/)
  for(const label of ['Power0 W','Energy register123.45 kWh','Current drawnL10 AL20.1 A',
    'Current offered32 A','VoltageL1231 V','Temperature-3 °C'])
    assert.ok(meterValues(view).includes(label),label)
  const phased={...source,powerW:null,phases:{L1:{powerW:0},L2:{powerW:0},L3:{powerW:0}}}
  assert.match(meterValues(meterSnapshot({...connectorOnly,connectorMeter:phased},now)),/PowerL10 WL20 WL30 W/)
  const session=meterSnapshot({...live,connectorMeter:source},now)
  assert.match(meterValues(session),/Power7 kW/)
  assert.doesNotMatch(session,/Connector only|123.45 kWh/)
  assert.ok(meterAccess({...state,live:connectorOnly},now).reason)
})

test('A stale, contradictory or unverified connector sample cannot become a zero-power reading',()=>{
  const sample=patch=>({connectorMeter:{...connectorOnly.connectorMeter,...patch}})
  for(const patch of [
    {connectorMeter:null},{connector:'Charging'},{connector:'SuspendedEV'},{connector:'Unknown'},
    {connectorAt:now-120000},{monitoring:false},{authenticated:false},{identified:false},
    {listening:false},{error:'disconnected'},{at:now-15001},{session:true},{pending:true},
    {canStop:true},{displayStopped:false},{uncertain:false},{sessionMismatch:false},
    {reporting:{state:'unverified'}},{reporting:{state:'enabled',busy:true}},
    sample({at:now+1}),sample({at:now-30000}),sample({at:'PRIVATE'}),sample({energyWh:null}),
    sample({energyWh:-1}),sample({energyWh:'PRIVATE'}),sample({powerW:1}),sample({powerW:null}),
    sample({phases:{L2:{powerW:3}}}),sample({powerW:null,phases:{L1:{powerW:0},L2:{powerW:0}}})
  ]){
    const html=meterSnapshot({...connectorOnly,...patch},now)
    assert.doesNotMatch(html,/Connector only|PRIVATE|>Fresh<|>Paused</)
    assert.equal(meterValues(html).match(/—/g)?.length,6)
  }
})

test('A heartbeat cannot revive a stale, uncertain, missing, offline or unapproved reading',()=>{
  const view=patch=>meterSnapshot({...live,...patch},now)
  for(const connector of ['SuspendedEV','SuspendedEVSE']){
    assert.match(view({connector}),/Paused/)
    assert.match(text(view({connector})),/Current drawn0 A/)
  }
  assert.match(view({meter:{...meter,at:now-44999}}),/Fresh/)
  const expired=view({meter:{...meter,at:now-45000}})
  assert.match(expired,/Stale/)
  assert.match(expired,/Last sample/)
  for(const [patch,label] of [
    [{meter:null},'No readings'],[{meter:{...meter,at:now+1}},'No readings'],[{meter:{}},'No readings'],
    [{meter:{...meter,at:now-45000}},'Stale'],[{monitoring:false},'Monitoring off'],
    [{session:false},'No readings'],[{uncertain:true},'No readings'],[{connector:'Faulted'},'No readings'],
    [{connectorAt:now-120000},'No readings'],[{connectorAt:null},'No readings'],
    [{identified:false},'Waiting'],[{listening:false},'Waiting'],[{authenticated:false},'Waiting'],
    [{at:now-15001},'No update'],[{error:'disconnected'},'Offline'],[{error:'stopped'},'Stopped'],
    [{error:'identity'},'Check setup'],[{at:now-15001,error:'disconnected'},'No update']
  ]){
    const html=view(patch)
    assert.ok(html.includes('>'+label+'<'))
    assert.equal(html.match(/class="no-value"/g)?.length,6)
    assert.doesNotMatch(meterValues(html),/7 kW|43 kWh|0 A|230 V/)
  }
})

test('Reporting approval is available to settled plugged-in profiles, independent of onboarding credentials',()=>{
  const off={...live,monitoring:false,meter:null,reporting:{state:'idle',busy:false,canRestore:false}}
  const options=(patch={},settings={})=>meterAccess({...state,live:{...off,...patch},...settings},now)
  for(const connector of ['Charging','SuspendedEV','SuspendedEVSE','Preparing','Available','Finishing']){
    const session=['Charging','SuspendedEV','SuspendedEVSE'].includes(connector)
    assert.deepEqual(options({connector,session},{rootAvailable:false,canRotate:false}),{enable:true,restore:false})
  }
  assert.deepEqual(meterAccess(state,now),{enable:false,restore:true})
  for(const settings of [{aligned:false},{configured:false},{child:false},{mode:'inspect'},{hostMode:'demo'},
    {guard:{}},{queued:{}},{blocked:true}])assert.ok(options({},settings).reason)
  for(const patch of [{meterRevision:null},{monitoring:null},{connector:'Unknown'},{connector:'Faulted'},
    {connector:'Reserved'},{connectorAt:now-90000},{connectorAt:now+1},{at:now-15001},{session:false},
    {uncertain:true},{pending:true},{identified:false},{native:{rebootRequired:true}},
    {reporting:{state:'idle',busy:true}},{reporting:{state:'storage',busy:false}},{reporting:{state:'new'}}])
    assert.ok(options(patch).reason)
})

test('Matter review changes only the opt-in, preserves HAP and cannot silently reactivate a profile',()=>{
  const block={platform:'homebridge-teltocharge.TeltoCharge',mode:'manual',_bridge:{
    username:'02:03:04:05:06:07',port:54321,matter:{port:5538},env:{OPAQUE:'sample'}},custom:true}
  const changed=buildMatter([block],state,true)
  assert.deepEqual(changed,[{...block,matterOutlet:true}])
  assert.equal(block.matterOutlet,undefined)
  assert.equal(build(changed,state,'manual','Garage')[0].matterOutlet,true)
  assert.equal(build(changed,state,'off','Garage')[0].matterOutlet,true)
  assert.deepEqual(buildMatter(changed,{...state,hostMatterOutlet:true},false),[{...block,matterOutlet:false}])
  assert.throws(()=>blocks([{...block,matterOutlet:'true'}]),/HOST/)
  assert.throws(()=>buildMatter([block],state,false),/NO_CHANGE/)
  assert.throws(()=>buildMatter(changed,state,false),/STALE/)
  for(const patch of [{child:false},{aligned:false},{mode:'inspect'},{hostMode:'off'}])
    assert.throws(()=>buildMatter([block],{...state,...patch},true),/VERIFY|STALE/)
})

// Drive the shipped event handlers. A minimal modal and fake timers keep the
// test independent of the host, real storage, sockets and browser packages.
async function modal(patch={}){
  const config=[{platform:'TeltoCharge',mode:'manual',_bridge:{username:'02:03:04:05:06:07'}}]
  const current=structuredClone({...state,...patch})
  let time=now
  current.live.monitoring=false
  current.live.meter=null
  current.live.reporting={state:'idle',busy:false,canRestore:false}
  const calls=[],timers=new Set(),nodes=new Map()
  function create(id){
    const node={
      contains(){return false},
      addEventListener(name,fn){this[name]=fn},querySelector(){},scrollIntoView(){},setAttribute(){},removeAttribute(){},
      set innerHTML(markup){
        this.html=markup
        if(['tc-view','tc-meter-settings'].includes(id)){
          nodes.delete('tc-meter-enable')
          nodes.delete('tc-meter-restore')
        }
        if(id==='tc-view')nodes.delete('tc-reactivate')
        for(const [,key] of markup.matchAll(/ id="(tc-[\w-]+)"/g))create(key)
      }
    }
    nodes.set(id,node)
    return node
  }
  for(const id of ['tc','tc-view','tc-note','tc-nav','tc-connection'])create(id)
  const host={
    addEventListener(event,cb){this[event]=cb},disableSaveButton(){},
    async getPluginConfig(){return structuredClone(config)},
    async request(path,data){
      calls.push({path,data:structuredClone(data)})
      if(path==='/validate')return true
      if(path==='/meter')current.live.reporting.busy=true
      return structuredClone(current)
    }
  }
  const page={window:{location:{pathname:'/ui/index.html'},homebridge:host,addEventListener(){}},
    document:{getElementById:id=>nodes.get(id)},Date:class extends Date{static now(){return time}},
    setTimeout(fn,ms){const task={fn,ms};timers.add(task);return task},
    clearTimeout(task){timers.delete(task)}}
  runInNewContext(readFileSync(editor,'utf8'),page)
  await host.ready()
  const click=action=>nodes.get('tc').click({target:{closest:()=>({dataset:{action}})}})
  const fire=ms=>{
    const task=[...timers].find(t=>t.ms===ms)
    assert.ok(task,'Missing '+ms+' ms timer')
    timers.delete(task)
    return task.fn()
  }
  const node=id=>nodes.get('tc-'+id)
  const checks=()=>node('check-status').html??node('view').html
  return {click,poll:()=>fire(5000),current,config,node,calls,checks,fire,
    host,document:page.document,advance:ms=>{time+=ms}}
}

test('Generic operator pages escape private labels and omit native or reporting writes',async()=>{
  const {click,node,current,calls,poll}=await modal({chargerProfile:'ocpp16j',vendor:'Sample & Co',
    model:'<img src=x>',url:'wss://192.168.42.15:9443/ocpp/',identity:'Example'})
  const markup=()=>node('view').html
  assert.match(markup(),/Sample &amp; Co/)
  assert.doesNotMatch(markup(),/<img src=x>|tc-offline|Default ID/)
  await click('step-3')
  assert.match(markup(),/ocpp\/Example/)
  assert.doesNotMatch(markup(),/ExampleExample|Teltonika/)
  await click('step-5')
  assert.match(markup(),/only sessions started from Home/)
  assert.doesNotMatch(markup(),/tc-card|tc-waiting|native-|Default ID/)
  await click('monitor')
  assert.doesNotMatch(markup(),/tc-meter-enable|tc-meter-restore|tc-reporting/)
  current.live.monitoring=true
  current.live.meter={at:now,powerW:3100}
  await poll()
  assert.match(meterValues(node('meter-body').html),/Power3\.1 kW/)
  assert.ok(calls.every(c=>c.path==='/state'))
})

test('Checks distinguish a recognized secure profile from a verified boot and drop invalid recognition',async t=>{
  const {readCommission}=require(join(root,'lib','commission.js'))
  const {mkdtempSync,rmdirSync}=require('node:fs')
  const storage=mkdtempSync(join(require('node:os').tmpdir(),'telto-editor-'))
  t.after(()=>rmdirSync(storage))
  const {checks,current,poll}=await modal()
  assert.match(checks(),/>Verified</)
  assert.doesNotMatch(checks(),/>Recognized</)
  const sanitized=patch=>readCommission(storage,state,
    {...live,at:Date.now(),revision:state.revision,recognized:true,...patch}).live
  const report=sanitized({})
  assert.equal(report.recognized,true)
  current.live={...report,at:now}
  await poll()
  assert.match(checks(),/>Recognized</)
  assert.match(checks(),/earlier model and serial check/)
  assert.doesNotMatch(checks(),/>Verified</)
  for(const patch of [{recognized:'true'},{authenticated:false},{identified:false},{error:'identity'}])
    assert.equal(sanitized(patch).recognized,undefined)
  current.live.identified=false
  await poll()
  assert.doesNotMatch(checks(),/>Recognized<|>Verified<|earlier model and serial check/)
})

function assertExpired({node,checks}){
  assert.doesNotMatch(node('connection').className,/\bok\b/)
  assert.notEqual(node('connection').textContent,'Connected')
  assert.match(checks(),/No recent bridge update/)
  assert.match(checks(),/Session status unknown/)
  assert.doesNotMatch(checks(),/>Connected<|>Verified<|>Recognized<|>Listening<|Stop available|Start available|Session confirmed/)
}

test('Checks expire independently of a stalled poll and accept only a fresh response',async()=>{
  const m=await modal()
  assert.match(m.checks(),/Session confirmed · Stop available/)
  let finish
  m.host.request=()=>new Promise(resolve=>{finish=resolve})
  const pending=m.poll()
  m.advance(15001)
  m.fire(15001)
  assertExpired(m)
  finish({...m.current,live:{...live,at:now+15001}})
  await pending
  assert.equal(m.node('connection').textContent,'Connected')
  assert.match(m.checks(),/Stop available/)
  m.host.request=async()=>structuredClone(m.current)
  await m.poll()
  assertExpired(m)
})

test('A report that expires during the Checks repaint gets an immediate expiry timer',async()=>{
  const m=await modal()
  m.advance(15000)
  // Simulate a slow DOM write between rendering status and arming its timer.
  const body=m.node('check-status')
  const setter=Object.getOwnPropertyDescriptor(body,'innerHTML').set
  Object.defineProperty(body,'innerHTML',{set(html){setter.call(body,html);m.advance(1)}})
  await m.poll()
  m.fire(1)
  assertExpired(m)
})

test('Live monitoring clears a positive reading if any deadline passes during its repaint',async()=>{
  for(const [patch,label] of [
    [{at:now-15000,connectorAt:now-20000},'No update'],
    [{connectorAt:now-119999},'No readings'],
    [{meter:{...meter,at:now-44999}},'Stale']
  ]){
    const m=await modal()
    await m.click('monitor')
    m.current.live={...live,...patch}
    const body=m.node('meter-body')
    const setter=Object.getOwnPropertyDescriptor(body,'innerHTML').set
    Object.defineProperty(body,'innerHTML',{set(html){setter.call(body,html);m.advance(1)}})
    await m.poll()
    assert.match(body.html,/>Fresh</)
    m.fire(1)
    assert.ok(body.html.includes('>'+label+'<'))
    assert.doesNotMatch(meterValues(body.html),/7 kW|43 kWh/)
  }
})

test('Both manual and automatic Checks refresh remove live status on errors and timeout',async()=>{
  for(const manual of [false,true])for(const timeout of [false,true]){
    const m=await modal()
    m.host.request=async()=>{if(timeout)return new Promise(()=>{});throw Error('PRIVATE')}
    const pending=manual?m.click('refresh'):m.poll()
    if(timeout){
      m.advance(15001)
      m.fire(15001)
      assertExpired(m)
      m.advance(29999)
      m.fire(45000)
    }
    await pending
    assertExpired(m)
    assert.equal(m.node('note').className,'issue')
    assert.doesNotMatch(m.node('note').textContent,/PRIVATE/)
    if(timeout)assert.match(m.node('note').textContent,/has not answered/)
  }
})

test('An active approval input survives normal refresh without freezing Checks or extending the deadline',async()=>{
  const m=await modal({aligned:false})
  const input=m.node('reactivate')
  input.checked=true
  input.tagName='INPUT'
  m.document.activeElement=input
  m.node('view').contains=node=>node===input
  m.node('offline').open=true
  m.current.live={...live,at:now-3000,canStop:false}
  await m.poll()
  assert.match(m.checks(),/Stop unavailable/)
  await m.click('refresh')
  assert.equal(m.node('reactivate'),input)
  assert.equal(input.checked,true)
  assert.equal(m.node('offline').open,true)
  m.advance(12001)
  m.fire(12001)
  assertExpired(m)
  assert.equal(input.checked,false)
})

test('Connection history can show an empty listener and pre-authentication events without granting Home control',async()=>{
  const {current,node,checks,poll,click,calls}=await modal()
  const panel=node('link')
  assert.equal(panel.hidden,true)
  assert.match(node('view').html,/<details id="tc-link"[^>]*><summary>Connection history · Read only<\/summary>/)
  assert.doesNotMatch(node('view').html,/<details id="tc-link"[^>]* open/)
  const link={since:now-60000,counts:{},events:[]}
  current.live={...live,link,authenticated:false,identified:false,session:false,
    connector:'Unknown',connectorAt:null,canStop:false,error:null}
  const body=()=>node('link-body').html
  await poll()
  assert.equal(panel.hidden,false)
  assert.ok(!panel.open)
  assert.ok(body().includes(new Date(link.since).toISOString()))
  assert.match(text(body()),/TCP connections 0.*TLS handshakes 0.*OCPP connections 0/s)
  assert.match(body(),/No events yet/)
  panel.open=true
  node('offline').open=true
  link.counts={tcp:2,tls:1,tlsFailed:1,denied:1}
  link.events=['tcp','tlsFailed','tcp','tls','upgrade','denied'].map((stage,i)=>({stage,at:now-5000+i*1000}))
  await poll()
  await click('refresh')
  assert.equal(panel,node('link'))
  assert.equal(panel.open,true)
  assert.equal(node('offline').open,true)
  assert.match(text(body()),/TCP connections 2.*TLS handshakes 1.*OCPP connections 0/s)
  assert.match(body(),/before authentication.*other devices/)
  assert.match(body(),/WebSocket request denied \(403\).*TLS handshake completed.*TLS handshake failed/s)
  assert.doesNotMatch(body(),/button|data-action|<input|<a |\bConnected\b/)
  assert.doesNotMatch(checks(),/>Connected<|>Verified<|Start available|Stop available/)
  link.events=Array.from({length:32},(_,i)=>({at:now-31000+i*1000,stage:'tcp'}))
  link.counts.tcp=32
  await poll()
  assert.equal(body().match(/TCP connection received/g)?.length,8)
  assert.ok(body().includes(new Date(now-7000).toISOString()))
  assert.ok(!body().includes(new Date(now-8000).toISOString()))
  assert.equal(node('link'),panel)
  assert.equal(panel.open,true)
  assert.ok(calls.every(c=>c.path==='/state'))
})

test('History distinguishes charging authorization and reported stop reasons from login and current control',async()=>{
  const {current,node,checks,poll,calls}=await modal()
  const stages=['authAccepted','authDenied','authAfterStop','endRemote','endPowerLoss','endReboot','endOther','endUnspecified']
  const link={since:now-60000,counts:{authAccepted:5,authDenied:1,authAfterStop:2},events:stages.map(stage=>({stage,at:now}))}
  current.live.link=link
  await poll()
  const history=()=>text(node('link-body').html)
  assert.match(history(),/Charging authorization accepted/)
  assert.match(history(),/Charging authorization declined/)
  assert.match(history(),/Default ID authorized after Stop/)
  for(const reason of ['Remote','Power loss','Reboot','Other','Unspecified'])
    assert.ok(history().includes('Reported stop reason · '+reason))
  assert.match(checks(),/Stop available/)
  assert.doesNotMatch(checks(),/authorized after Stop|Start available/)
  link.events=Array.from({length:32},()=>({stage:'heartbeat',at:now}))
  await poll()
  assert.doesNotMatch(history(),/Default ID authorized after Stop|Reported stop reason/)
  assert.match(history(),/Charging requests accepted 5 \(including 2 with Default ID after Stop\) · Declined 1/)
  assert.doesNotMatch(history(),/declined after Stop|stopped session automatically|On once in Home|charging started/i)
  assert.doesNotMatch(node('link-body').html,/data-action|<button|<input/)
  for(const value of [0,undefined,-1,'2','<em>PRIVATE<\/em>']){
    link.counts.authAfterStop=value
    await poll()
    assert.match(history(),/Charging requests accepted 5 · Declined 1/)
    assert.doesNotMatch(history(),/after Stop|PRIVATE|On once in Home/)
  }
  assert.ok(calls.every(c=>c.path==='/state'))
})

test('Access explains that Default ID can allow another session on the same cable after Home Off',async()=>{
  for(const nativeNoAuth of [false,true]){
    const {click,node,calls}=await modal({nativeNoAuth,allowDefaultId:nativeNoAuth,original:null,
      live:{...live,nativeActive:nativeNoAuth,native:{value:'2',verified:true}}})
    await click('step-5')
    const access=text(node('view').html)
    assert.match(access,/With Default ID, Off in Home ends only the current session/)
    assert.match(access,/wallbox may request another session immediately on the same cable/)
    assert.match(access,/car may wait for its schedule/)
    assert.ok(calls.every(c=>c.path==='/state'))
  }
})

test('Timeout diagnostics distinguish replies, inbound traffic and timer lag without changing Home controls',async()=>{
  const {current,node,checks,poll}=await modal()
  const stages=['pongDelayed','pongRecovered','timeoutQuiet','timeoutTraffic','timeoutTimerLag','timeoutLatePong','quietWait','quietReturn']
  const link={since:now-60000,counts:{quietWait:5,quietReturn:4,timeout:3,timeoutQuiet:2,timeoutTraffic:1,timeoutTimerLag:1,timeoutLatePong:1},
    events:stages.map(stage=>({stage,at:now}))}
  current.live.link=link
  await poll()
  const history=()=>text(node('link-body').html)
  for(const label of ['WebSocket pong delayed','WebSocket pong recovered','No data since ping','Data after ping',
      'Timer lag at timeout','Pong processed too late','Waiting for a delayed session reply',
      'Session socket replied after 30 seconds'])assert.ok(history().includes(label),label)
  link.events=Array.from({length:32},()=>({stage:'heartbeat',at:now}))
  await poll()
  assert.match(history(),/WebSocket timeouts 3 · With data 1 · Without data 2/)
  assert.match(history(),/Timer lag 1 · Late pong 1/)
  assert.match(history(),/Extra waits 5 · Late recoveries 4/)
  link.counts.quietReturn='PRIVATE'
  link.counts.timeoutTimerLag='PRIVATE'
  link.counts.timeoutLatePong='<script>'
  await poll()
  assert.doesNotMatch(node('link-body').html,/PRIVATE|<script>|<button/)
  assert.match(checks(),/Stop available/)
})

test('Authenticated replacements are separate from timeouts in listener history',async()=>{
  const {current,node,poll}=await modal()
  current.live.link={since:now-30000,counts:{replaced:2},events:[{stage:'replaced',at:now}]}
  await poll()
  const history=text(node('link-body').html)
  assert.match(history,/Authenticated connection replaced a stalled link/)
  assert.match(history,/Authenticated replacements 2/)
  assert.doesNotMatch(history,/WebSocket timeouts/)
})

test('WebSocket receiver counters outlast recent events and expose only local categories',async()=>{
  const {current,node,checks,poll}=await modal()
  const counts={frameContinuation:3,frameSequence:2,frameReserved:1,frameOther:0}
  const link={since:now-30000,counts,events:Object.keys(counts).map(stage=>({stage,at:now}))}
  current.live.link=link
  await poll()
  const history=()=>text(node('link-body').html)
  assert.match(history(),/Unexpected WebSocket continuation/)
  assert.match(history(),/Interrupted WebSocket fragments/)
  assert.match(history(),/Reserved WebSocket opcode/)
  assert.match(history(),/Unrecognized WebSocket frame type/)
  link.events=[{stage:'PRIVATE',at:now}]
  link.counts.frameOther='<script>'
  await poll()
  assert.match(history(),/Unexpected continuation 3 · Interrupted fragments 2 · Reserved opcode 1 · Other —/)
  assert.doesNotMatch(node('link-body').html,/PRIVATE|<script>|<button/)
  assert.match(checks(),/Stop available/)
})

test('Only local labels, bounded counts and in-window dates appear in the listener history',async()=>{
  const {current,node,checks,poll,advance,fire}=await modal()
  const unsafe='<em>PRIVATE</em>'
  const since=now-60000
  const link={since,counts:{tcp:42,tls:unsafe,accepted:-1,meter:1,status:3,other:unsafe},events:[
    null,{at:now,stage:unsafe},{at:now,stage:'constructor'},{at:now,stage:'__proto__'},
    {at:now,stage:['tcp']},{at:since-1,stage:'timeout'},{at:now+1,stage:'closed'},
    {at:unsafe,stage:'upgrade'},{at:now,stage:'start',id:unsafe},
    {at:now,stage:'stop',transactionId:unsafe},{at:now,stage:'status',address:unsafe}
  ]}
  current.live={...live,link,connector:'Unknown',connectorAt:null,session:false,canStop:false,uncertain:true}
  await poll()
  const panel=node('link'),body=node('link-body')
  assert.match(text(body.html),/TCP connections 42.*TLS handshakes —.*OCPP connections —/s)
  assert.match(body.html,/Connector status message.*StopTransaction message.*StartTransaction message/s)
  assert.doesNotMatch(body.html,/PRIVATE|constructor|__proto__|TCP connection received|timed out|closed|upgrade|<button|data-action/)
  assert.match(checks(),/Home Start and Stop are unavailable/)
  assert.doesNotMatch(checks(),/Session confirmed|Start available|Stop available/)
  for(const bad of [null,{...link,since:now+1},{...link,counts:null},{...link,events:unsafe}]){
    current.live.link=bad
    await poll()
    assert.equal(panel.hidden,true)
    assert.equal(body.html,'')
  }
  current.live.link=link
  await poll()
  assert.equal(panel.hidden,false)
  advance(15001)
  fire(15001)
  assert.equal(panel.hidden,true)
  assert.equal(body.html,'')
})

test('Checks and Live monitoring describe each Home On path without offering commands',async()=>{
  const {click,poll,current,calls,node,checks}=await modal()
  Object.assign(current.live,{connector:'SuspendedEVSE',connectorAt:now-4000,session:false,
    canStart:true,canStop:false,uncertain:true,displayStopped:true,sessionMismatch:true})
  for(const screen of ['step-4','monitor']){
    current.live.resume='new'
    await click(screen)
    const body=()=>screen==='monitor'?node('meter-body').html:checks()
    function check(markup){
      assert.match(markup,/Start available in Home · Stop unavailable/)
      assert.match(markup,/On in Home/)
      assert.match(markup,/Charging may start immediately/)
      assert.match(markup,/car.*stop if needed/)
      assert.doesNotMatch(markup,/Start, Stop and live readings are unavailable|<input/)
      for(const [,action] of markup.matchAll(/data-action="([^"]+)"/g))
        assert.match(action,/^(refresh|monitor|step-[345])$/)
    }
    check(node('view').html)
    assert.match(node('view').html,/new session only.*may decline/)
    assert.match(node('view').html,/unverified transaction/)
    assert.doesNotMatch(node('view').html,/declined on this cable/)
    current.live.resume='matched'
    await poll()
    check(body())
    assert.match(body(),/declined on this cable.*new session only after.*confirms/)
    assert.doesNotMatch(body(),/unverified transaction/)
    delete current.live.resume
    await poll()
    assert.doesNotMatch(body(),/Start available|On in Home/)
    assert.match(body(),/Start, Stop and live readings are unavailable/)
  }
  assert.ok(calls.every(c=>c.path==='/state'))
})

test('Live connector readings expire independently, retain command warnings and never grant controls',async()=>{
  const {click,poll,current,node,checks,advance,fire,calls}=await modal()
  current.live={...connectorOnly,connectorMeter:{...connectorOnly.connectorMeter,at:now-29000}}
  await click('step-4')
  assert.match(checks(),/Start and Stop are unavailable/)
  assert.doesNotMatch(checks(),/live readings are unavailable/)
  await click('monitor')
  const page=node('view').html
  assert.match(page,/>Connector only</)
  assert.match(page,/No confirmed session · Stop unavailable/)
  assert.match(page,/Check power in the car/)
  assert.doesNotMatch(page,/live readings are unavailable|Session confirmed|Session recovered|Start available|Stop available|data-action="(start|stop|meter-enable|meter-restore)"/)
  advance(1000)
  fire(1000)
  const body=()=>node('meter-body').html
  assert.match(body(),/>Stale</)
  assert.match(body(),/Readings expire after 30 seconds/)
  assert.equal(meterValues(body()).match(/—/g)?.length,6)
  current.live.connectorMeter=null
  await poll()
  assert.match(body(),/>Stale</)
  assert.equal(meterValues(body()).match(/—/g)?.length,6)
  current.live={...live,meter:null}
  await poll()
  assert.match(body(),/>No readings</)
  assert.doesNotMatch(body(),/>Stale<|Connector only/)
  current.live={...connectorOnly,unconfirmed:'stop'}
  await poll()
  assert.match(body(),/Stop was not confirmed.*vehicle/)
  assert.match(body(),/>Connector only</)
  current.live={...connectorOnly,canStart:true,resume:'new'}
  await poll()
  assert.match(body(),/Start available in Home · Stop unavailable/)
  assert.match(body(),/On in Home requests a new session only/)
  assert.match(body(),/>Connector only</)
  current.live={...connectorOnly,error:'disconnected'}
  await poll()
  assert.match(body(),/>Offline</)
  assert.equal(meterValues(body()).match(/—/g)?.length,6)
  assert.ok(calls.every(c=>c.path==='/state'))
})

test('Checks and Live monitoring distinguish a connected charger from an unmatched session',async()=>{
  const {click,poll,current,calls,node}=await modal()
  const unmatched={...live,session:false,canStop:false,uncertain:true,sessionMismatch:true,connectorAt:now-4000}
  function check(markup){
    assert.equal(node('connection').textContent,'Connected')
    assert.match(markup,/meter report to a known session/)
    assert.match(markup,/Start, Stop and live readings are unavailable/)
    assert.match(markup,/car.*stop if needed/)
    assert.doesNotMatch(markup,/Start available|Stop available|>Off<|retry|pair again|data-action="(start|stop|meter-enable|meter-restore)"/i)
  }
  for(const [connector,label] of [['SuspendedEVSE','Paused by the charger'],['SuspendedEV','Paused by the car'],['Charging','Charging']]){
    current.live={...unmatched,connector}
    await click('step-4')
    check(node('view').html)
    assert.ok(node('view').html.includes('>'+connector+'<'))
    assert.ok(node('view').html.includes(label))
    await click('monitor')
    const monitor=node('view').html
    check(monitor)
    assert.ok(monitor.includes('>'+label+'<'))
    assert.match(monitor,/>No readings</)
    assert.equal(meterValues(monitor).match(/—/g)?.length,6)
    assert.doesNotMatch(meterValues(monitor),/7 kW|0 W|0 A/)
  }
  current.live={...unmatched,monitoring:false}
  await poll()
  assert.match(node('meter-body').html,/>Monitoring off</)
  assert.equal(node('meter-enable'),undefined)
  current.live={...unmatched,connectorAt:now-120000}
  await poll()
  assert.equal(node('connection').textContent,'Connected')
  assert.match(node('meter-body').html,/Session status unknown/)
  assert.doesNotMatch(node('meter-body').html,/reports charging|meter report to a known session/)
  await click('step-4')
  assert.doesNotMatch(node('view').html,/>Charging<|reports charging|meter report to a known session/)
  current.live={...unmatched,connector:'Faulted',connectorAt:null}
  await click('monitor')
  assert.match(node('view').html,/>Faulted</)
  current.live={...unmatched,at:now-15001}
  await poll()
  assert.equal(node('connection').textContent,'No update')
  assert.match(node('meter-body').html,/Session status unknown/)
  assert.doesNotMatch(node('meter-body').html,/meter report to a known session/)
  current.live={...live,recovered:true}
  await poll()
  assert.match(node('meter-body').html,/Session recovered · Stop available/)
  assert.match(meterValues(node('meter-body').html),/7 kW/)
  assert.doesNotMatch(node('meter-body').html,/meter report to a known session/)
  assert.ok(calls.every(m=>m.path==='/state'))
})

const quiet={...live,connector:'Unknown',connectorAt:null,recognized:true,
  session:false,uncertain:true,canStop:false,canStart:false,monitoring:false,meter:null,
  reporting:{state:'unverified',busy:false},
  reconnect:{status:'rejected',meter:'rejected',phase:'quiet'}}

const byMeter={...live,connector:'Unknown',connectorAt:null,canStart:false,recovered:true,
  meterBacked:true,meterAt:now-16000}

test('Checks and Live show the last confirmed Home Stop without claiming a connector status or zero power',async()=>{
  for(const screen of ['step-4','monitor']){
    const {current,node,click,poll,checks,advance,fire,calls}=await modal()
    const closed={...live,session:false,canStop:false,canStart:false,connector:'Unknown',
      connectorAt:null,meter:null,stopDisplay:true,stopDisplayUntil:now+3000}
    current.live={...closed,pending:true,stopDisplayUntil:undefined}
    await click(screen)
    assert.match(node('view').html,/Request pending/)
    assert.doesNotMatch(node('view').html,/Home Stop confirmed/)
    const body=()=>screen==='monitor'?node('meter-body').html:checks()
    current.live={...closed,reconnect:quiet.reconnect}
    await poll()
    assert.match(body(),/Home Stop confirmed/)
    assert.match(body(),/Waiting for a fresh connector report/)
    assert.match(body(),/>Unknown</)
    assert.match(body(),/Home Start and Stop are unavailable/)
    assert.doesNotMatch(body(),/Session status unknown|declined all three|Session recovered|Start available|Stop available|data-action="(start|stop)"/)
    if(screen==='monitor')assert.equal(meterValues(body()).match(/—/g)?.length,6)
    advance(2000)
    current.live={...closed,at:now+2000}
    await poll()
    assert.match(body(),/Home Stop confirmed/)
    advance(1000)
    fire(1000)
    assert.match(body(),/Session status unknown/)
    assert.doesNotMatch(body(),/Home Stop confirmed/)
    for(const patch of [{pending:true},{uncertain:true},{unconfirmed:'stop'},{session:true},{canStart:true},
      {canStop:true},{authenticated:false},{identified:false},{error:'disconnected'},{connectorAt:now},
      {stopDisplayUntil:'PRIVATE'},{stopDisplayUntil:now+91000},{stopDisplay:false}]){
      current.live={...closed,stopDisplayUntil:now+6000,...patch}
      await poll()
      assert.doesNotMatch(body(),/Home Stop confirmed|PRIVATE/)
      if(patch.unconfirmed)assert.match(body(),/Stop was not confirmed/)
    }
    current.live={...live}
    await poll()
    assert.match(body(),/Session confirmed · Stop available/)
    assert.ok(calls.every(c=>c.path==='/state'))
  }
})

test('A verified meter session supports Stop without inventing a connector status or a power reading',async()=>{
  for(const screen of ['step-4','monitor']){
    const {current,node,click,poll,calls,checks}=await modal()
    current.live={...byMeter,reconnect:quiet.reconnect}
    await click(screen)
    const body=()=>screen==='monitor'?node('meter-body').html:checks()
    const initial=node('view').html
    assert.match(initial,/Session confirmed by meter reports · Stop available/)
    assert.match(initial,/Connector status unknown.*Meter report 16 s ago/)
    assert.match(initial,/>Unknown</)
    assert.doesNotMatch(initial,/declined all three|Home Start and Stop are unavailable|Start available|Charger reports charging|Paused by|>Charging<|data-action="(start|stop|meter-enable|meter-restore)"/)
    if(screen==='monitor')assert.match(meterValues(initial),/Power7 kW/)
    current.live={...byMeter,pending:true,canStop:false}
    await poll()
    assert.match(body(),/Session confirmed by meter reports · Request pending/)
    assert.doesNotMatch(body(),/Stop available|Start available/)
    current.live={...byMeter,monitoring:false,meter:null}
    await poll()
    assert.match(body(),/Session confirmed by meter reports · Stop available/)
    if(screen==='monitor'){
      assert.match(body(),/>Monitoring off</)
      assert.equal(meterValues(body()).match(/—/g)?.length,6)
    }
    current.live={...byMeter,unconfirmed:'stop'}
    await poll()
    assert.match(body(),/Stop was not confirmed.*vehicle/)
    current.live={...live,recovered:true}
    await poll()
    assert.match(body(),/Session recovered · Stop available/)
    assert.doesNotMatch(body(),/confirmed by meter reports|Connector status unknown/)
    assert.ok(calls.every(c=>c.path==='/state'))
  }
})

test('Meter evidence expires separately from measurement and heartbeat freshness in Checks and Live',async()=>{
  for(const screen of ['step-4','monitor']){
    const {current,node,click,poll,checks,advance,fire}=await modal()
    current.live={...byMeter,meterAt:now-44000}
    await click(screen)
    assert.match(node('view').html,/Session confirmed by meter reports · Stop available/)
    advance(1000)
    fire(1000)
    const body=()=>screen==='monitor'?node('meter-body').html:checks()
    const withdrawn=()=>{
      assert.doesNotMatch(body(),/Session confirmed|Session recovered|Stop available|Start available|PRIVATE|7 kW/)
      if(screen==='monitor')assert.equal(meterValues(body()).match(/—/g)?.length,6)
    }
    withdrawn()
    for(const patch of [{meterAt:'PRIVATE'},{meterAt:now+1},{meterBacked:'true'},{meterAt:now-44000},
      {meterBacked:false},{recovered:false},{session:false},{canStart:true},{connectorAt:now},
      {uncertain:true},{identified:false},{authenticated:false},{listening:false},{error:'disconnected'}]){
      current.live={...byMeter,...patch}
      await poll()
      withdrawn()
    }
    current.live={...byMeter,meter:{...meter,at:now-44000}}
    await poll()
    assert.match(body(),/Session confirmed by meter reports · Stop available/)
    if(screen==='monitor'){
      assert.match(body(),/>Stale</)
      assert.equal(meterValues(body()).match(/—/g)?.length,6)
    }
  }
})

test('Checks and Live monitoring keep a connected charger distinct from a missing connector report',async()=>{
  for(const screen of ['step-4','monitor']){
    const {current,node,click,poll,calls,checks}=await modal()
    current.live=structuredClone(quiet)
    await click(screen)
    const body=()=>screen==='monitor'?node('meter-body').html??node('view').html:checks()
    function unavailable(){
      assert.equal(node('connection').textContent,'Connected')
      assert.match(body(),/Session status unknown/)
      assert.match(body(),/Home Start and Stop are unavailable/)
      assert.match(body(),/Check power in the vehicle.*stop if needed/)
      assert.doesNotMatch(body(),/PRIVATE|>Offline<|>Monitoring off<|Start available|Stop available|data-action="(start|stop|meter-enable|meter-restore)"/)
    }
    unavailable()
    assert.match(body(),/declined all three status requests and the meter check/)
    assert.match(body(),/paus.*heartbeat/)
    if(screen==='monitor'){
      assert.match(body(),/>Unverified</)
      assert.match(body(),/reporting settings have not been verified/)
      assert.equal(meterValues(body()).match(/—/g)?.length,6)
    }else{
      for(const label of ['Listening','Connected','Recognized','Unknown'])assert.ok(body().includes('>'+label+'<'))
    }
    current.live.reconnect={status:'rejected',meter:'<em>PRIVATE</em>',phase:'checking',heartbeat:'true'}
    await poll()
    unavailable()
    assert.match(body(),/declined all three status requests\./)
    assert.match(body(),/checking again/)
    assert.doesNotMatch(body(),/meter check|heartbeat/i)
    current.live.reconnect.heartbeat=true
    await poll()
    unavailable()
    assert.match(body(),/heartbeat.*connection/i)
    if(screen==='monitor'){
      for(const state of ['timeout','failed','unsupported','conflict']){
        current.live.reporting={state,busy:false,canRestore:true}
        await poll()
        unavailable()
        assert.match(body(),/>Unverified</)
        for(const section of [body(),node('meter-settings').html]){
          assert.match(section,/Reporting settings could not be confirmed/)
          assert.doesNotMatch(section,/may have applied|rejected a reporting change/)
        }
        assert.equal(meterValues(body()).match(/—/g)?.length,6)
      }
      current.live.reporting={state:'enabled',busy:false,canRestore:true}
      await poll()
      unavailable()
      assert.match(body(),/>Waiting for status</)
      assert.match(body(),/Reporting settings confirmed/)
      assert.equal(meterValues(body()).match(/—/g)?.length,6)
    }
    current.live.reconnect={status:'PRIVATE',meter:'rejected',phase:'quiet',heartbeat:true}
    await poll()
    unavailable()
    assert.match(body(),/fresh connector report/)
    assert.doesNotMatch(body(),/declined|meter check|heartbeat/i)
    current.live={...quiet,unconfirmed:'stop'}
    await poll()
    assert.match(body(),/Stop was not confirmed.*vehicle/)
    assert.doesNotMatch(body(),/declined all three/)
    current.live={...live,reconnect:quiet.reconnect,recovered:true}
    await poll()
    assert.match(body(),/Session recovered · Stop available/)
    assert.doesNotMatch(body(),/declined all three|heartbeat|Start and Stop are unavailable/)
    assert.ok(calls.every(m=>m.path==='/state'))
  }
})

test('An expired or missing bridge report clears old refusal details and does not diagnose a disconnection',async()=>{
  for(const screen of ['step-4','monitor']){
    const {current,node,click,advance,fire,poll}=await modal()
    current.live=structuredClone(quiet)
    await click(screen)
    advance(15001)
    fire(15001)
    const empty=()=>{
      assert.equal(node('connection').textContent,'No update')
      assert.doesNotMatch(node('connection').className,/\bok\b/)
      const body=node(screen==='monitor'?'meter-body':'check-status').html
      assert.doesNotMatch(body,/declined all three|>Offline<|>Connected<|>Recognized<|>Listening</)
      assert.match(body,/Session status unknown/)
    }
    empty()
    current.live=null
    await poll()
    empty()
    current.live={...quiet,at:now+15001,identified:false}
    await poll()
    assert.equal(node('connection').textContent,'Waiting')
    advance(15001)
    fire(15001)
    empty()
  }
})

test('A non-polling tab expires its green connection badge without making another request',async()=>{
  const {click,advance,fire,calls,node}=await modal()
  await click('step-0')
  assert.equal(node('connection').textContent,'Connected')
  const before=calls.length
  advance(15001)
  fire(15001)
  assert.doesNotMatch(node('connection').className,/\bok\b/)
  assert.equal(node('connection').textContent,'Setup saved')
  assert.equal(calls.length,before)
})

test('Connector expiry alone withdraws power and Home control while the bridge report is current',async()=>{
  for(const screen of ['step-4','monitor']){
    const {click,current,node,checks,advance,fire}=await modal()
    current.live={...live,connectorAt:now-119000,reconnect:quiet.reconnect}
    await click(screen)
    assert.match(node('view').html,/Session confirmed · Stop available/)
    advance(1000)
    fire(1000)
    assert.equal(node('connection').textContent,'Connected')
    const html=screen==='monitor'?node('meter-body').html:checks()
    assert.match(html,/Session status unknown/)
    assert.match(html,/Home Start and Stop are unavailable/)
    assert.doesNotMatch(html,/Stop available|Session confirmed|declined all three|7 kW|>Fresh</)
    if(screen==='monitor')assert.equal(meterValues(html).match(/—/g)?.length,6)
  }
})

test('Demo, refresh and polling never send consent. Reconnecting clears approval before either request',async()=>{
  const {click,poll,current,calls,node}=await modal()
  const writes=()=>calls.filter(m=>m.path==='/meter')
  await click('demo')
  await click('sim-Charging')
  assert.match(node('view').html,/sample data/)
  assert.deepEqual(calls.map(m=>m.path),['/state'])
  await click('monitor')
  assert.match(node('view').html,/15 seconds/)
  assert.match(node('view').html,/persist/)
  assert.doesNotMatch(node('view').html,/sample-1|192\.168|02:03|data-action="(start|stop)"/)
  await click('meter-enable')
  assert.equal(node('note').className,'issue')
  node('meter-enable').checked=true
  await click('refresh')
  await poll()
  assert.equal(node('meter-enable').checked,true)
  current.live.meterRevision='sample-2'
  await poll()
  assert.ok(!node('meter-enable').checked)
  await click('meter-enable')
  assert.deepEqual(writes(),[])
  for(const action of ['enable','restore']){
    if(action==='restore'){
      current.live={...live,meterRevision:'sample-3'}
      await poll()
      await click('meter-restore')
      assert.equal(writes().length,1)
    }
    node('meter-'+action).checked=true
    await click('meter-'+action)
    assert.deepEqual(writes().at(-1).data,{action,confirm:true,meterRevision:current.live.meterRevision,
      revision:'profile',hostRevision:'host'})
    await poll()
    assert.equal(node('meter-'+action),undefined)
  }
  assert.equal(writes().length,2)
  assert.ok(calls.every(m=>['/state','/validate','/meter'].includes(m.path)))
})

test('A changed modal prevents a pending meter approval from reaching the worker',async()=>{
  const {click,node,config,calls}=await modal()
  await click('monitor')
  node('meter-enable').checked=true
  config[0].mode='off'
  await click('meter-enable')
  assert.match(node('note').textContent,/changed in another window/)
  assert.ok(calls.every(m=>m.path==='/state'))
})

test('Check the car directly when a Home command lost its reply, even if OCPP is down',()=>{
  const {problem}=require(editor)
  for(const unconfirmed of ['start','stop']){
    const warning=problem({...state,live:{...live,error:'disconnected',unconfirmed}})
    assert.match(warning,unconfirmed==='stop'?/Stop was not confirmed/:/Start was not confirmed/)
    assert.match(warning,/vehicle/)
    assert.match(warning,/automatically/)
  }
  assert.doesNotMatch(problem({...state,live:{...live,unconfirmed:'private'}}),/private/)
})

test('A verification timeout is distinct from an interrupted settings change',()=>{
  const checked=retry=>text(meterSnapshot({...live,monitoring:false,meter:null,
    reporting:{state:'timeout',busy:false,retry}},now))
  assert.match(checked('waiting'),/Unverified.*check again automatically/s)
  assert.match(checked('ended'),/ended without confirmation/)
  assert.doesNotMatch(checked('other'),/automatically|without confirmation|other/)
  assert.doesNotMatch(checked('waiting'),/0 W|Monitoring off/)
})
