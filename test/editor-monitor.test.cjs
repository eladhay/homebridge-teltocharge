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
    [{identified:false},'Offline'],[{listening:false},'Offline'],[{authenticated:false},'Offline'],
    [{at:now-15001},'Offline'],[{error:'disconnected'},'Offline']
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
async function modal(){
  const config=[{platform:'TeltoCharge',mode:'manual',_bridge:{username:'02:03:04:05:06:07'}}]
  const current=structuredClone(state)
  current.live.monitoring=false
  current.live.meter=null
  current.live.reporting={state:'idle',busy:false,canRestore:false}
  const calls=[],timers=new Set(),nodes=new Map()
  function create(id){
    const node={
      addEventListener(name,fn){this[name]=fn},querySelector(){},scrollIntoView(){},setAttribute(){},removeAttribute(){},
      set innerHTML(markup){
        this.html=markup
        if(['tc-view','tc-meter-settings'].includes(id)){
          nodes.delete('tc-meter-enable')
          nodes.delete('tc-meter-restore')
        }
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
    document:{getElementById:id=>nodes.get(id)},Date:class extends Date{static now(){return now}},
    setTimeout(fn,ms){const task={fn,ms};timers.add(task);return task},
    clearTimeout(task){timers.delete(task)}}
  runInNewContext(readFileSync(editor,'utf8'),page)
  await host.ready()
  const click=action=>nodes.get('tc').click({target:{closest:()=>({dataset:{action}})}})
  const poll=()=>[...timers].find(t=>t.ms===5000).fn()
  return {click,poll,current,config,node:id=>nodes.get('tc-'+id),calls}
}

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
