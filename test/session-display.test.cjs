'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {diagnostics}=require(join(root,'lib/diagnostics'))

const zero={measurand:'Power.Active.Import',unit:'W',value:'0'}
function lab({closed=true,paused='SuspendedEVSE',restart=false}={}) {
  let ms=0,seq=0,nextId=110,saved=null,station
  const sent=[],now=()=>Date.UTC(2026,10,1)+ms
  const stamp=(offset=0)=>new Date(now()+offset).toISOString()
  const tick=(n=1000)=>{ms+=n;station.tick()}
  const call=(a,p)=>station.receive([2,'t'+(++seq),a,p])[2]
  const boot=()=>{
    station?.detach()
    station=new Station({serial:'LAB',manual:true,plugAndCharge:true,clock:()=>ms,now,
      makeTransaction:()=>++nextId,recovery:{load:()=>saved,save:s=>{saved=s}}})
    station.attach(f=>sent.push(f))
    call('BootNotification',{chargePointVendor:'Teltonika',chargePointSerialNumber:'LAB',chargePointModel:'EVC121'})
  }
  const status=(status,overrides={})=>call('StatusNotification',{connectorId:1,
    status,errorCode:'NoError',timestamp:stamp(),...overrides})
  const start=()=>call('StartTransaction',{connectorId:1,idTag:'TEST',meterStart:1,timestamp:stamp()})
  const meter=(id=112,points=[zero],offset=0)=>call('MeterValues',{connectorId:1,transactionId:id,
    meterValue:[{timestamp:stamp(offset),sampledValue:points}]})
  boot()
  if(closed){
    tick();status('Preparing');tick()
    const initial=start()
    assert.equal(initial.idTagInfo.status,'Accepted')
    status('SuspendedEV')
    tick()
    call('StopTransaction',{transactionId:initial.transactionId,meterStop:1,timestamp:stamp()})
    tick();status('Preparing');tick()
    assert.equal(start().idTagInfo.status,'Invalid')
    tick();status('SuspendedEV')
    if(restart)boot()
  }
  tick();status(paused)
  return {tick,call,status,meter,start,sent,stamp,get s(){return station},get saved(){return saved}}
}

for(const restart of [true,false]){
  test('A stopped cable needs a new station pause between two fresh zero reports, restart='+restart,async()=>{
    const f=lab({restart})
    f.tick();f.meter()
    assert.equal(f.s.read().sessionMismatch,true)
    assert.equal(f.s.read().displayStopped,false)
    f.tick();f.meter()
    assert.equal(f.s.read().displayStopped,false)
    f.tick();f.status('SuspendedEVSE')
    f.tick(16000);f.meter()
    const display=f.s.read()
    assert.equal(display.displayStopped,true)
    assert.equal(display.uncertain,true)
    assert.equal(display.on,null)
    assert.equal(display.canStart,false)
    assert.equal(display.canStop,false)
    assert.equal(f.saved.issued,null)
    for(const value of [true,false])await assert.rejects(f.s.write(value),/unconfirmed/)
    assert.deepEqual(f.sent,[])
    f.tick(45000)
    assert.equal(f.s.read().displayStopped,false)
    assert.equal(f.s.read().uncertain,true)
    f.tick();f.status('Available')
    assert.equal(f.s.read().sessionMismatch,false)
    assert.equal(f.s.read().on,false)
    f.tick();f.status('Preparing');f.tick()
    assert.equal(f.start().idTagInfo.status,'Accepted')
    f.status('SuspendedEV')
    assert.equal(f.s.read().on,true)
    assert.equal(f.s.read().canStop,true)
    assert.deepEqual(f.sent,[])
  })
}

