'use strict'
const {randomBytes}=require('node:crypto')
const KEY='PlugAndChargeNoAuth'

// Only a dedicated host-local permit can authorize one specific change.
// Never retry a write after a transport error. Reconnects can read back.
function nativeMode(binding,station,send,log) {
  if (!binding.manual || !binding.nativeNoAuth) return {boot(){},tick(){},receive(){},down(){}}
  let request,stage='off',started,previous
  const reset=()=>{
    station.changingMode=false
    station.plugAndCharge=false
    request=undefined
    stage='off'
  }
  function call(action,payload) {
    const id='cfg-'+randomBytes(10).toString('hex')
    request={id,action,at:station.clock()}
    send([2,id,action,payload])
  }
  function read(){
    call('GetConfiguration',{key:[KEY]})
  }
  function boot() {
    reset()
    if(!station.verified)return
    started=station.clock()
    stage='read'
  }
  function tick() {
    if(!station.verified)return reset()
    if(request && station.clock()-request.at>12000){
      const write=request.action==='ChangeConfiguration'
      request=undefined
      stage=write?'verify':'off'
      log.warn('Plug and charge request timed out. No write retry.')
      if(write) read()
      else station.changingMode=false
      return
    }
    if (request || station.pending) return
    if (stage==='read' && station.clock()-started>=1000) {
      stage='initial'
      read()
    } else if (stage==='ready'){
      const state=station.read()
      const idle=['Preparing','Available'].includes(state.status) ||
        (previous!=='0' && state.status==='Finishing')
      if (!idle || station.transaction || station.meterReference ||
          state.uncertain || state.pending || station.waitingBlocked) return
      stage='off'
      const next=previous==='1'?'2':'1'
      if(!binding.consumeNativePermit?.(previous,next))return
      stage='write'
      station.changingMode=true
      station.plugAndCharge=false
      log.info(previous==='0'?'Plug and charge enable request sent once.':
        'Plug and charge mode '+previous+' to '+next+' requested once.')
      call('ChangeConfiguration',{key:KEY,value:next})
    }
  }
  function receive(frame){
    if(!request || !station.verified || ![3,4].includes(frame[0]) || frame[1]!==request.id)return
    const write=request.action==='ChangeConfiguration'
    request=undefined
    const data=frame[0]===3 ? frame[2] : null
    if(write){
      const result=['Accepted','Rejected','NotSupported','RebootRequired'].includes(data?.status)
        ? data.status : 'Unconfirmed'
      log.info('Plug and charge write result '+result+'.')
      stage='verify'
      read()
      return
    }
    const rows=Array.isArray(data?.configurationKey)?data.configurationKey.filter(x=>x?.key===KEY):[]
    station.changingMode=false
    const item=rows.length===1?rows[0]:null
    const check=stage==='verify'
    stage='off'
    if(!item || typeof item.readonly!=='boolean' || !['0','1','2'].includes(item.value) ||
        (data.unknownKey!==undefined && (!Array.isArray(data.unknownKey)||data.unknownKey.includes(KEY)))){
      log.warn('Plug and charge value unavailable or unsupported. No setting assumed.')
      return
    }
    station.plugAndCharge=item.value==='1' || (binding.allowDefaultId===true && item.value==='2')
    log.info('Plug and charge verified value '+item.value+(item.readonly?' read-only.':' writable.'))
    if (!check && !item.readonly && (item.value==='0' || binding.allowDefaultId===true)){
      stage='ready'
      previous=item.value
    }
  }
  return {boot,tick,receive,down:reset,get busy(){return !!request}}
}
module.exports={nativeMode}
