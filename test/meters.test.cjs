'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {createMeters}=require(join(root,'lib/meters'))
const start=Date.UTC(2028,2,1,12)
const stamp=offset=>new Date(start+offset).toISOString()
const row=(offset,...sampledValue)=>({timestamp:stamp(offset),sampledValue})
const power=(value,phase)=>({measurand:'Power.Active.Import',value,unit:'W',phase})
const temperature=(value,unit='Celsius')=>({measurand:'Temperature',location:'Body',value,unit})
const current=(value,phase)=>({measurand:'Current.Import',value,unit:'A',phase})
const voltage=(value,phase)=>({measurand:'Voltage',value,unit:'V',phase})
const payload=(...meterValue)=>({connectorId:1,transactionId:87654321,meterValue})

function fixture() {
  let wall=start,mono=0
  const meters=createMeters({send:assert.fail,save:assert.fail,now:()=>wall,clock:()=>mono})
  return {meters,report:(...rows)=>meters.sample(payload(...rows)),read:()=>meters.read().meter,
    advance:(time,elapsed=time)=>{wall+=time;mono+=elapsed}}
}

test('The six sampled values remain distinct, including a true zero, offered current and register energy',()=>{
  const {report,read,meters}=fixture()
  assert.equal(read(),null)
  report(row(0,{measurand:'Energy.Active.Import.Register',unit:'kWh',value:'41.25'},
    {measurand:'Power.Active.Import',value:'1.75',unit:'kW',format:'Raw',context:'Sample.Clock'},
    {...current('0'),context:'Trigger'}, {measurand:'Current.Offered',value:'16',unit:'A'},
    voltage('232.50'),temperature('-4.5','Celcius'),{measurand:'SoC',unit:'Percent',value:'90'}))
  assert.deepEqual(read(),{at:start,energyWh:41250,powerW:1750,currentA:0,offeredA:16,
    voltageV:232.5,temperatureC:-4.5})
  assert.doesNotMatch(JSON.stringify(meters.read()),/87654321|SoC|Percent|Trigger/)
  meters.clear()
  assert.equal(read(),null)
  report(row(0,{value:'7021'}))
  assert.deepEqual(read(),{at:start,energyWh:7021,powerW:null,currentA:null,offeredA:null,
    voltageV:null,temperatureC:null})
})

test('Unknown, signed, malformed, private, wrong-unit and billing samples produce no reading',()=>{
  const {report,read,meters}=fixture()
  const invalid=[null,{},[],true,0,{value:0},{value:''},{value:'   '},{value:'0x11'},
    {value:'1e10'},{value:'1.2.3'},{value:'1,2'},{value:'1'.repeat(33)},{value:'-8'},
    {value:'NaN'},{value:'Infinity'},{value:'12345',format:'SignedData'},{value:'123',format:null},
    {value:'0',context:'Transaction.Begin'},{value:'21',context:'Transaction.End'},
    {value:'3',location:'EV'},{value:'3',location:'unknown'},{value:'3',unit:'W'},
    {value:'31',measurand:'Current.Import'},{value:'100',measurand:'Energy.Active.Export.Register'},
    {value:'9007199254741',unit:'kWh'},{value:'1',measurand:'__proto__'},
    {value:'1',measurand:'SoC',unit:'Percent'},power('-1'),current('-5'),voltage('-1'),
    {...power('55'),unit:'VA'},{...current('4'),unit:'mA'},{...voltage('220'),unit:'kV'},
    power('40','toString'),power('1',null),power('2',''),power('3','L4'),
    temperature('3','C'),temperature('-280'),temperature('-1','K'),{...temperature('41'),phase:'L1'}]
  report(row(0,...invalid))
  assert.equal(read(),null)
  const example=payload(row(0,power('300')))
  for (const data of [null,{},[],{...example,transactionId:null},{...example,transactionId:0},
    {...example,transactionId:'23'},{...example,connectorId:0},{...example,connectorId:2},
    {...example,meterValue:Array(129).fill(row(0,power('1')))},
    payload(null,{timestamp:stamp(0),sampledValue:{}},row(0,...Array(129).fill(power('2'))))]) {
    meters.sample(data)
    assert.equal(read(),null)
  }
  report(row(0,{value:'PRIVATE',format:'SignedData'},power('0')))
  assert.equal(read().powerW,0)
  assert.doesNotMatch(JSON.stringify(meters.read()),/PRIVATE/)
})

test('Temperature conversion respects both OCPP Celsius spellings, Kelvin and Fahrenheit',()=>{
  for (const [n,unit,expected] of [['-22','Celsius',-22],['32','Fahrenheit',0],['22','Celcius',22],
    ['68','Fahrenheit',20],['293.15','K',20]]) {
    const {report,read}=fixture()
    report(row(0,temperature(n,unit)))
    assert.equal(read().temperatureC,expected)
  }
})

