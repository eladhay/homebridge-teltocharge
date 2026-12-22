'use strict'
const {cleanMeter}=require('./monitor')
const {homeValue}=require('./station')

// Use only the bridge's own Matter API. Loading this file on Homebridge 1
// must not load matter.js, create a listener or change the HAP outlet.
const ID='homebridge-teltocharge'
const ALIAS='TeltoCharge'
const INFO='bridgedDeviceBasicInformation'
const POWER='electricalPowerMeasurement'
const ENERGY='electricalEnergyMeasurement'
const MAX_AGE=45000
const inactive={update(){},close(){},ready:Promise.resolve(false)}

function milli(value) {
  if (!Number.isFinite(value) || value<0) return null
  const scaled=Math.round(value*1000)
  return Number.isSafeInteger(scaled) ? scaled : null
}

function readings(sample) {
  const energy=milli(sample?.energyWh)
  return {
    [POWER]:{activePower:milli(sample?.powerW),voltage:milli(sample?.voltageV),
      activeCurrent:milli(sample?.currentA)},
    [ENERGY]:{cumulativeEnergyImported:energy===null?null:{energy}}
  }
}

// Homebridge can restore endpoints before didFinishLaunching. Keep the
// identity (including the user's room and automations) through a bad bind.
function deactivateMatter(api,cached,log) {
  return clearReadings(api,cached,log,'startup')
}

// Use only local phase and field labels. A host error can contain private
// details. Collect all failures in one warning, even across cached outlets.
const fieldNames={[INFO]:'reachability',[POWER]:'power',[ENERGY]:'energy'}
async function clearReadings(api,cached,log,phase) {
  if (!cached?.length) return
  const failed=new Set()
  try {
    if (!api.isMatterEnabled?.() || !api.matter || api.isMatterExternalsOnly?.()) return
    for (const {UUID} of cached) {
      if (!UUID) continue
      for (const [cluster,value] of Object.entries({[INFO]:{reachable:false},...readings(null)})) {
        try { await api.matter.updateAccessoryState(UUID,cluster,value) }
        catch { failed.add(fieldNames[cluster]) }
      }
    }
  } catch { failed.add('host API') }
  if (failed.size) log.warn('Could not clear all cached Matter outlet readings during '+phase+' ('+[...failed].join(', ')+').')
}

// The regular Homebridge handler receives only a UUID and optional part ID.
// The bridge UI can call it too. A behavior composed from the host's outlet
// type can inspect the actual matter.js invocation, independent of its args.
// Require a completed unicast CASE session on a commissioned bridge. The
// Matter stack checks command access rights before invoking the behavior.
function commissioned(context) {
  const session=context?.session
  return context?.command===true && context.offline===false && context.node?.lifecycle?.isCommissioned===true &&
    session?.isSecure===true && session.isPase===false && session.isEstablishing===false &&
    session.isClosing===false && session.isClosed===false && context.exchange?.session===session &&
    Number.isInteger(context.fabric) && context.fabric>0 && context.fabric===session.fabric?.fabricIndex &&
    session.fabric.isDeleting===false &&
    context.node.state?.commissioning?.fabrics?.[context.fabric]?.fabricIndex===context.fabric &&
    context.subject?.kind==='node' && context.subject.id!=null && context.subject.id===session.peerNodeId
}

