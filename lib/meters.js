'use strict'
const {randomBytes}=require('node:crypto')

const FRESH=45000
const TIMEOUT=12000
const {object,fields,timestamp,measurement,stoppedSample}=require('./measurements')

function collector(now,clock) {
  let reading,minimum=0
  function clear(since) {
    // Wallboxes can timestamp the next status and the last power reading
    // in the same second. A replay at that time is ambiguous.
    const afterReading=reading?reading.time+1:0
    reading=undefined
    if (Number.isSafeInteger(since)) minimum=Math.max(minimum,since,afterReading)
  }
  function sample(payload) {
    // The server checks the transaction against Station before calling us.
    if (payload?.connectorId!==1 || !Number.isSafeInteger(payload.transactionId) ||
        payload.transactionId<=0 || (reading && reading.transaction!==payload.transactionId) ||
        !Array.isArray(payload.meterValue) || payload.meterValue.length>128) return
    const wall=now(),mono=clock()
    for (const row of payload.meterValue) {
      const time=timestamp(row?.timestamp)
      if (!Number.isFinite(time) || time<minimum || wall-time>=FRESH || time>wall+5000 ||
          (reading && time<reading.time) || !Array.isArray(row.sampledValue) || row.sampledValue.length>128) continue
      for (const item of row.sampledValue) {
        const point=measurement(item)
        if (!point) continue
        // A newer sample replaces the whole snapshot. Merging across timestamps
        // could invent a simultaneous load or give old values a fresh time.
        if (!reading || reading.time<time) {
          const at=Math.min(wall,time)
          reading={time,at,transaction:payload.transactionId,expires:mono+FRESH-(wall-at),points:new Map()}
        }
        const key=point.field+'-'+(point.phase??'')
        const previous=reading.points.get(key)
        if (previous===undefined) reading.points.set(key,point)
        else if (previous && (previous.value!==point.value || previous.location!==point.location))
          reading.points.set(key,null) // Contradictions stay unknown for this timestamp.
      }
    }
  }
  function read(strict=false) {
    if (!reading) return null
    const {at,points}=reading
    if (strict && [...points.values()].includes(null)) return null
    const age=now()-at
    if (age<0 || age>=FRESH || clock()>=reading.expires) reading.expired=true
    if (reading.expired) return null
    const result={at,energyWh:null,currentA:null,offeredA:null,temperatureC:null,voltageV:null,powerW:null}
    let any=false
    for (const point of points.values()) {
      if (!point) continue
      any=true
      const {phase,field,value}=point
      if (!phase) result[field]=value
      else {
        result.phases??={}
        result.phases[phase]??={}
        result.phases[phase][field]=value
      }
    }
    // Never add a total to its phases, sum currents or assume missing lines
    // carry zero. A disputed explicit total also blocks phase substitution.
    const lines=['L1','L2','L3'].map(phase=>points.get('powerW-'+phase))
    const totalPoint=points.get('powerW-')
    if (totalPoint) {
      const same=line=>line && line.location===totalPoint.location
      const inconsistent=totalPoint.value===0 ? lines.some(line=>same(line) && line.value>0) :
        lines.every(line=>same(line) && line.value===0)
      if (inconsistent) result.powerW=null
    }
    if (!points.has('powerW-')) {
      if (lines.every(line=>line && line.location===lines[0].location)) {
        const total=lines.reduce((sum,line)=>sum+line.value,0)
        if (total<=Number.MAX_SAFE_INTEGER) result.powerW=total
      }
    }
    return any?result:null
  }
  return {sample,read,clear}
}

// One isolated report. Never merge a connector observation with the
// session collector, even if a subsequent session references the same ID.
function pausedMeter(payload,proof,now,clock) {
  if (payload?.connectorId!==1 || payload.transactionId!==proof.ref) return null
  const {time,energy}=stoppedSample(payload)
  if (time!==proof.t || energy!==proof.energy || !Number.isFinite(energy)) return null
  const single=collector(now,clock)
  single.sample(payload)
  const result=single.read(true)
  return result?.at===time && result.energyWh===energy && result.powerW===0 ? result : null
}