test('A reported total wins over its lines. Only simultaneous L1/L2/L3 power at one location can substitute',()=>{
  const {report,read}=fixture()
  const a=power('1100','L1'),b=power('1200','L2'),c=power('1300','L3')
  report(row(-10,a,b,c,b,{...a},current('5','L1'),current('6','L2'),current('7','L3'),
    {value:'98765',phase:'L2'},voltage('400','L1-L2'),voltage('233','L1-N')))
  const data=read()
  assert.deepEqual(data.phases,{L1:{powerW:1100,currentA:5},L2:{powerW:1200,currentA:6,energyWh:98765},
    L3:{powerW:1300,currentA:7},'L1-L2':{voltageV:400},'L1-N':{voltageV:233}})
  assert.equal(data.powerW,3600)
  for (const key of ['energyWh','voltageV','currentA']) assert.equal(data[key],null)
  data.phases.L1.powerW=999
  assert.equal(read().phases.L1.powerW,1100)
  report(row(-10,power('3520')))
  assert.equal(read().powerW,3520)
  report(row(-10,power('3540')),row(-10,power('3520')))
  assert.equal(read().powerW,null)
  report(row(-9,a,b,{...c,location:'Inlet'}))
  assert.equal(read().powerW,null)
  report(row(-8,a,b),row(-7,c))
  assert.equal(read().powerW,null)
  report(row(-6,a,b,power('0','N')))
  assert.equal(read().powerW,null)
  report(row(-6,c))
  assert.equal(read().powerW,3600)
  report(row(-6,power('1','L3')),row(-6,c))
  assert.equal(read().powerW,null)
  assert.equal(read().phases.L3,undefined)
})

test('Reordering and ties never manufacture a simultaneous load or resolve a conflicting duplicate',()=>{
  const {report,read}=fixture()
  report(row(-2,power('2200')),row(-5,power('4500')),row(-2,current('10')),row(-3,voltage('240')))
  assert.equal(read().at,start-2)
  assert.equal(read().powerW,2200)
  assert.equal(read().currentA,10)
  assert.equal(read().voltageV,null)
  report(row(-2,power('2201')),row(-2,power('2200')),row(-3,power('9999')))
  assert.equal(read().powerW,null)
  assert.equal(read().currentA,10)
  report(row(-1,voltage('234')),row(0,{value:'201',format:'SignedData'}))
  assert.equal(read().at,start-1)
  assert.equal(read().currentA,null)
  assert.equal(read().voltageV,234)
  report(row(-1,voltage('231')),row(-2,power('2200')))
  assert.equal(read(),null)
})

test('Timestamp validation rejects impossible dates, missing zones, excessive skew and old rows',()=>{
  const {report,read}=fixture()
  for (const timestamp of [null,start,'2028-03-01','2028-03-01T12:00:00','2028-02-30T12:00:00Z',
    stamp(5001),stamp(-45000),stamp(-70000),'bad']) {
    report({timestamp,sampledValue:[power('8800')]})
    assert.equal(read(),null)
  }
  report({timestamp:'2028-03-01T14:00:00.000+02:00',sampledValue:[power('3')]})
  assert.equal(read().at,start)
  assert.equal(read().powerW,3)
})

test('A new connector boundary retires previous samples, including fresh replays after another local clear',()=>{
  const {meters,report,read}=fixture()
  report(row(-3,power('7400')))
  assert.equal(read().powerW,7400)
  meters.clear(start-2)
  report(row(-3,power('7400')))
  assert.equal(read(),null)
  meters.clear()
  meters.clear(start-4)
  report(row(-3,power('7400')))
  assert.equal(read(),null)
  report(row(-2,power('0')))
  assert.equal(read().powerW,0)
  const other={...payload(row(0,power('1700'))),transactionId:45}
  meters.sample(other)
  assert.equal(read().powerW,0)
  meters.clear(start)
  meters.sample(other)
  assert.equal(read().powerW,1700)
})

test('Passive collection with real clocks never requires a reporting write',()=>{
  const m=createMeters()
  const timestamp=new Date().toISOString()
  m.sample(payload({timestamp,sampledValue:[power('0')]}))
  assert.equal(m.read().meter.powerW,0)
  assert.equal(m.read().reporting.state,'idle')
  assert.equal(m.busy,false)
})

test('Wall time, monotonic receipt age and first receipt each bound freshness even on replay',()=>{
  for (const skew of [-44000,0,5000]) {
    const {report,read,advance}=fixture()
    const sample=row(skew,power('3000'))
    const at=start+Math.min(0,skew)
    report(sample)
    assert.equal(read().at,at)
    const left=45000+at-start
    advance(left-1)
    report(sample)
    assert.equal(read().at,at)
    advance(1)
    assert.equal(read(),null)
    report(sample)
    assert.equal(read(),null)
    advance(-1000,0)
    assert.equal(read(),null)
  }
  const {report,read,advance}=fixture()
  report(row(0,power('2200')))
  advance(1,45000)
  assert.equal(read(),null)
  report(row(0,power('2200')))
  assert.equal(read(),null)
  report(row(1,power('100')))
  assert.equal(read().powerW,100)
})

test('A zero total cannot mask three complete phases reporting imported power',()=>{
  const {report,read}=fixture()
  report(row(0,power('0'),power('101','L1'),power('117','L2'),power('109','L3'),{value:'900'}))
  assert.equal(read().powerW,null)
  assert.equal(read().energyWh,900)
})

test('A contradictory single phase also prevents a total zero on the same outlet',()=>{
  const {report,read}=fixture()
  report(row(0,power('0'),power('505','L1')))
  assert.equal(read().powerW,null)
  assert.equal(read().phases.L1.powerW,505)
})