test('No substitute for a matched Stop, two independent zero samples and a station-side pause',()=>{
  for(const kind of ['no stop','car','charging','disputed','energy','nonzero','conflict','current','phase',
    'wrong unit','different reference','no reference','untimed','future','repeated','historical','fault','hold','disabled']){
    const paused=kind==='car'?'SuspendedEV':kind==='charging'?'Charging':'SuspendedEVSE'
    const f=lab({closed:kind!=='no stop',paused})
    f.tick();f.meter()
    f.tick()
    f.status(paused,kind==='untimed'?{timestamp:undefined}:{})
    f.tick(15000)
    if(kind==='different reference')f.meter(999)
    else if(kind==='no reference')f.meter(null)
    else if(kind==='energy')f.meter(112,[{value:'0'}])
    else if(kind==='nonzero')f.meter(112,[{...zero,value:'1'}])
    else if(kind==='conflict')f.meter(112,[zero,{...zero,value:'2'}])
    else if(kind==='phase')f.meter(112,[{...zero,phase:'L1'}])
    else if(kind==='current')f.meter(112,[zero,{measurand:'Current.Import',unit:'A',value:'1',phase:'L1'}])
    else if(kind==='wrong unit')f.meter(112,[{...zero,unit:'Wh'}])
    else if(kind==='future')f.meter(112,[zero],1000)
    else if(kind==='repeated')f.meter(112,[zero],-16000)
    else if(kind==='historical')f.meter(112,[{...zero,context:'Transaction.End'}])
    else f.meter()
    if(kind==='fault')f.status('Faulted')
    if(kind==='disputed')f.s.last.disputed=true
    if(kind==='hold')f.s.hold=true
    if(kind==='disabled')f.s.plugAndCharge=false
    assert.equal(f.s.read().displayStopped,false,kind)
    assert.deepEqual(f.sent,[])
  }
})

test('Three simultaneous zero phases can substitute for a zero total only at the outlet',()=>{
  const three=['L1','L2','L3'].map(phase=>({...zero,phase}))
  for(const [points,expected] of [[three,true],[three.slice(0,2),false],[[...three,{...zero,value:'5'}],false],
    [[three[0],three[1],{...three[2],location:'Cable'}],false],[three.map(p=>({...p,location:'Inlet'})),false]]){
    const f=lab()
    f.tick();f.meter(112,points);f.tick();f.status('SuspendedEVSE');f.tick();f.meter(112,points)
    assert.equal(f.s.read().displayStopped,expected)
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().canStop,false)
  }
})

test('Current with zero active power requires three fresh flat register readings and a new pause',async()=>{
  const amps={measurand:'Current.Import',phase:'L1',unit:'A',value:'0.12'}
  const energy={measurand:'Energy.Active.Import.Register',unit:'Wh',value:'15000'}
  const points=[amps,zero,energy]
  for(const kind of ['flat','increased','reset','missing','wrong unit','different phase','different ref',
    'power','absent power','active','no pause','clock gap','duplicate register','same source time']){
    const f=lab()
    f.tick();f.meter(112,points)
    f.tick();if(kind!=='no pause')f.status('SuspendedEVSE')
    f.tick(15000);f.meter(112,points)
    assert.equal(f.s.read().displayStopped,false)
    f.tick(kind==='clock gap'?46000:16000)
    const row=kind==='increased'?[amps,zero,{...energy,value:'15001'}]:
      kind==='reset'?[amps,zero,{...energy,value:'0'}]:
      kind==='missing'?[amps,zero]:kind==='wrong unit'?[amps,zero,{...energy,unit:'W'}]:
      kind==='different phase'?[amps,zero,{...energy,phase:'L1'}]:
      kind==='power'?[amps,{...zero,value:'1'},energy]:kind==='absent power'?[amps,energy]:
      kind==='duplicate register'?[...points,{...energy,value:'15001'}]:points
    if(kind==='active')f.status('Charging')
    f.meter(kind==='different ref'?113:112,row,kind==='same source time'?-16000:0)
    assert.equal(f.s.read().displayStopped,kind==='flat',kind)
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().canStop,false)
    if(kind==='flat'){
      for(const value of [true,false])await assert.rejects(f.s.write(value),/unconfirmed/)
      f.tick(16000);f.meter(112,[amps,zero,{...energy,value:'15001'}])
      assert.equal(f.s.read().displayStopped,false)
      assert.equal(f.s.read().on,null)
    }
    assert.deepEqual(f.sent,[])
  }
})