const keys={list:'MeterValuesSampledData',interval:'MeterValueSampleInterval'}
const names=Object.keys(keys)
const stages=['original','listPending','expanded','intervalPending','enabled']
const same=(a,b)=>names.every(name=>a[name]===b[name])

// Limit both the stored original and any value that might later be sent.
// TeltoCharge documents 5..84600 seconds for this particular interval.
function validPair(pair) {
  if (!object(pair) || typeof pair.interval!=='string' || !/^\d{1,5}$/.test(pair.interval) ||
      +pair.interval<5 || +pair.interval>84600 ||
      typeof pair.list!=='string' || pair.list.length>192 || !/^[a-zA-Z., ]+$/.test(pair.list)) return false
  const values=pair.list.split(',').map(item=>item.trim())
  return values.every(item=>fields.has(item)) && new Set(values).size===values.length
}
function validRecord(record) {
  if (!validPair(record) || !stages.includes(record.stage)) return false
  return Object.hasOwn(record,'restoring')
    ? record.restoring===true && Object.keys(record).length===4
    : Object.keys(record).length===3
}
function settings(data) {
  if (!Array.isArray(data.configurationKey) || data.configurationKey.length!==2 ||
      (data.unknownKey!==undefined && (!Array.isArray(data.unknownKey) || data.unknownKey.length))) return
  const values={},locked={}
  for (const name of names) {
    const row=data.configurationKey.find(item=>item?.key===keys[name])
    if (!row || typeof row.readonly!=='boolean') return
    values[name]=row.value
    locked[name]=row.readonly
  }
  if (validPair(values)) return {values,locked}
}

// Enable in this order and restore in reverse. The only possible partial
// state is the expanded list at the original interval. For an interrupted
// write, accept either side of that one transition and nothing else.
function pathFor({list,interval}) {
  const original={list,interval}
  const prior=list.split(',').map(item=>item.trim())
  if (prior.length!==fields.size) list=prior.concat([...fields.keys()].filter(k=>!prior.includes(k))).join(',')
  return [original,{list,interval},{list,interval:+interval===15?interval:'15'}]
}
function matches(stage,path,current) {
  const index=stages.indexOf(stage)/2
  return same(current,path[Math.floor(index)]) || same(current,path[Math.ceil(index)])
}

