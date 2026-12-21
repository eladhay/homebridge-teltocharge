'use strict'

const object=value=>value!==null && typeof value==='object' && !Array.isArray(value)
const fields=new Map([
  ['Energy.Active.Import.Register','energyWh'],['Current.Import','currentA'],
  ['Current.Offered','offeredA'],['Temperature','temperatureC'],
  ['Voltage','voltageV'],['Power.Active.Import','powerW']
])
const phases=new Set(['L1','L2','L3','N','L1-N','L2-N','L3-N','L1-L2','L2-L3','L3-L1'])
const contexts=new Set(['Sample.Periodic','Sample.Clock','Trigger'])
const locations=new Set(['Inlet','Outlet','Cable'])

function timestamp(value) {
  if (typeof value!=='string' || value.length>35) return NaN
  const date=/^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  // Date.parse normalizes some nonexistent days into the next month.
  if (!date || +date[3]>new Date(Date.UTC(+date[1],+date[2],0)).getUTCDate()) return NaN
  return Date.parse(value)
}

// Raw OCPP defaults apply only when omitted. The default unit is Wh, even
// for a non-default measurand. Never guess the unit from a plausible value.
function measurement(item) {
  if (!object(item)) return
  const {value,format='Raw',context='Sample.Periodic',measurand='Energy.Active.Import.Register',
    location='Outlet',unit='Wh',phase}=item
  const field=fields.get(measurand)
  if (!field || format!=='Raw' || !contexts.has(context) ||
      (phase!==undefined && !phases.has(phase)) ||
      (!locations.has(location) && !(location==='Body' && field==='temperatureC')) ||
      typeof value!=='string' || value.length>32 || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return
  let n=Number(value)
  if (field!=='temperatureC' && n<0) return
  switch (field) {
    case 'energyWh':
      if (unit==='kWh') n*=1000
      else if (unit!=='Wh') return
      break
    case 'powerW':
      if (unit==='kW') n*=1000
      else if (unit!=='W') return
      break
    case 'currentA':
    case 'offeredA':
      if (unit!=='A') return
      break
    case 'voltageV':
      if (unit!=='V') return
      break
    case 'temperatureC':
      if (phase!==undefined) return
      if (unit==='K') n-=273.15
      else if (unit==='Fahrenheit') n=(n-32)*5/9
      else if (unit!=='Celsius' && unit!=='Celcius') return
      if (n< -273.15) return
      break
  }
  if (!Number.isFinite(n) || Math.abs(n)>Number.MAX_SAFE_INTEGER) return
  return {field,phase,location,value:n===0?0:n}
}

// Evidence for the display of an already ended session only. Never publish
// a number, recover an ID or infer zero from missing/contradictory phases.
function stoppedSample(payload) {
  if (!Number.isSafeInteger(payload.transactionId)) return {issue:'missing or invalid reference'}
  if (payload.transactionId<1 || payload.transactionId>2147483647) return {issue:'reference outside issued range'}
  if (!Array.isArray(payload.meterValue) || payload.meterValue.length!==1) return {issue:'empty or batched report'}
  const row=payload.meterValue[0]
  const time=timestamp(row?.timestamp)
  if (!Number.isFinite(time)) return {issue:'invalid meter time'}
  if (!Array.isArray(row.sampledValue) || row.sampledValue.length>128) return {issue:'invalid readings'}
  const lines=new Set()
  let total=false,otherLocation=false,current=false,energy
  for (const item of row.sampledValue) {
    if (!object(item)) return {issue:'invalid reading'}
    if (item.measurand===undefined || item.measurand==='Energy.Active.Import.Register') {
      const register=measurement(item)
      if (!register || register.phase || register.location!=='Outlet' || energy!==undefined)
        return {issue:'ambiguous import register'}
      energy=register.value
      continue
    }
    if (!['Power.Active.Import','Current.Import'].includes(item.measurand)) continue
    const point=measurement(item)
    if (!point) return {issue:'invalid power or current'}
    if (point.field==='currentA') {
      if (point.value!==0) current=true
      continue
    }
    if (point.value!==0) return {issue:'nonzero active power'}
    if (point.location!=='Outlet') otherLocation=true
    else if (!point.phase) total=true
    else lines.add(point.phase)
  }
  // Match the monitor's complete, simultaneous three-phase check.
  if (current && energy===undefined) return {issue:'current without register'}
  if (total || ['L1','L2','L3'].every(line=>lines.has(line))) return {time,current,energy}
  return {issue:lines.size?'incomplete power phases':otherLocation?'no outlet power':'power absent'}
}
// One physical outlet. A rolling observation is never a Start receipt.
// Do not combine rows, billing samples, guessed units or unrelated phases.
const periodicSample=p=>outletSample(p,'Sample.Periodic')
const triggeredSample=p=>outletSample(p,'Trigger')
function outletSample(p,context){
  if(p?.connectorId!==1 || !Number.isSafeInteger(p.transactionId) || p.transactionId<1 ||
      p.transactionId>2147483647 || !Array.isArray(p.meterValue) || p.meterValue.length!==1)return
  const row=p.meterValue[0],t=timestamp(row?.timestamp)
  if(!Number.isSafeInteger(t) || !Array.isArray(row.sampledValue) || row.sampledValue.length>128)return
  const lines=new Map()
  let energy
  for(const item of row.sampledValue){
    if(!object(item) || (item.context??'Sample.Periodic')!==context)return
    const point=measurement(item)
    if(!point)return
    if(point.field==='energyWh'){
      if(energy!==undefined || point.phase || point.location!=='Outlet')return
      energy=point.value
    }
    if(point.field==='powerW'){
      if(point.location!=='Outlet' || lines.has(point.phase) ||
          (point.phase && !['L1','L2','L3'].includes(point.phase)))return
      lines.set(point.phase,point.value)
    }
  }
  if(energy===undefined)return
  const phases=['L1','L2','L3'].map(key=>lines.get(key))
  let power=lines.get(undefined)
  if(power===undefined){
    if(!phases.every(Number.isFinite))return
    power=phases.reduce((a,b)=>a+b,0)
  }else if(power===0?phases.some(x=>x>0):phases.every(x=>x===0))return
  if(!Number.isFinite(power) || power>Number.MAX_SAFE_INTEGER)return
  return {ref:p.transactionId,t,energy,power}
}
module.exports={object,fields,timestamp,measurement,stoppedSample,periodicSample,triggeredSample}
