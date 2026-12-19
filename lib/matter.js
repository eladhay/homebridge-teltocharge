'use strict'
const {cleanMeter}=require('./monitor')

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
async function deactivateMatter(api,cached,log) {
  if (!cached?.length) return
  try {
    if (!api.isMatterEnabled?.() || !api.matter || api.isMatterExternalsOnly?.()) return
    for (const {UUID} of cached) {
      if (!UUID) continue
      for (const [cluster,value] of Object.entries({[INFO]:{reachable:false},...readings(null)})) {
        try { await api.matter.updateAccessoryState(UUID,cluster,value) }
        catch { log.warn('Could not clear a cached Matter outlet reading.') }
      }
    }
  } catch { log.warn('Could not deactivate a cached Matter outlet.') }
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

function createMatter({api,log,config,station,uid,name,cached=[],homeValue=(state,key)=>state[key]}) {
  if (config?.matterOutlet!==true || config.mode!=='manual') {
    deactivateMatter(api,cached,log)
    return inactive
  }

  let matter,UUID,deviceType,installed=false,registered=false,closed=false
  let current,expiry,publishing,dirty=false,failed=false
  const sent=new Map()

  async function command(context,value) {
    if (closed || !registered || station.manual!==true || config.mode!=='manual' ||
        config.matterOutlet!==true || api.isMatterEnabled?.()!==true || !commissioned(context))
      throw new matter.status.PermissionDenied('A commissioned controller and manual control are required.')
    // Keep Stop available to a verified controller during a reporting
    // failure. Station also uses it to revoke an outstanding Start grant.
    if (value && (failed || !sent.has(INFO)))
      throw new matter.status.InvalidInState('Waiting for the charger state.')
    try {
      // This is the same guarded, single-attempt operation as HAP. Its
      // notifications publish the actual result, including late changes.
      await station.write(value)
      if (closed || station.read().on!==value) throw Error('unknown')
    } catch (error) {
      if (error?.message==='busy') throw new matter.status.Busy()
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
      async initialize() {
        await super.initialize()
        installed=true
      }
      on() { return command(this.context,true) }
      off() { return command(this.context,false) }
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
    while (dirty) {
      dirty=false
      try {
        const {state,sample}=current
        const on=closed?null:homeValue(state,'on')
        const reachable=typeof on==='boolean' && typeof state.inUse==='boolean' && !state.uncertain
        const now=Date.now()
        const fresh=reachable?cleanMeter(sample,now):null
        clearTimeout(expiry)
        if (fresh) {
          expiry=setTimeout(()=>{
            if (!closed && current.sample===sample) return update(station.read(),null)
          },MAX_AGE-(now-fresh.at))
          expiry.unref()
        }
        const fields=readings(fresh)
        // Hide the outlet before invalidating its state. Restore reachability
        // only after all live readings have replaced the cached values.
        const values=reachable ? {onOff:{onOff:on},...fields,[INFO]:{reachable:true}}
          : {[INFO]:{reachable:false},...fields}
        for (const [cluster,value] of Object.entries(values)) {
          if (dirty) break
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
        failed=false
      } catch {
        sent.clear()
        if (!failed && !closed) log.warn('Matter state update failed. Waiting for the next charger report.')
        failed=true
        await deactivateMatter(api,[{UUID}],log)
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
      await deactivateMatter(api,cached,log)
      if (closed) return false
      await matter.registerPlatformAccessories(ID,ALIAS,[{
        UUID,deviceType,displayName:name,manufacturer:'Teltonika',
        model:'TeltoCharge EVC121',
        serialNumber:UUID.slice(0,12),context:{},
        clusters:{onOff:{onOff:false},...readings(null)}
      }])
      if (!installed) {
        if (await matter.getAccessoryState(UUID,INFO)) await deactivateMatter(api,[{UUID}],log)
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
      await deactivateMatter(api,cached,log)
      return false
    }
  }
  function close() {
    closed=true
    clearTimeout(expiry)
    dirty=true
    if (registered) return schedule()
  }
  return {update,close,ready:start()}
}

module.exports={createMatter,deactivateMatter}