function createMeters({send,now=Date.now,clock=()=>performance.now(),save,record,onVerifyTimeout}={}) {
  const meter=collector(now,clock)
  const invalid=record!=null && !validRecord(record)
  let saved=!invalid && record?{...record}:null
  let state=invalid?'storage':saved?'unverified':'idle'
  let op,pending,readOnly=null
  function read() {
    return {meter:meter.read(),reporting:{state,busy:!!op,canRestore:!!saved,readOnly}}
  }
  function finish(status) {
    state=status
    op=pending=undefined
  }
  function cancelWrites(){
    // A partially sent configuration must retain its recovery checkpoint.
    // A late reply may not advance it to another write on this connection.
    if(op && op.action!=='verify')finish('failed')
  }
  // The private host store is synchronous. A failed claim must prevent a
  // transmission. Failure to clear after a restore keeps the recovery path.
  function persist(next) {
    try {
      const result=save(next?{...next}:null)
      if (result?.then) {
        // An incompatible asynchronous store cannot confirm the checkpoint.
        // Consume a late rejection after reporting the immediate failure.
        Promise.resolve(result).catch(()=>{})
        throw Error('Synchronous storage required')
      }
      if (result===false) throw Error('Storage unavailable')
      saved=next
      return true
    } catch {
      finish('storage')
      return false
    }
  }
  function request(action) {
    if (op || invalid || !['enable','restore','verify'].includes(action) ||
        (!saved && action!=='enable')) return false
    // Persist the opt-out before even the initial read. An interrupted
    // restore must not revive monitoring on the next verified connection.
    if (action==='restore') {
      meter.clear()
      if (!saved.restoring && !persist({...saved,restoring:true})) return false
    }
    op={action,at:now(),mono:clock()}
    state='checking'
    readOnly=null
    return true
  }
  function expired() {
    const elapsed=now()-op.at
    if (elapsed>=0 && elapsed<TIMEOUT && clock()-op.mono<TIMEOUT) return false
    const verify=op.action==='verify'
    finish('timeout')
    if (verify) onVerifyTimeout?.()
    return true
  }
  function tick({busy=false,verifyOnly=false}={}) {
    if (!op || expired() || busy || pending || (verifyOnly && op.action!=='verify')) return
    const {next}=op
    if (next && (!persist(next.record) || expired())) return
    const id='report-'+randomBytes(10).toString('hex')
    pending={id,write:!!next}
    op.at=now()
    op.mono=clock()
    const frame=next ? [2,id,'ChangeConfiguration',{key:keys[next.field],value:next.after[next.field]}]
      : [2,id,'GetConfiguration',{key:Object.values(keys)}]
    try {
      if (send(frame)===false) finish('failed')
    } catch { finish('failed') }
  }
  function plan(data) {
    const reply=settings(data)
    if (!reply) return finish('unsupported')
    const {values,locked}=reply
    readOnly=names.some(name=>locked[name])
    const path=pathFor(saved??values)
    // The charger may reorder its comma-separated list or add spaces.
    // validPair already guarantees unique, supported names. Normalize only
    // our expansion to all six. Even a six-item original must match exactly.
    if (saved && path[2].list!==path[0].list && values.list.split(',').length===fields.size)
      values.list=path[2].list
    if ((op.after && !same(values,op.after)) || (saved && !matches(saved.stage,path,values)))
      return finish('conflict')
    if (op.action==='verify') return finish(!saved.restoring && same(values,path[2])?'enabled':'unverified')
    const enabling=op.action==='enable'
    const target=path[enabling?2:0]
    if (same(values,target)) {
      if (persist(enabling?{...path[0],stage:'enabled'}:null)) finish(enabling?'enabled':'restored')
      return
    }
    // Preflight the complete change before sending either key.
    const changed=names.filter(name=>values[name]!==target[name])
    if (changed.some(name=>locked[name])) return finish('unsupported')
    const field=enabling?changed[0]:changed.at(-1)
    const stage=field==='list'?'listPending':'intervalPending'
    const before=same(values,path[0])?'original':same(values,path[2])?'enabled':'expanded'
    const record={...path[0],stage}
    if (!enabling) record.restoring=true
    op.next={field,before,record,after:{...values,[field]:target[field]}}
    state='writing'
  }
  function receive(frame) {
    if (!pending || !Array.isArray(frame) || frame[1]!==pending.id || ![3,4].includes(frame[0]) || expired()) return
    const {write}=pending
    pending=undefined
    op.at=now()
    op.mono=clock()
    const data=frame[2]
    if (frame[0]===4) return finish(['NotSupported','NotImplemented'].includes(data)?'unsupported':'failed')
    if (frame.length!==3 || !object(data)) return finish('failed')
    if (!write) return plan(data)
    if (Object.keys(data).length!==1) return finish('failed')
    if (data.status==='Rejected' || data.status==='NotSupported') {
      // A definite refusal rules out the attempted value. Do not treat a
      // later external change to that value as an interrupted write.
      if (persist({...saved,stage:op.next.before}))
        finish(data.status==='Rejected'?'rejected':'unsupported')
      return
    }
    if (data.status==='RebootRequired') return finish('rebootRequired')
    if (data.status!=='Accepted') return finish('failed')
    op.after=op.next.after
    op.next=undefined
    state='verifying'
  }
  return {tick,receive,read,request,cancelWrites,sample:meter.sample,clear:meter.clear,get busy(){return !!op}}
}

module.exports={collector,createMeters,pausedMeter}