test('No stale fallback after a new sample, a state change, boot or loss of the socket',()=>{
  for(const event of ['load','missing','clock','switch','socket','boot','car','boundary']){
    const f=lab()
    f.tick();f.meter();f.tick();f.status('SuspendedEVSE');f.tick();f.meter()
    assert.equal(f.s.read().displayStopped,true)
    f.tick()
    if(event==='load')f.meter(112,[{...zero,value:'5'}])
    if(event==='missing')f.meter(112,[])
    if(event==='clock')f.tick(121000)
    if(event==='switch')f.meter(113)
    if(event==='socket')f.s.detach()
    if(event==='boot')f.call('BootNotification',{chargePointVendor:'Teltonika',chargePointSerialNumber:'LAB',chargePointModel:'EVC121'})
    if(event==='car')f.status('SuspendedEV')
    if(event==='boundary')f.status('Available')
    assert.equal(f.s.read().displayStopped,false,event)
    assert.deepEqual(f.sent,[])
  }
})

test('A delayed pause and two old zeros cannot erase newer load or malformed samples',()=>{
  for(const kind of ['load','malformed','no date','other connector']){
    const f=lab()
    f.tick();f.meter();f.tick();f.status('SuspendedEVSE');f.tick();f.meter()
    assert.equal(f.s.read().displayStopped,true)
    f.tick(2000)
    if(kind==='load')f.meter(112,[{...zero,value:'1200'}])
    if(kind==='malformed')assert.equal(f.call('MeterValues',{connectorId:1}),'FormationViolation')
    if(kind==='no date')f.call('MeterValues',{connectorId:1,transactionId:112,meterValue:[{sampledValue:[zero]}]})
    if(kind==='other connector'){
      f.call('MeterValues',{connectorId:2})
      assert.equal(f.s.read().displayStopped,true)
      continue
    }
    assert.equal(f.s.read().displayStopped,false,kind)
    f.tick();f.meter(112,[zero],-2500)
    f.tick();f.status('SuspendedEVSE',{timestamp:f.stamp(-3000)})
    f.tick();f.meter(112,[zero],-3500)
    assert.equal(f.s.read().displayStopped,false,kind)
    f.tick();f.meter();f.tick();f.status('SuspendedEVSE');f.tick();f.meter()
    assert.equal(f.s.read().displayStopped,true,kind)
  }
})

test('A delayed pause cannot refer back to an expired first sample',()=>{
  const f=lab()
  f.tick();f.meter()
  const delayed=f.stamp(1000)
  f.tick(30000);f.meter();f.tick(30000);f.meter()
  f.tick();f.status('SuspendedEVSE',{timestamp:delayed});f.tick();f.meter()
  assert.equal(f.s.read().displayStopped,false)
  f.tick();f.status('SuspendedEVSE');f.tick();f.meter()
  assert.equal(f.s.read().displayStopped,true)
  for(let n=0;n<6;n++){
    f.tick(16000)
    if(n===3)f.status('SuspendedEVSE')
    f.meter()
    assert.equal(f.s.read().displayStopped,true)
  }
})

test('Mismatch asks once for a new connector status without disturbing busy work or confirming anything',()=>{
  const f=lab(),sent=[]
  const probes=diagnostics({},f.s,frame=>sent.push(frame[3].requestedMessage))
  probes.boot()
  f.tick();f.meter()
  for(const busy of [{meterBusy:true},{busy:true}]){probes.tick(busy);f.tick()}
  assert.equal(sent.filter(s=>s==='StatusNotification').length,0)
  for(let i=0;i<16;i++){probes.tick({});f.tick();f.meter()}
  assert.equal(sent.filter(s=>s==='StatusNotification').length,1)
  assert.equal(f.s.read().displayStopped,false)
  assert.equal(f.s.read().canStart,false)
  assert.equal(f.s.read().canStop,false)
})