function createMatter({api,log,config,station,uid,name,product,cached=[]}) {
  if (config?.matterOutlet!==true || config.mode!=='manual') {
    deactivateMatter(api,cached,log)
    return inactive
  }

  let matter,UUID,deviceType,installed=false,registered=false,closed=false
  let current,expiry,publishing,correction,dirty=false,failed=false
  const sent=new Map()
  // Continue trying every cluster, even during a prolonged host failure.
  // Re-arm notices only after confirming an entire current publication.
  let updateWarned=false,clearWarned=false
  const clearLog={warn(message){
    if (!clearWarned) log.warn(message)
    clearWarned=true
  }}

  async function command(control,value) {
    const {context}=control
    if (closed || !registered || station.manual!==true || config.mode!=='manual' ||
        config.matterOutlet!==true || api.isMatterEnabled?.()!==true || !commissioned(context))
      throw new matter.status.PermissionDenied('A commissioned controller and manual control are required.')
    // Keep Stop available to a verified controller during a reporting
    // failure. Station also uses it to revoke an outstanding Start grant.
    if (value && (failed || !sent.has(INFO)))
      throw new matter.status.InvalidInState('Waiting for the charger state.')
    try {
      // Acknowledge an unplugged tap by reporting the existing Off value.
      // Equal-value writes alone may be suppressed by Matter. Never pulse On,
      // queue a Start or reinterpret a failed write after the cable changes.
      if (value && sent.get(INFO)===JSON.stringify({reachable:true}) &&
          sent.get('onOff')===JSON.stringify({onOff:false}) &&
          typeof control.markChanged==='function' && control.state.onOff===false &&
          station.isUnplugged?.()) {
        control.markChanged('onOff')
        return
      }
      // This is the same guarded, single-attempt operation as HAP. Its
      // notifications publish the actual result, including late changes.
      await station.write(value,()=>!closed && registered && config.mode==='manual' &&
        config.matterOutlet===true && api.isMatterEnabled?.()===true && commissioned(context))
      if (closed || station.read().on!==value) throw Error('unknown')
    } catch (error) {
      if (error?.message==='busy') throw new matter.status.Busy()
      // Reconcile the endpoint once the failed handler has unwound. A
      // second tap must never schedule another physical request here.
      if (!closed && !correction) correction=setImmediate(()=>{
        correction=undefined
        if (closed || !registered) return
        const latest=station.read()
        if (latest.pending) return
        sent.delete('onOff')
        sent.delete(INFO)
        update(latest,current?.sample)
      })
      if (['unsupported','rejected','unconfirmed'].includes(error?.message))
        throw new matter.status.InvalidInState('Check the car and session status.')
      log.warn('Matter session command unconfirmed. Check the car before any further action.')
      throw new matter.status.Failure('Session command unconfirmed.')
    }
  }

  function refuse() {
    throw new matter.status.InvalidAction('Use explicit On or Off for the charger.')
  }

  try {
    if (api.isMatterEnabled?.()!==true || api.isMatterExternalsOnly?.() ||
        !api.versionGreaterOrEqual?.('2.5.1')) throw Error('unavailable')
    matter=api.matter
    const outlet=matter.deviceTypes.OnOffOutlet
    UUID=matter.uuid.generate(ID+'/matter/'+uid)
    // Keep Homebridge's attribute updates independent of commands. In
    // particular, never interpret restored On, Toggle or a scene as Start.
    class SessionControl extends outlet.behaviors.onOff {
      // Attributes are published from Station, never set in these commands.
      // Off must be able to cancel a pending On before it sends Start.
      static lockOnInvoke=false
      async initialize() {
        await super.initialize()
        installed=true
      }
      on() { return command(this,true) }
      off() { return command(this,false) }
      toggle() { refuse() }
      onWithTimedOff() { refuse() }
      onWithRecallGlobalScene() { refuse() }
      offWithEffect() { refuse() }
    }
    class NoRecall extends outlet.behaviors.scenesManagement {
      recallScene() { refuse() }
    }
    // Homebridge starts the basic-information cluster as reachable and
    // restores cached readings. Start offline until fresh state is pushed.
    // Including this behavior on the outlet also distinguishes our live
    // composition from a cache restore built from the base outlet type.
    class OfflineAtBoot extends matter.deviceTypes.BridgedNode.behaviors.bridgedDeviceBasicInformation {
      async initialize() {
        this.state.reachable=false
        await super.initialize()
      }
    }
    deviceType=outlet.with(SessionControl,NoRecall,OfflineAtBoot)
  } catch {
    deactivateMatter(api,cached,log)
    log.warn('Matter outlet unavailable. Enable bridged Matter on Homebridge 2.5.1 or later.')
    return inactive
  }

  async function publish() {
    let superseded=false
    while (dirty) {
      dirty=false
      try {
        const {sample}=current
        // A short-lived observation may expire while an older host
        // update is in progress. Never carry a sample across that gap.
        const refresh=current.state.stopDisplay || current.state.displayPaused ||
          current.state.displayLoadAt!==undefined
        const state=refresh?station.read():current.state
        const brief=state.stopDisplay?'stopDisplay':state.displayPaused?'displayPaused':
          state.displayLoadAt!==undefined?'displayLoadAt':null
        const on=closed?null:homeValue(state,'on')
        const reachable=typeof on==='boolean' && typeof homeValue(state,'inUse')==='boolean'
        const now=Date.now()
        // A provisional power reading is authorized for this exact
        // observation only. Never reuse it as an ordinary session sample.
        let fresh=null
        if (reachable && sample?.observed===true) {
          if (brief==='displayLoadAt' && state.displayLoadAt===sample.at &&
              now-sample.at<30000 && sample.powerW>0)
            fresh=cleanMeter({at:sample.at,powerW:sample.powerW},now)
        } else if (reachable && !state.uncertain && !refresh) fresh=cleanMeter(sample,now)
        clearTimeout(expiry)
        if (fresh) {
          expiry=setTimeout(()=>{
            if (!closed && current.sample===sample) return update(station.read(),null)
          },(sample.observed?30000:MAX_AGE)-(now-fresh.at))
          expiry.unref()
        }
        const fields=readings(fresh)
        // Never assume the controller retained the switch through an
        // outage. Reassert and read it back before restoring reachability.
        if (!reachable) sent.delete('onOff')
        // Hide the outlet before invalidating its state. Restore reachability
        // only after all live readings have replaced the cached values.
        const values=!reachable ? {[INFO]:{reachable:false},...fields}
          : brief ? {...fields,onOff:{onOff:on},[INFO]:{reachable:true}}
          : {onOff:{onOff:on},...fields,[INFO]:{reachable:true}}
        for (const [cluster,value] of Object.entries(values)) {
          if (dirty) break
          if (!closed && brief && (cluster==='onOff' || cluster===INFO)) {
            // Clearing measurements can take longer than the rest of the
            // display window. An older snapshot cannot grant a new window.
            const latest=station.read()
            if (latest[brief]!==state[brief]) {
              current={state:latest,sample:null}
              dirty=true
              break
            }
          }
          const key=JSON.stringify(value)
          if (sent.get(cluster)===key) continue
          await matter.updateAccessoryState(UUID,cluster,value)
          // The Homebridge API can resolve even when its server skipped
          // registration or refused a write. Read the actual endpoint back.
          const observed=await matter.getAccessoryState(UUID,cluster)
          for (const [field,expected] of Object.entries(value)) {
            const actual=observed?.[field]
            if (expected?.energy!==undefined ? actual?.energy!==expected.energy : actual!==expected)
              throw Error('unconfirmed')
          }
          sent.set(cluster,key)
        }
        if (!dirty) {
          if (updateWarned && !closed) log.info?.('Matter state updates resumed.')
          failed=updateWarned=clearWarned=false
        }
      } catch {
        sent.clear()
        // A fresher report arrived while Homebridge was checking the old
        // one. Verify that report once before dropping the endpoint. Block
        // new Starts until read-back passes. Never retry a station command.
        if (dirty && !failed && !closed) {
          superseded=failed=true
          continue
        }
        if (!updateWarned && !closed) {
          log.warn('Matter state update failed. Waiting for the next charger report.')
          updateWarned=true
        }
        superseded=false
        failed=true
        await clearReadings(api,[{UUID}],clearLog,closed?'shutdown':'live update')
      }
    }
  }

  function update(state,sample) {
    if (closed) return
    current={state,sample}
    dirty=true
    if (!registered) return
    return schedule()
  }

  function schedule() {
    if (!publishing) {
      publishing=Promise.resolve().then(publish).finally(()=>{
        publishing=undefined
        if (dirty) return schedule()
      })
    }
    return publishing
  }

  async function start() {
    try {
      await deactivateMatter(api,cached,clearLog)
      if (closed) return false
      await matter.registerPlatformAccessories(ID,ALIAS,[{
        UUID,deviceType,displayName:name,manufacturer:product?.manufacturer??'Teltonika',
        model:product?.model??'TeltoCharge EVC121',
        serialNumber:UUID.slice(0,12),context:{},
        clusters:{onOff:{onOff:false},...readings(null)}
      }])
      if (!installed) {
        if (await matter.getAccessoryState(UUID,INFO)) await clearReadings(api,[{UUID}],clearLog,'registration cleanup')
        throw Error('missing control behavior')
      }
      registered=true
      if (!current) current={state:station.read(),sample:null}
      dirty=true
      await schedule()
      return !closed && !failed
    } catch {
      registered=false
      if (!closed) log.warn('Matter outlet registration failed. Check the bridge Matter configuration.')
      await clearReadings(api,cached,log,'registration cleanup')
      return false
    }
  }
  function close() {
    closed=true
    clearImmediate(correction)
    clearTimeout(expiry)
    dirty=true
    if (registered) return schedule()
  }
  return {update,close,ready:start()}
}

module.exports={createMatter,deactivateMatter}
