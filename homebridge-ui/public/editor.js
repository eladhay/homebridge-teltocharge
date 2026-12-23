'use strict'
;(()=>{
  const steps=['Start','Bridge','Security','Phone','Checks','Access','Home']
  const generic=profile=>profile?.chargerProfile==='ocpp16j'
  const html=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
  const failure=code=>{throw Error(code)}
  function blocks(data) {
    if(!Array.isArray(data)||data.length>1)failure('MULTIPLE')
    if(!data.length)return []
    const x=data[0]
    if(!x || typeof x!=='object'||Array.isArray(x)||x.accessory||x.plugin_map||
      ![undefined,'TeltoCharge','homebridge-teltocharge.TeltoCharge'].includes(x.platform)||
      ![undefined,false,true].includes(x.matterOutlet)||
      ![undefined,'off','demo','inspect','manual'].includes(x.mode))failure('HOST')
    return [{...x,platform:x.platform||'TeltoCharge'}]
  }
  function build(data,s,mode,name,confirmed=false) {
    const prior=blocks(data)[0]||{platform:'TeltoCharge'}
    if(typeof name!=='string'||!name.trim()||name.length>48||/[\x00-\x1f\x7f]/.test(name))failure('NAME')
    if(!['inspect','manual','off','demo'].includes(mode))failure('INVALID_MODE')
    const live=['inspect','manual'].includes(mode)
    if(live&&(!s.configured||mode!==s.mode||!s.address||!s.port))failure('STALE')
    if(mode==='manual'&&(!s.child||(!s.aligned&&!confirmed)))failure('REACTIVATE')
    return [{...prior,name:name.trim(),mode,...(live?{bindAddress:s.address,port:s.port}:{})}]
  }
  // Matter has its own review. A pending name edit, a profile mismatch or a
  // draft Access choice must never activate or rewrite anything else here.
  function buildMatter(data,s,enabled) {
    const prior=blocks(data)[0]
    if(!prior||typeof enabled!=='boolean'||(prior.matterOutlet===true)!==s.hostMatterOutlet||
      (prior.mode??'off')!==s.hostMode)failure('STALE')
    if(enabled===s.hostMatterOutlet)failure('NO_CHANGE')
    if(enabled&&(!s.configured||!s.child||!s.aligned||s.mode!=='manual'||prior.mode!=='manual'))failure('VERIFY')
    return [{...prior,matterOutlet:enabled}]
  }
  const waitForStatus='Keep the car unplugged. Wait in Checks for a new Available report from the charger, then refresh. Access changes need a report no more than 15 seconds old.'
  const connectorAge=(l,now=Date.now())=>Number.isSafeInteger(l?.connectorAt) && l.connectorAt>0 &&
    l.connectorAt<=l.at && l.at<=now?now-l.connectorAt:Infinity
  function connectorLabel(l) {
    const now=Date.now()
    if(meterSession(l,now))return 'Connector status unknown · Meter report '+Math.ceil((now-l.meterAt)/1000)+' s ago'
    const age=connectorAge(l)
    return Number.isFinite(age)?'Charger report '+Math.ceil(age/1000)+' s ago':'Charger report age unknown'
  }
  function offlineDiagnostics(settings) {
    const labels={
      LocalAuthorizeOffline:'Local checks while offline',
      AllowOfflineTxForUnknownId:'Unknown IDs allowed offline',
      AuthorizationCacheEnabled:'Cached authorizations',
      LocalAuthListEnabled:'Local authorization list',
      LocalPreAuthorize:'Local checks before the server replies'
    }
    const rows=Object.entries(labels).map(([key,label])=>{
      const value=settings?.[key]
      const result=value===true?'Enabled':value===false?'Disabled':'Unknown'
      return `<div class="copyLine"><div>${label}<code>${key}</code></div><strong>${result}</strong></div>`
    })
    return `<details id="tc-offline"><summary>Offline authorization settings · Read only</summary>
      <p>These settings come from the charger. They cannot confirm how it will behave if the bridge goes offline.</p>
      ${rows.join('')}
      <small>Missing, unsupported or timed-out readings stay unknown. This check leaves all five settings unchanged.</small></details>`
  }
  function sessionLine(l,connector=l.connector,resume=false) {
    if(connector==='Unknown'){
      if(confirmedEnd(l))return 'Home Stop confirmed'
      if(meterSession(l))return 'Session confirmed by meter reports · '+(l.pending?'Request pending':'Stop available')
      return 'Session status unknown'+(l.pending?' · Request pending':'')
    }
    const session=l.session?(l.recovered?'Session recovered':'Session confirmed'):
      connector==='Charging'?'Charger reports charging':'No confirmed session'
    const control=l.pending?'Request pending':l.canStop?'Stop available':
      resume?'Start available in Home · Stop unavailable':
      l.session||l.uncertain||connector==='Charging'?'Stop unavailable':l.canStart?'Start available':'Controls idle'
    return session+' · '+control
  }
  const metrics=[
    ['powerW','Power','W'],['energyWh','Energy register','Wh'],
    ['currentA','Current drawn','A'],['offeredA','Current offered','A'],
    ['voltageV','Voltage','V'],['temperatureC','Temperature','°C']
  ]
  const phaseNames=['L1','L2','L3','N','L1-N','L2-N','L3-N','L1-L2','L2-L3','L3-L1']
  const activeConnectors=['Charging','SuspendedEV','SuspendedEVSE']
  const idleConnectors=['Available','Preparing','Finishing']
  const connectorLifetime=120000
  const meterLifetime=45000
  const connectorMeterLifetime=30000
  const format=new Intl.NumberFormat(undefined,{maximumSignificantDigits:9})
  const currentReport=(l,now)=>Number.isSafeInteger(l?.at)&&l.at>0&&l.at<=now&&now-l.at<=15000
  const available=(l,now)=>currentReport(l,now)&&l.listening===true&&l.authenticated===true&&l.identified===true&&!l.error
  function confirmedEnd(l,now=Date.now()){
    return available(l,now)&&l.stopDisplay===true&&Number.isSafeInteger(l.stopDisplayUntil)&&
      l.stopDisplayUntil>now&&l.stopDisplayUntil<=l.at+90000&&l.connector==='Unknown'&&l.connectorAt===null&&
      l.session===false&&l.uncertain===false&&l.pending===false&&l.canStart===false&&l.canStop===false&&
      !l.unconfirmed&&!l.sessionMismatch&&!l.meterBacked&&!l.meter&&!l.connectorMeter
  }
  // The bridge can confirm the transaction even when the charger withholds
  // its status. Keep the evidence clock independent of optional live power.
  function meterSession(l,now=Date.now()){
    return available(l,now)&&l.meterBacked===true&&l.connector==='Unknown'&&l.connectorAt===null&&
      l.session===true&&l.recovered===true&&l.uncertain===false&&l.canStart===false&&
      (l.pending===true||l.pending===false&&l.canStop===true)&&
      Number.isSafeInteger(l.meterAt)&&l.meterAt>0&&l.meterAt<=l.at&&now-l.meterAt<meterLifetime
  }
  function connectionIssue(l,now){
    if(!currentReport(l,now))return 'No update'
    if(l.error==='disconnected')return 'Offline'
    if(l.error==='stopped')return 'Stopped'
    return l.error?'Check setup':'Waiting'
  }
  function currentConnector(l,now=Date.now()){
    if(!available(l,now))return 'Unknown'
    // Match Station.read(). A station fault can arrive without a connector timestamp.
    if(activeConnectors.includes(l.connector)||idleConnectors.includes(l.connector))
      return connectorAge(l,now)<connectorLifetime?l.connector:'Unknown'
    return ['Faulted','Unavailable','Reserved'].includes(l.connector)?l.connector:'Unknown'
  }
  const pauseLabel=connector=>connector==='SuspendedEV'?'Paused by the car':connector==='SuspendedEVSE'?'Paused by the charger':''
  function canResume(s){
    const l=s.live
    return !generic(s)&&s.configured===true&&s.child===true&&s.aligned===true&&s.mode==='manual'&&s.hostMode==='manual'&&
      currentConnector(l)==='SuspendedEVSE'&&l.sessionMismatch===true&&l.displayStopped===true&&
      l.uncertain===true&&l.pending===false&&l.session===false&&l.canStart===true&&l.canStop===false&&
      ['new','matched'].includes(l.resume)
  }
  // Only the bridge can establish a flat register across multiple reports.
  // Keep this single sample separate from any transaction or control decision.
  function connectorOnly(l,now){
    return currentConnector(l,now)==='SuspendedEVSE'&&l.monitoring===true&&
      l.reporting?.state==='enabled'&&!l.reporting.busy&&l.session===false&&l.uncertain===true&&
      l.pending===false&&l.sessionMismatch===true&&l.displayStopped===true&&l.canStop===false
  }
  function connectorSample(l,now){
    const sample=l?.connectorMeter
    if(!sample||!connectorOnly(l,now)||!Number.isSafeInteger(sample.at)||sample.at<=0||sample.at>l.at||
      !Number.isFinite(sample.energyWh)||sample.energyWh<0)return null
    const phasePower=p=>sample.phases?.[p]?.powerW
    if(phaseNames.some(p=>phasePower(p)!=null&&phasePower(p)!==0))return null
    if(sample.powerW===0||sample.powerW==null&&['L1','L2','L3'].every(p=>phasePower(p)===0))return sample
    return null
  }
  function meterCheckNotice(l){
    if(l?.connector==='Unknown'&&!l.monitoring&&l.reconnect?.status==='rejected'&&
        ['timeout','unsupported','failed','conflict'].includes(l.reporting?.state))
      return 'Reporting settings could not be confirmed. This check cannot change settings.'
    if(l?.reporting?.state!=='timeout')return ''
    if(l.reporting.retry==='waiting')return 'The meter check timed out. The bridge will check again automatically when the connection is ready. No settings were changed.'
    if(l.reporting.retry==='ended')return 'Meter checks ended without confirmation. Check the connection and reporting settings. No settings were changed.'
    return ''
  }
  function commandWarning(l){
    const action=l?.unconfirmed==='start'?'Start':l?.unconfirmed==='stop'?'Stop':''
    return action?action+' was not confirmed. Check power in the vehicle and use its controls to stop if needed. The plugin will not retry automatically.':''
  }
  function connectorAdvice(s){
    const l=s.live
    if(!available(l,Date.now())||l.pending||currentConnector(l)!=='Unknown'||meterSession(l))return ''
    const read=l.reconnect
    let reason='Waiting for a fresh connector report.'
    if(!confirmedEnd(l)&&l.connector==='Unknown'&&read?.status==='rejected'){
      reason='The charger declined all three status requests'+(read.meter==='rejected'?' and the meter check.':'.')
      if(read.heartbeat===true)reason+=' A heartbeat confirms only the connection.'
      else if(read.phase==='quiet')reason+=' The bridge has paused optional checks to allow a heartbeat.'
      else if(read.phase==='checking')reason+=' The bridge is checking again.'
    }
    return reason+(s.mode==='manual'?' Home Start and Stop are unavailable. Check power in the vehicle and use its controls to stop if needed.':'')
  }
  function sessionAdvice(s){
    const l=s.live
    if(s.mode!=='manual'||!activeConnectors.includes(currentConnector(l))||
       l.session!==false||l.uncertain!==true||l.pending)return ''
    if(canResume(s)){
      const action=l.resume==='new'?
        'On in Home requests a new session only. The charger may decline. No command targets the unverified transaction.':
        'On in Home can end only the transaction Homebridge declined on this cable. It requests a new session only after the charger confirms the stop.'
      return action+' Charging may start immediately. Check power in the car and use its controls to stop if needed.'
    }
    const reason=l.sessionMismatch===true?'Homebridge can’t match the meter report to a known session.':'The session is uncertain.'
    const hint=l.displayStopped===true&&l.sessionMismatch===true&&l.connector==='SuspendedEVSE'?
      'Home can show Off after a confirmed stop and fresh zero-power readings. ':'Home may still show charging status. '
    const now=Date.now(),sample=connectorSample(l,now)
    const unavailable=sample&&now-sample.at<connectorMeterLifetime?'Start and Stop are unavailable. ':
      'Start, Stop and live readings are unavailable. '
    return 'The charger is connected. '+reason+' '+hint+unavailable+
      'Check power in the car and use its controls to stop if needed.'
  }
  function reading(value,unit) {
    if(!Number.isFinite(value))return '<span class="no-value" aria-label="Not reported">—</span>'
    const kilo=(unit==='W'||unit==='Wh')&&Math.abs(value)>=1000
    return `${format.format(kilo?value/1000:value)} <span>${kilo?'k':''}${unit}</span>`
  }
  function meterSnapshot(l,now=Date.now(),expiredAt=null,passive=false){
    const online=available(l,now)
    const active=online&&l.monitoring===true
    const session=active&&l.session===true&&!l.uncertain&&
      (activeConnectors.includes(currentConnector(l,now))||(!passive&&meterSession(l,now)))
    const connector=passive?null:connectorSample(l,now)
    const source=session?l.meter:connector
    const at=source?.at??(session||(!passive&&connectorOnly(l,now))?expiredAt:null)
    const dated=Number.isSafeInteger(at)&&at>0&&at<=now
    const lifetime=session?meterLifetime:connectorMeterLifetime
    const stale=dated&&now-at>=lifetime
    const sample=dated&&!stale?source:null
    const paused=online&&['SuspendedEV','SuspendedEVSE'].includes(l.connector)
    let hasData=false
    const tiles=metrics.map(([key,label,unit])=>{
      const byPhase=phaseNames.filter(p=>Number.isFinite(sample?.phases?.[p]?.[key]))
      const reported=Number.isFinite(sample?.[key])
      if(reported||byPhase.length)hasData=true
      // Only show an aggregate if the bridge supplied it. Per-phase currents
      // and voltages in particular cannot be added to obtain a line reading.
      const main=reported||!byPhase.length?`<dd>${reading(sample?.[key],unit)}</dd>`:''
      const rows=byPhase.map(p=>`<dd class="phase"><span>${p}</span><b>${reading(sample.phases[p][key],unit)}</b></dd>`)
      return `<div><dt>${label}</dt>${main}${rows.join('')}</div>`
    })
    const busy=online&&!passive&&l.reporting?.busy===true
    const missing=online&&!passive&&!active&&currentConnector(l,now)==='Unknown'&&!meterSession(l,now)
    const unverified=online&&!passive&&!active&&(meterCheckNotice(l)||
      (l.reporting?.state==='unverified'&&reportingText.unverified))
    const waiting=missing&&l.reporting?.state==='enabled'
    const state=!online?connectionIssue(l,now):busy&&!active?'Pending':unverified?'Unverified':waiting?'Waiting for status':!active?'Monitoring off':stale?'Stale':!hasData?'No readings':connector?'Connector only':paused?'Paused':'Fresh'
    const stamp=dated?`<time datetime="${new Date(at).toISOString()}">${html(new Date(at).toLocaleString())}</time>`:''
    const detail=!online?'No recent verified connection. Check the car directly.':
      busy&&!active?'Waiting for the charger to confirm its reporting settings.':
      unverified?unverified:waiting?'Reporting settings confirmed. Waiting for a current connector report.':
      !active?(passive?'Readings need Home control and a confirmed session.':'Open Reporting settings below to review live monitoring.'):
      stale?`Last sample ${stamp}. Readings expire after ${lifetime/1000} seconds.`:
      !session&&!connector?(passive?'Waiting for a confirmed session.':'Waiting for verified readings from the connector or a confirmed session.'):
      !hasData?(stamp?`No supported values in the sample at ${stamp}.`:'Waiting for a meter sample. The charger may report only during a session.'):
      `Sampled ${stamp} · ${Math.ceil((now-at)/1000)} s ago`+
      (connector?'. These readings do not confirm a session or enable Home controls.':'')
    return `<div class="split"><h3>Meter readings</h3>
        <span class="pill ${state==='Fresh'?'ok':stale||!online?'attention':''}" id="tc-meter-state" role="status">${state}</span></div>
      <small>${detail}</small>
      <dl id="tc-meter-values">${tiles.join('')}</dl>
      <small>A dash means no recent reading. ${session?'The charger’s energy register can differ from this session’s usage.':'The energy register shows the charger’s cumulative usage.'}</small>`
  }
  const reportingText={
    idle:'No change requested.',
    unverified:'The charger’s reporting settings have not been verified.',
    checking:'Reading the charger’s reporting settings…',
    writing:'Changing reporting on the charger…',
    verifying:'Checking what the charger saved…',
    enabled:'The charger confirmed all six measurements every 15 seconds.',
    restored:'The charger confirmed its original reporting settings.',
    unsupported:'The charger does not support the requested reporting settings.',
    conflict:'Reporting differs from the saved settings. Check the charger before making any changes.',
    rejected:'The charger rejected a reporting change. Check its settings before trying again.',
    timeout:'No confirmation from the charger. A change may have applied. Check before retrying.',
    rebootRequired:'The charger requested a reboot. The plugin will not restart it. Check the car first and follow the charger’s instructions.',
    storage:'The bridge could not verify its private reporting records. Check the child bridge logs.',
    failed:'Reporting could not be confirmed. Check the charger and the child bridge logs.'
  }
  function meterAccess(s,now=Date.now()){
    if(generic(s))return {reason:'This profile accepts readings already sent by the charger and leaves its settings unchanged.'}
    const l=s.live,r=l?.reporting
    if(!s.configured||!s.aligned||!s.child||s.mode!=='manual'||s.hostMode!=='manual')
      return {reason:'Finish setup and enable Home control on the dedicated child before changing reporting.'}
    if(!available(l,now)||!l.meterRevision||typeof l.meterRevision!=='string'||!r||
       !Object.hasOwn(reportingText,r.state)||typeof l.monitoring!=='boolean')
      return {reason:'Wait for a verified connection and a recent report from the child bridge.'}
    if(r.busy!==false||['checking','writing','verifying'].includes(r.state))
      return {reason:'Wait for the result before making another change.'}
    if(r.state==='storage')return {reason:'Check the private reporting record before making any changes.'}
    if(s.blocked||s.guard||s.queued||l.native?.rebootRequired||l.uncertain||l.pending||
       !(l.session===true?activeConnectors:idleConnectors).includes(l.connector))
      return {reason:'Resolve any pending changes or charger issues in Checks first.'}
    if(!Number.isSafeInteger(l.connectorAt)||l.connectorAt>now||now-l.connectorAt>=90000)
      return {reason:'Wait for a new connector report from the charger. This page updates automatically.'}
    return {enable:!l.monitoring,restore:r.canRestore===true}
  }
  function problem(s) {
    const l=s.live
    if(!s.configured)return 'Create the local connection in Security first.'
    if(!s.aligned)return 'The private settings and Homebridge differ. Stage the matching settings below, save and restart the dedicated bridge.'
    if(!s.child)return 'Assign TeltoCharge to its own child bridge. Save and restart Homebridge, then reopen this page.'
    if(!l)return 'No recent update. Check the child bridge logs, private file permissions, bridge address and port. Reopen after the bridge starts.'
    const warning=commandWarning(l)
    if(warning)return warning
    if(l.error)return ({
      tls:generic(s)?'TLS failed. Check the trusted root, IP address, WSS support and clocks on both devices.':'TLS failed. Check Level 2, the selected root, the IP in the URL and the date on both devices.',
      credentials:generic(s)?'Sign-in failed. Check the full URL and identity. '+passwordHint(s.passwordFormat):'Sign-in failed. Check the URL ending, case-sensitive identity and 40 hex characters.',
      identity:generic(s)?'Charger identity mismatch. Check the exact BootNotification vendor, model and serial number in Bridge.':'The charger did not match the saved serial or supported model. Check Device Info and correct the binding in Bridge.',
      port:'The listener could not start. Check whether the selected address and port are available.',
      disconnected:'The charger disconnected. Check Wi-Fi, OCPP and the address before trying another command.',
      stopped:'The child bridge stopped. Check its logs before starting it again.'
    })[l.error]
    if(!l.authenticated)return generic(s)?'Waiting for the charger. Check its OCPP settings and confirm both devices share a subnet.':'Waiting for TeltoCharge. Complete Save & Connect in the phone app. Check that the charger and server share a subnet.'
    if(!l.identified)return (generic(s)?'Connected. Waiting for BootNotification with the expected vendor, model and serial number.':
      'Connected. Waiting for a matching charger model and serial number. Upgrading an older installation? See the registration steps in the installation guide.')+
      (s.mode==='manual'?' Charging can begin during reconnection. Check power in the vehicle and use its controls to stop if needed.':'')
    if(l.pending)return 'Waiting for the charger to confirm the last action. Avoid another tap. Check the car directly.'
    if(!generic(s)&&l.native?.rebootRequired)return 'Card-free authorization is blocked. Review the pending change in Access before relying on this charger.'
    if(!generic(s)&&s.nativeNoAuth && l.native.state==='failed')return 'Unable to read card-free mode. Start is blocked. '+
      (l.canStop?'Stop is available.':'Stop is unavailable. Use the car to stop if needed.')+' Reconnect for a new check.'
    if(!generic(s)&&s.nativeNoAuth && ['checking','writing','verifying'].includes(l.native.state))return 'Checking the card-free setting. Wait for the verified result before continuing.'
    if(meterSession(l))return ''
    if(l.connector==='Unknown'||(s.mode==='manual'&&available(l,Date.now())&&currentConnector(l)==='Unknown'))
      return connectorAdvice(s)||'No fresh connector report yet.'
    if(['Faulted','Unavailable','Reserved'].includes(l.connector))return generic(s)?'The connector is unavailable. Check the charger and resolve the condition before testing.':'The connector is unavailable. Check the Teltonika app and resolve the condition before testing.'
    if(s.mode==='manual' && l.session && !l.canStop)return 'Stop is unavailable for this session. Use the vehicle controls to stop and confirm power has dropped.'
    if(l.uncertain || (l.connector==='Charging'&&!l.session&&s.mode==='manual'))
      return sessionAdvice(s)||'The session is uncertain. Use the car to stop if needed. The plugin will not guess a transaction ID.'
    if(l.connector!=='Available'&&s.mode==='inspect')return 'Inspect refuses charging. Unplug the car and wait for Available before enabling controls.'
    if(l.connector==='Available'&&connectorAge(l)>15000)return waitForStatus
    return ''
  }
  const ready=s=>s.live?.connector==='Available'&&s.live.identified&&s.live.listening&&s.live.authenticated&&
    connectorAge(s.live)<=15000&&!s.live.uncertain&&(!s.nativeNoAuth||s.live.native.verified===true||
      s.live.native.rebootRequired===true)&&!s.live.session&&!s.live.pending&&s.aligned&&s.child
  // Both HOOBS embeds supply an empty serverEnv and the bridge form. 5.1.17
  // also has Homebridge's Save helpers. Leave the host form in control.
  function isHoobsEditor(host,path) {
    const base='/ui/plugin-utils/homebridge-teltocharge/'
    return (path===base||path===base+'index.html')&&host?.plugin?.name==='homebridge-teltocharge'&&
      host.plugin.globalInstall===false&&Object.prototype.toString.call(host.serverEnv)==='[object Object]'&&
      host.serverEnv.formAuth===undefined&&Object.keys(host.serverEnv).length===0&&typeof host.showSchemaForm==='function'
  }
  // Homebridge replaces the entire plugin block. Keep the review local and
  // use the supported update/save pair only after the owner's final click.
  // The API offers no atomic compare-and-swap across simultaneous editors.
  async function saveReviewed(host,original,changed,validate,readBack) {
    if(typeof host.savePluginConfig!=='function'||typeof host.disableSaveButton!=='function')failure('HOST')
    const current=blocks(await limit(host.getPluginConfig()))
    if(JSON.stringify(original)!==JSON.stringify(current))failure('STALE')
    await validate()
    const canonical=data=>JSON.stringify(blocks(data).map(x=>({...x,platform:'TeltoCharge'})))
    const expected=canonical(changed)
    const response=await limit(host.updatePluginConfig(JSON.parse(JSON.stringify(changed))))
    const actual=Array.isArray(response)?response:await limit(host.getPluginConfig())
    if(canonical(actual)!==expected)failure('LOCKED')
    if(canonical(await limit(host.getPluginConfig()))!==expected)failure('LOCKED')
    await validate()
    try{
      await limit(host.savePluginConfig())
      await readBack()
    }catch{failure('SAVE_UNCERTAIN')}
  }
  async function checkHostSnapshot(config,state) {
    if(Boolean(config[0]?._bridge?.username)!==state.child)failure('STALE')
    if((config[0]?.matterOutlet===true)!==(state.hostMatterOutlet===true))failure('STALE')
    // Web Crypto is available in secure contexts and on localhost.
    if(window.crypto?.subtle){
      const data=new TextEncoder().encode(JSON.stringify(config))
      const hash=await window.crypto.subtle.digest('SHA-256',data)
      if(Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('')!==state.hostRevision)
        failure('STALE')
    }
  }
  // Answering these questions never probes the charger or grants permissions.
  // Only the live station checks can establish identity and readiness.
  const compatibilityQuestions=[
    {
      title:'One AC connector',
      question:'Does your charger have one AC connector numbered 1?',
      guide:'Look for one socket or attached cable. Check the connector number in the installer guide.',
      reason:'This profile needs one AC charger reporting connector 1. Dual outlets, fleets and shared charging services are outside its scope.'
    },
    {
      title:'Local OCPP server',
      question:'Can you set your own OCPP 1.6J server address?',
      guide:'Look for OCPP 1.6 JSON with a custom URL. Use Wi-Fi or Ethernet on the same private subnet as Homebridge.',
      reason:'Confirm the charger can reach a fixed local IPv4 address using ocpp1.6. A cellular connection alone, a locked cloud service or OCPP 2.x alone cannot reach this listener. Keep the port private.'
    },
    {
      title:'Secure sign-in',
      password:true,
      question:'Can it verify a local WSS server and sign in with HTTP Basic?',
      guide:'It must trust a private root certificate (PEM), validate the server’s IPv4 address and use its charge point identity as the username. How does it send the password?',
      reason:'Check the installer guide for private root import and IPv4 validation. DNS-only or client-certificate-only setups are unsupported. Text sends 40 literal characters. Hex decodes those same characters into 20 bytes. If the guide only says “password”, choose Not sure. Keep certificate checks enabled.'
    },
    {
      title:'Identity and status',
      question:'Does it report its identity and current connector status?',
      guide:'Look for the exact vendor, model and serial in the startup report. Check for Available while unplugged and Preparing before a remote start.',
      reason:'Check BootNotification in local diagnostics. The vendor and model can differ from the label on the charger. Connector 1 must send fresh StatusNotification reports, including timestamps after a reconnect without a new startup report.'
    },
    {
      title:'Charging controls',
      question:'Does it support remote Start and Stop, and can you stop from the car?',
      guide:'Look for both commands under OCPP. This profile accepts starts from Home only. It cannot authorize a card or start automatically on plug-in.',
      reason:'Check that StartTransaction returns the requested tag and StopTransaction uses the matching transaction ID. You also need a way to stop charging from the vehicle without Home.'
    }
  ]
  const formatIndex=compatibilityQuestions.findIndex(q=>q.password)
  const validFormat=value=>value==='text'||value==='hex'
  const meetsRequirement=(index,value)=>index===formatIndex?validFormat(value):value==='yes'
  // Older generic profiles always sent the password as text. New setups must
  // choose a format explicitly before they can reach Security.
  function formatLabel(value='text'){
    if(!validFormat(value))failure('PROFILE')
    return value==='hex'?'Hex':'Text'
  }
  const passwordHint=value=>formatLabel(value)+' · Enter all 40 characters. The charger '+
    (value==='hex'?'decodes them into 20 bytes':'sends them as literal text')+' for HTTP Basic.'
  function compatibility(answers) {
    if(!Array.isArray(answers))return 'Needs verification'
    if(compatibilityQuestions.some((_,i)=>answers[i]==='no'))return 'Currently unsupported'
    return answers.length===compatibilityQuestions.length&&
      compatibilityQuestions.every((_,i)=>Object.hasOwn(answers,i)&&meetsRequirement(i,answers[i]))
      ?'Looks compatible':'Needs verification'
  }
  if(typeof module!=='undefined'&&module.exports){
    module.exports={blocks,build,buildMatter,problem,ready,connectorLabel,sessionLine,meterSnapshot,meterAccess,
      offlineDiagnostics,isHoobsEditor,saveReviewed,compatibility,compatibilityQuestions}
    return
  }

  const host=window.homebridge
  const $=id=>document.getElementById('tc-'+id)
  const field=id=>$(id)?.value.trim()||''
  const yes=id=>$(id)?.checked===true
  const view=$('view')
  let s,original,name,screen=0,busy=false,staged=false,secret='',timer,refresh,expiry,sim='Waiting',polling=false,locked=false
  let expiredAt=null,settingsMarkup=''
  const draft={identity:'HomeCharger',address:'',port:'9443',serial:''}
  const isOcpp=()=>generic(s.configured?s:draft)
  // Separate from draft, which is eventually sent to the local setup worker.
  const quiz={answers:[],index:0}
  const needsCheck=()=>!s.configured&&isOcpp()&&
    (quiz.index!==null||compatibility(quiz.answers)!=='Looks compatible')
  const profileLabel='Generic OCPP 1.6J · Experimental'
  const guide=()=>isOcpp()?'OCPP':'Phone'
  const savedURL=()=>generic(s)?s.url+s.identity:s.url
  const err={
    HOST:'Open Plugin Config in Homebridge and check that the platform settings are valid.',
    LOGIN:'Enable Homebridge UI authentication before using the setup wizard.',
    MULTIPLE:'Keep exactly one TeltoCharge platform block. No settings were changed.',
    STALE:'Settings changed in another window. Close and reopen Plugin Config to review the current values.',
    STORAGE:'Check that Homebridge UI and the bridge use the same owner and storage folder. Other users must not have write access.',
    UNSAFE:'Check ownership, permissions and contents of the private commissioning files.',
    UNSAFE_DIRECTORY:'The teltocharge directory must be owned by the Homebridge service and have permissions 0700.',
    UNSAFE_FILE:'A private file has unexpected ownership or permissions. Use regular files with mode 0600.',
    BUSY:'Another setup is in progress. Wait for it to finish before reopening.',
    METER:'The reporting change could not be confirmed. Refresh Live monitoring and check the charger before trying again.',
    NO_CHANGE:'Change the Matter outlet option to review it.',
    INCOMPLETE:'A private profile is incomplete. Restore it from your backup before continuing.',
    INVALID_BINDING:'Check the existing private profile and TLS files. They have been left in place.',
    INVALID_TLS:'Certificate and key validation failed. Check your existing private files.',
    INVALID_BACKUP:'The previous credentials could not be verified. Review the local backup before continuing.',
    NETWORK:'Network interfaces could not be read. Check the server network.',
    PENDING:'Review the pending charger change in Access before editing.',
    OCCUPIED:'A target file is already present. Check the service folder before creating credentials.',
    TAG_CONFLICT:'Existing local tags conflict with this option. Preserve your current settings and review the private profile.',
    ADDRESS:'Select a private IPv4 address on this server. Use the same subnet as your charger.',
    PORT:'Use a whole port number from 1024 to 65535.',
    NAME:'Enter an accessory name between 1 and 48 characters.',
    IDENTITY:'Use 1–25 letters, digits, underscores or hyphens for the identity and serial number.',
    LABEL:'Enter the exact vendor and model. Use 1–20 printable ASCII characters in each field, without leading or trailing spaces.',
    PROFILE:'This action is unavailable for the selected charger profile. Review Bridge and reopen Plugin Config if the profile changed.',
    CERTIFICATE:'Certificate generation failed. Check that the Homebridge service can run OpenSSL or LibreSSL.',
    NEED_AVAILABLE:'Unplug the vehicle and wait for a fresh Available report with no pending session.',
    FRESH_STATUS:waitForStatus,
    VERIFY:'Save the settings, assign a dedicated child bridge and check the unplugged charger before enabling control.',
    CONSENT:'Review and confirm the conditions for this action.',
    REBOOT:'Check the new value after a confirmed charger reboot. Restarting Homebridge alone is insufficient.',
    REACTIVATE:'To restore a manual profile, confirm access on the Checks page with a dedicated child bridge. Otherwise use Access to return to inspection first.',
    RESTORE:'Review the original wallbox mode and confirm the rollback decision before removing card-free access.',
    CHECK_MODE:'Refresh Checks and confirm a writable mode. A second change requires a new connection.',
    COPY:'Select the displayed text and copy it manually. Your browser blocked automatic copying.',
    TIMEOUT:'Homebridge has not answered. Close and reopen Plugin Config to check what changed before retrying.',
    SAVING:'Review the staged settings before continuing.',
    SAVE_UNCERTAIN:'Homebridge could not confirm the saved settings. Close this window, check the child and reopen Plugin Config before trying again. No automatic retry was sent.',
    LOCKED:'Close and reopen the editor to review this change.',
    CORRECTION_LOCKED:'Correcting the charger identity is limited to a new inspection before enabling controls.'
  }
  function note(message='',bad=false) {
    $('note').hidden=!message
    $('note').textContent=message
    $('note').className=bad?'issue':''
  }
  function showError(e) {
    const code=e?.error?.code||e?.message
    if(['STALE','TIMEOUT','LOCKED','HOST','SAVE_UNCERTAIN'].includes(code)){
      locked=true
      host?.disableSaveButton?.()
    }
    if(screen===9&&code==='VERIFY')
      return note('Check the manual profile and wait for a verified connector report with no pending changes.',true)
    if(screen===9&&code==='BUSY')
      return note('Another change is in progress. Wait for its result in Reporting settings.',true)
    note(err[code]||'Unable to complete this step. Review the child bridge logs and reopen settings before trying again.',true)
  }
  async function limit(p) {
    let t
    try{return await Promise.race([p,new Promise((_,reject)=>{
      t=setTimeout(()=>reject(Error('TIMEOUT')),45000)
    })])} finally {clearTimeout(t)}
  }
  const request=(path,data={})=>limit(host.request('/'+path,{revision:s?.revision,hostRevision:s?.hostRevision,...data}))
  const button=(action,text,kind='',disabled=false)=>`<button type="button" class="${kind}" data-action="${action}" ${disabled?'disabled':''}>${html(text)}</button>`
  const go=(n,text,kind='')=>button('step-'+n,text,kind)
  const actions=(...items)=>'<div class="buttons">'+items.join('')+'</div>'
  const box=(body,kind='box')=>`<div class="${kind}">${body}</div>`
  const msg=(body,kind='notice')=>box(body,'note '+kind)
  const heading=(title,desc)=>`<div class="kicker">Step ${screen+1} of 7</div><h2>${title}</h2><p class="hint">${desc}</p>`
  const input=(id,title,value='',more='')=>`<label>${title}<input id="tc-${id}" value="${html(value)}" autocorrect="off" autocapitalize="none" autocomplete="off" spellcheck="false" ${more}></label>`
  const tick=(id,title,checked=false)=>`<label class="tick"><input type="checkbox" id="tc-${id}" ${checked?'checked':''}><span>${title}</span></label>`
  const copy=(id,label,value)=>`<div class="copyLine"><div><small>${label}</small><code id="tc-${id}">${html(value)}</code></div>${button('copy-'+id,'Copy')}</div>`
  const unplug=()=>tick('unplugged','The car is unplugged. I can restore the original settings.')
  const statusRow=(label,detail,pass,end)=>`<div class="checkrow"><span aria-hidden="true" class="ind ${pass?'pass':''}">${pass?'✓':'–'}</span><span><strong>${label}</strong><small>${detail}</small></span><b class="${pass?'ok':''}">${html(end)}</b></div>`
  const art=`<svg viewBox="0 0 190 200" fill="none" aria-hidden="true">
    <circle cx="96" cy="95" r="93" fill="#5986d3" opacity=".13"/>
    <circle cx="96" cy="95" r="74" stroke="#7396d4" stroke-dasharray="3 7" opacity=".54"/>
    <path d="M86 133v16c0 40 68 43 68-1v-29" stroke="#07192d" stroke-width="10" stroke-linecap="round"/>
    <path d="M86 133v16c0 40 68 43 68-1v-29" stroke="#6297e7" stroke-width="2"/>
    <rect x="48" y="31" width="84" height="110" rx="24" fill="#6c90ca"/>
    <rect x="42" y="28" width="84" height="110" rx="24" fill="#e8f1ff"/>
    <rect x="49" y="35" width="70" height="96" rx="18" fill="#192e54"/>
    <path d="M91 52 68 85h14l-4 22 23-33H88z" fill="#c3ff87"/>
    <rect x="73" y="117" width="22" height="4" rx="2" fill="#80ebb8"/>
    <path d="M150 99v-9m9 9v-9" stroke="#b9ff8b" stroke-linecap="round" stroke-width="4"/>
    <rect x="143" y="97" width="23" height="25" rx="6" fill="#e8f1ff"/>
    <path d="M33 52a42 42 0 0 1 31-37m-42 34A53 53 0 0 1 62 5" stroke="#bccff6" stroke-linecap="round" stroke-width="3"/>
  </svg>`
  function welcome() {
    return `<div class="hero"><div><div class="kicker">EV charging · Apple Home</div><h1>Charging in<br>Apple Home</h1>
    <p>Use one outlet to check, start or stop a session. Your car keeps its own schedule.</p></div>${art}</div>
    <div class="pair"><div class="box"><div class="kicker">Real charger</div><h3>${s.configured?'Manage connection':'Set up a charger'}</h3>
    <p>${s.configured?'Review your local connection, charging preferences and recovery options.':'Connect a Teltonika EVC121 or try the experimental OCPP 1.6J profile for another single-connector charger.'}</p>
    ${go(s.configured?4:1,s.configured?'View connection':'Start setup →','primary')}</div>
    <div class="box"><div class="kicker">No hardware</div><h3>Try a virtual car</h3><p>See how Home shows a waiting car, a charging session and a lost connection.</p>${button('demo','Try the demo')}</div></div>
    ${msg('Unplug the car and back up Homebridge before setup. Inspection can interrupt charging. Keep Homebridge running when you plug in the car.','attention')}`
  }
  function demo(){
    const lost=sim==='Offline',run=sim==='Charging',on=run||sim==='Waiting'
    const at=Date.now()
    const sample=lost?null:{at,connectorAt:at,listening:true,authenticated:true,identified:true,monitoring:true,
      connector:run?'Charging':on?'SuspendedEV':'Preparing',session:on,
      meter:!on?null:{at,powerW:run?7360:0,energyWh:1028450,currentA:run?32:0,offeredA:32,voltageV:230,temperatureC:run?31.5:24}}
    return `<div class="kicker">Offline example</div><h2>EV Charger Demo</h2>
      <p class="hint">Explore sample states here without changing settings or contacting a real charger.</p>
      ${box(statusRow('Outlet','A session can wait for the car.',on&&!lost,lost?'Unknown':on?'On':'Off')+
        statusRow('In use','The charger reports power delivery.',run,lost?'Unknown':run?'Yes':'No'))}
      ${actions(...['Ready','Waiting','Charging','Offline'].map(v=>button('sim-'+v,v,sim===v?'primary':'')))}
      ${msg(({Waiting:'The car is waiting for its timer. The session stays open.',Charging:'The car is drawing power in this example.',Ready:'The cable is connected with no open session.',Offline:'Live status is unknown. Home controls are unavailable.'})[sim])}
      ${box('<div class="kicker">Live monitoring · sample data</div>'+meterSnapshot(sample,at))}
      ${!s.configured?box('<h3>Try an outlet in Apple Home</h3><p class="hint">Save the demo and follow the child bridge instructions for a separate virtual outlet. It opens no OCPP listener.</p>'+actions(button('stage-demo','Stage demo outlet'))):''}
      ${actions(go(0,'Back'),go(s.configured?4:1,s.configured?'Check connection':'Set up a real charger','primary'))}`
  }
  function identityFields(){
    const other=isOcpp()
    return (other?box(`<h3>Match the station’s BootNotification</h3>
      <small>Copy the exact vendor, model and serial sent by the charger. Check its local diagnostics or installation guide. A missing serial prevents verification.</small>
      <div class="pair">${input('vendor','Vendor',draft.vendor,'maxlength="20"')}${input('model','Model',draft.model,'maxlength="20"')}</div>
      <small>Use 1–20 printable ASCII characters for each, matching case and spaces.</small>`,'panel'):'')+
      input('identity',other?'Charge point identity':'Charger point identity',draft.identity,'maxlength="25"')+
      (other?'<small>This is also the Basic username. Match the charger’s exact identity.</small>':
        '<small>Choose a short name using letters, numbers, hyphens or underscores. The app must match it exactly.</small>')+
      input('serial','Charger serial number',draft.serial,'type="password" maxlength="25"')+
      (other?'<small>For identity and serial use 1–25 letters, digits, hyphens or underscores. The serial stays on the server.</small>':
        '<small>Find it in Teltonika → Settings → Device Info. It stays on the server.</small>')
  }
  function profileChoice(){
    return `<label>Charger profile<select id="tc-profile">
      <option value="teltocharge" ${!isOcpp()?'selected':''}>Teltonika TeltoCharge EVC121</option>
      <option value="ocpp16j" ${isOcpp()?'selected':''}>${profileLabel}</option>
    </select></label>`
  }
  const alternate={no:'No',unsure:'Not sure'}
  const choices=index=>index===formatIndex
    ?{text:'Yes · Text<small>Sends 40 literal characters</small>',hex:'Yes · Hex<small>Decodes to 20 bytes</small>',...alternate}
    :{yes:'Yes',...alternate}
  function compatibilityPanel(){
    const {answers,index}=quiz
    const q=compatibilityQuestions[index]
    if(q)return `<div class="box">
      <div class="kicker" id="tc-compat-progress">Question ${index+1} of ${compatibilityQuestions.length} · ${q.title}</div>
      <h3 id="tc-compat-question" aria-describedby="tc-compat-progress tc-compat-guide">${q.question}</h3>
      <p class="hint" id="tc-compat-guide">${q.guide}</p>
      <div class="answers${q.password?' formats':''}" role="group" aria-labelledby="tc-compat-question">${Object.entries(choices(index)).map(([key,label])=>
        `<button type="button" data-action="compat-${key}" aria-pressed="${answers[index]===key}">${label}</button>`).join('')}</div>
      <details><summary>What to look for</summary><p>${q.reason}</p></details>
      </div>${actions(button('compat-back','Back'))}`
    const result=compatibility(answers), pass=result==='Looks compatible', unsupported=result==='Currently unsupported'
    const detail=pass?'Your answers match the requirements for inspection. The generic profile has only been tested with simulated chargers. Verify the connection in Checks before granting Home access.':
      unsupported?'One or more requirements are missing. Keep your current charger settings.':'Check the items below in your installer guide or local diagnostics before changing your setup.'
    return msg(`<h3 id="tc-compat-result" aria-describedby="tc-compat-detail">${result}</h3><p id="tc-compat-detail">${detail}</p>`,
      pass?'ok':unsupported?'unsupported':'attention')+
      (pass?box(`<h3>Before you continue</h3>
        <p>${passwordHint(answers[formatIndex])}</p>
        <p>Save your original server settings and keep the vehicle’s Stop control available. Switching servers can interrupt charging and affect the manufacturer’s app.</p>
        <p>Live power is optional. After a reconnect, Home needs fresh status and a matching meter report to restore Stop for an open session.</p>`):
        compatibilityQuestions.map((item,i)=>meetsRequirement(i,answers[i])?'':box(`<h3>${item.title} · ${answers[i]==='no'?'No':'Not sure'}</h3><p>${item.reason}</p>`)).join(''))+
      actions(button('compat-back','Back'),button('compat-edit','Edit answers',pass?'':'primary'),
        pass?button('compat-continue','Continue to setup →','primary'):'')
  }
  function answer(action){
    if(locked||screen!==1||s.configured||!isOcpp()||$('profile')?.value!=='ocpp16j')failure('PROFILE')
    const end=quiz.index===compatibilityQuestions.length
    if(action==='edit'){
      remember()
      quiz.index=0
    }else if(quiz.index===null)failure('PROFILE')
    else if(action==='back'){
      if(!quiz.index)return draw(0)
      quiz.index--
    }else if(action==='continue'){
      if(!end||compatibility(quiz.answers)!=='Looks compatible')failure('PROFILE')
      quiz.index=null
    }else{
      if(end||!Object.hasOwn(choices(quiz.index),action))failure('PROFILE')
      quiz.answers[quiz.index]=action
      quiz.index++
    }
    draw(1)
  }
  function bridge(){
    if(needsCheck())return `<section id="tc-compatibility">
      ${heading('Will my charger work?','Use your installer guide. This check makes no changes. Only the password format is saved if you create credentials.')}
      ${profileChoice()}${compatibilityPanel()}</section>`
    const options=s.addresses.map(ip=>`<option ${ip===draft.address?'selected':''}>${html(ip)}</option>`).join('')
    return heading('Choose your bridge','Use a stable address on the same private network as the charger. Prefer Ethernet when available.')+
      (s.configured?(generic(s)?msg(profileLabel+' · '+html(s.vendor)+' · '+html(s.model)):''):profileChoice())+
      (!s.configured&&isOcpp()?button('compat-edit','Edit answers','inline'):'')+
      input('name','Apple Home accessory name',name,'maxlength="48"')+
      (s.configured?box(copy('saved-url',s.rootAvailable?'Secure OCPP address':'Bridge listener',s.rootAvailable?savedURL():s.address+' · port '+s.port)+
        copy('saved-identity',generic(s)?'Charge point identity':'Charger point identity',s.identity),'panel')+
      (s.canCorrect?`<details><summary>${generic(s)?'Correct station details':'Correct identity or serial number'}</summary>${identityFields()}${unplug()}${actions(button('correct','Save correction'))}</details>`:'')+
      msg('To move to another IP, see the recovery guide. The certificate is tied to the bridge address.')+
      actions(go(0,'Back'),button('stage-current','Stage settings'),go(2,'Security →','primary')):
      `<div class="pair"><label>Bridge IPv4 address<select id="tc-address"><option value="">Select a network</option>${options}</select></label>
      ${input('port','Secure OCPP port',draft.port,'type="number" inputmode="numeric" min="1024" max="65535"')}</div>
      ${options?'':msg('No suitable local interface found. Check the server network and reopen this page.','attention')}
      ${identityFields()}
      ${msg('Keep this port private. Avoid port forwarding. The charger connects to the bridge over Wi-Fi or Ethernet.')}
      ${actions(go(0,'Back'),button('network','Review security →','primary',!options))}`)
  }
  const credentials=()=>secret?box(`<h3>Save this password now</h3><p>Store ${generic(s)?'all 40 characters':'the 40 hex characters'} in a password manager before saving or closing this editor. The password clears after five minutes.</p>
    ${generic(s)?'<p>'+passwordHint(s.passwordFormat)+'</p>':''}
    <input readonly aria-label="One-time OCPP password" autocomplete="off" type="password" id="tc-secret" value="${html(secret)}">
    ${actions(button('reveal','Show password'),button('forget','Hide permanently'),button('copy-secret','Copy password','primary'))}`):''
  function replacementFormat(){
    const current=s.passwordFormat??'text'
    return `<label>Password format for new credentials<select id="tc-password-format">
      <option value="text" ${current==='text'?'selected':''}>Text · 40 literal characters</option>
      <option value="hex" ${current==='hex'?'selected':''}>Hex · Decoded to 20 bytes</option>
      </select></label>
      <small>Change this only if the charger requires it.${s.canRollback?' Restoring the previous set also restores its '+formatLabel(s.previousPasswordFormat)+' format.':''}</small>`
  }
  function security(){
    if(!s.configured&&!draft.serial)return heading('Prepare the secure connection','Choose the bridge and enter the charger details first.')+actions(go(1,'Enter bridge details','primary'))
    if(!s.configured&&generic(draft))return heading('Secure the connection',profileLabel)+
      box(copy('target','Full OCPP URL','wss://'+draft.address+':'+draft.port+'/ocpp/'+draft.identity)+
        copy('identifier','HTTP Basic username',draft.identity)+
        `<small>Expected station · ${html(draft.vendor)} · ${html(draft.model)}</small>
        <p>${passwordHint(quiz.answers[formatIndex])}</p>`,'panel')+
      msg('Pointing the charger at Homebridge can replace its current backend, interrupt charging and affect the manufacturer’s app. Inspection denies charging authorization.','attention')+
      box(`<h3>What will be created</h3><p>Use an authenticated Homebridge UI over HTTPS or on the server itself. This creates private files immediately, including a new password and a local certificate. Only the public root goes on your charger.</p>
        ${unplug()}${tick('backup','I have a current backup and recorded the original charger settings.')}
        ${tick('experimental','I accept experimental support for a single connector. My charger may be incompatible. I can stop charging independently and restore my previous backend.')}`)+
      actions(go(1,'Back'),button('provision','Create credentials','primary'))
    if(!s.configured)return heading('Secure the connection','Level 2 uses a local certificate and a dedicated password between your charger and Homebridge.')+
      box(copy('target','OCPP base URL','wss://'+draft.address+':'+draft.port+'/ocpp/')+copy('identifier','Charger point identity',draft.identity),'panel')+
      msg('Use an authenticated Homebridge UI over HTTPS or on the server itself. Keep all private keys on the server.','attention')+
      box(`<h3>What will be created</h3><p>A local certificate for this address, a public root to import on your phone and one password. The private files are created immediately, even if you cancel the Homebridge dialog.</p>
        ${unplug()}${tick('backup','I have a current backup and recorded the original charger settings.') }`)+
      actions(go(1,'Back'),button('provision','Create credentials','primary'))
    return heading('Connection credentials',generic(s)?'HTTP Basic · '+formatLabel(s.passwordFormat)+' password. Trust the public root on the charger. Keep the private key on the bridge.':'Use these details only for your charger. Transfer the public root to Files on your phone.')+
      credentials()+
      box(`<div class="split"><h3>Root certificate</h3>${s.rootAvailable?button('download','Download PEM'):''}</div>
         ${s.rootAvailable?`<small>SHA-256 fingerprint</small><code>${html(s.rootFingerprint)}</code>
          <details><summary>Copy public PEM instead</summary>${button('pem','Show certificate')}<div id="tc-pem"></div></details>`:
         '<p>Your original setup manages the root separately. Keep the certificate already trusted by the station.</p>'}
         <small>Server certificate expires ${html(s.expiresAt?.slice(0,10)||'on the date stated in the certificate')}.</small>`)+
      (!s.aligned?msg('Stage the connection, confirm you saved the password if asked, then choose Save to Homebridge. Check the child bridge and listener before connecting the charger.'):'')+
      (s.canRotate?`<details><summary>Replace or renew credentials</summary><p>Replacement writes a new password and root immediately. Keep the previous password and root for rollback. Restart the child and update both fields ${generic(s)?'on the charger':'in Teltonika'}. Only one previous set is kept.</p>${generic(s)?replacementFormat():''}
        ${unplug()}${tick('backup',generic(s)?'I saved a backup and can reconfigure the charger.':'I have saved a backup and can reconfigure the phone.') }
        ${actions(s.canRollback?button('rollback','Restore previous set','danger'):'',button('rotate','Replace credentials'))}</details>`:'')+
      actions(go(1,'Bridge'),!s.aligned?button('stage-current','Stage '+s.mode+' settings','primary'):'',go(3,guide()+' guide →','primary'))
  }
  function phone(){
    if(generic(s))return heading('Connect your charger',profileLabel)+
      box(`<h3>Secure WebSocket · HTTP Basic</h3>${copy('url','Full OCPP URL',savedURL())}
        ${copy('user','Charge point identity and username',s.identity)}`,'panel')+
      box(`<ol><li>Select OCPP 1.6 JSON and WSS. Import the public PEM root from Security. Keep certificate and IPv4 address verification enabled.</li>
        <li>The final URL must match the one above, with the identity exactly once. If the charger adds just the identity, end the base URL with <strong>/ocpp/</strong>. If it adds the slash too, end with <strong>/ocpp</strong>.</li>
        <li>${passwordHint(s.passwordFormat)}</li>
        <li>Keep the car unplugged. Once Checks confirms the listener, connect and verify the station and connector 1. Inspection denies charging.</li></ol>`)+
      (!s.aligned||!s.live?.listening?msg('Wait for the dedicated child to start and confirm the listener in Checks before switching backends.','attention'):'')+
      actions(go(2,'Security'),go(4,'Check connection →','primary'))
    if(!s.rootAvailable)return heading('Keep your existing credentials','This profile was provisioned separately. Keep its trusted root, password and existing secure URL, which may use a DNS name.')+
      box(copy('user','Charger point identity',s.identity)+`<p>Verify the current Level 2 profile and URL with the host administrator. The listener address in Bridge may differ from the name in your certificate.</p>`)+
      actions(go(2,'Security'),go(4,'Check connection →','primary'))
    return heading('Connect in Teltonika','Open the charger in the Teltonika app over Bluetooth. Go to Settings → Connectivity → OCPP.')+
      `<div class="phone"><div class="split"><strong>Connectivity</strong><span class="step">Phone field guide</span></div>
       <div class="rail"><span>WiFi</span><span>Ethernet</span><span>Mobile</span><b>OCPP</b></div>
       ${copy('url','URL',s.url)}${copy('user','Charger point identity',s.identity)}
       <div class="copyLine"><div><small>Enable security profile</small>Level 2</div><div><small>Password[hex-string]</small>40 characters</div></div>
      </div>`+
      box(`<ol>
        <li>Turn on <strong>Enable OCPP</strong>. Enter the URL exactly, including the final slash. The charger appends the identity.</li>
        <li>Enter the separate identity. Turn on <strong>Enable security profile</strong>, choose <strong>Level 2</strong> and save the picker.</li>
        <li>Open <strong>Certificate Management → +</strong>. Import the public PEM from Files. Return and select it under <strong>Root certificate</strong>. Keep the private key on the bridge.</li>
        <li>Paste the saved hex password. When the listener is ready, tap <strong>Save &amp; Connect</strong> once. Wait for Connected, then check the bridge.</li>
      </ol>`)+
      (!s.live?.listening?msg('Wait before Save &amp; Connect. A running listener has not been confirmed. Save the staged settings and start the child bridge first.','attention'):'')+
      actions(go(2,'Security'),go(4,'Check connection →','primary'))
  }
  // A stage records traffic seen by this listener. These labels never feed
  // connector status, commissioning, or the controls on the Home outlet.
  const linkStages={
    tcp:'TCP connection received',outside:'Outside local network',capacity:'Connection limit reached',
    tls:'TLS handshake completed',tlsFailed:'TLS handshake failed',http:'HTTP request',
    upgrade:'WebSocket upgrade requested',denied:'WebSocket request denied (403)',
    conflict:'WebSocket conflict (409)',invalidUpgrade:'Invalid WebSocket upgrade',
    accepted:'Authenticated OCPP connection',recognized:'Used saved charger registration',
    boot:'BootNotification message',status:'Connector status message',siteStatus:'Station status message',
    meter:'MeterValues message',heartbeat:'Heartbeat message',authorize:'Authorization request',
    authAccepted:'Charging authorization accepted',authDenied:'Charging authorization declined',
    authAfterStop:'Default ID authorized after Stop',
    start:'StartTransaction message',stop:'StopTransaction message',otherCall:'Other OCPP request',
    endRemote:'Reported stop reason · Remote',endPowerLoss:'Reported stop reason · Power loss',
    endReboot:'Reported stop reason · Reboot',endOther:'Reported stop reason · Other',
    endUnspecified:'Reported stop reason · Unspecified',
    readAccepted:'Read request accepted',readRejected:'Read request rejected',readUnsupported:'Unsupported read request',
    settingsReply:'Settings reply',callError:'OCPP error reply',malformed:'Invalid message',
    pongDelayed:'WebSocket pong delayed',pongRecovered:'WebSocket pong recovered',
    replaced:'Authenticated connection replaced a stalled link',
    quietWait:'Waiting for a delayed session reply',quietReturn:'Session socket replied after 30 seconds',
    frameContinuation:'Unexpected WebSocket continuation',frameSequence:'Interrupted WebSocket fragments',
    frameReserved:'Reserved WebSocket opcode',frameOther:'Unrecognized WebSocket frame type',
    timeoutQuiet:'No data since ping',timeoutTraffic:'Data after ping',
    timeoutTimerLag:'Timer lag at timeout',timeoutLatePong:'Pong processed too late',
    timeout:'Connection timed out',closed:'Connection closed'
  }
  function linkHistory(l){
    const link=l?.link
    if(!currentReport(l,Date.now())||!Number.isSafeInteger(link?.since)||link.since<=0||link.since>l.at||
        !link.counts||typeof link.counts!=='object'||Array.isArray(link.counts)||!Array.isArray(link.events))return ''
    const count=key=>{
      const n=Object.hasOwn(link.counts,key)?link.counts[key]:0
      return Number.isSafeInteger(n)&&n>=0?n:'—'
    }
    const when=(at,full=false)=>{
      const date=new Date(at)
      const showDate=full||date.toDateString()!==new Date(l.at).toDateString()
      return `<time datetime="${date.toISOString()}">${html(showDate?date.toLocaleString():date.toLocaleTimeString())}</time>`
    }
    const recent=link.events.slice(-32).filter(row=>Number.isSafeInteger(row?.at)&&
      row.at>=link.since&&row.at<=l.at&&typeof row.stage==='string'&&Object.hasOwn(linkStages,row.stage))
      .slice(-8).reverse().map(row=>`<div class="copyLine"><span>${linkStages[row.stage]}</span><small>${when(row.at)}</small></div>`)
    const accepted=count('authAccepted'),denied=count('authDenied'),afterStop=count('authAfterStop')
    const subset=afterStop>0&&afterStop<=accepted?` (including ${afterStop} with Default ID after Stop)`:''
    return `<small>Since the listener started · ${when(link.since,true)}</small>
      <p>TCP connections <strong>${count('tcp')}</strong> · TLS handshakes <strong>${count('tls')}</strong> · OCPP connections <strong>${count('accepted')}</strong></p>
      <p>Boot messages <strong>${count('boot')}</strong> · Connector reports <strong>${count('status')}</strong> · Meter messages <strong>${count('meter')}</strong></p>
      ${accepted>0||denied>0?`<p>Charging requests accepted <strong>${accepted}</strong>${subset} · Declined <strong>${denied}</strong></p>`:''}
      ${count('replaced')>0?`<p>Authenticated replacements <strong>${count('replaced')}</strong></p>`:''}
      ${count('quietWait')>0?`<p>Extra waits <strong>${count('quietWait')}</strong> · Late recoveries <strong>${count('quietReturn')}</strong></p>`:''}
      ${['frameContinuation','frameSequence','frameReserved','frameOther'].some(key=>count(key)>0)?
        `<p>WebSocket frame errors · Unexpected continuation <strong>${count('frameContinuation')}</strong> · Interrupted fragments <strong>${count('frameSequence')}</strong> · Reserved opcode <strong>${count('frameReserved')}</strong> · Other <strong>${count('frameOther')}</strong></p>`:''}
      ${count('timeout')>0?`<p>WebSocket timeouts <strong>${count('timeout')}</strong> · With data <strong>${count('timeoutTraffic')}</strong> · Without data <strong>${count('timeoutQuiet')}</strong></p>
        <small>Timer lag ${count('timeoutTimerLag')} · Late pong ${count('timeoutLatePong')} · These can overlap.</small>`:''}
      <small>Traffic before authentication may come from other devices. Messages alone cannot confirm charging or a Home command.</small>
      <p><strong>${recent.length?'Recent events · Newest first':'No events yet'}</strong></p>${recent.join('')}`
  }
  let priorHistory
  function updateHistory(){
    const panel=$('link'),body=$('link-body')
    const history=linkHistory(s.live)
    // Leave the disclosure and its focus in place through automatic and
    // manual refreshes. Repaint only when the actual history changes.
    if(history!==priorHistory)body.innerHTML=history
    priorHistory=history
    panel.hidden=!history
  }
  function checkStatus(){
    const l=s.live||{},ok=available(l,Date.now())
    const trouble=problem(s)
    const label=currentConnector(l),pause=pauseLabel(label)
    const recognized=ok&&l.recognized===true
    return box(statusRow('Dedicated child bridge','Separate from your other accessories',s.child,s.child?'Configured':'Set up required')+
        statusRow('Secure listener',html(s.address)+ ' · port '+html(s.port),l.listening,l.listening?'Listening':'Waiting')+
        statusRow('OCPP connection',generic(s)?'WSS · HTTP Basic':'Level 2 · encrypted and authenticated',l.authenticated,l.authenticated?'Connected':'Waiting')+
        statusRow('Charger identity',recognized?'Same secure profile · earlier model and serial check':
          generic(s)?html(s.vendor)+' · '+html(s.model)+' · serial check':'Teltonika EVC121 · model and serial',
          ok,ok?(recognized?'Recognized':'Verified'):'Waiting')+
        statusRow('Connector 1',(pause?pause+' · ':'')+connectorLabel(l),ok&&label!=='Unknown'&&connectorAge(l)<=15000,label))+
      box(`<div class="split"><strong>${s.mode==='manual'?'Apple Home control':'Inspection only'}</strong>${button('refresh','Refresh','inline')}</div>
        <p>${sessionLine(l,label,canResume(s))}</p>
        <small>${l.at?'Bridge update '+html(new Date(l.at).toLocaleTimeString())+' · Updates automatically':'No recent bridge update'} </small>
        ${button('monitor','Live monitoring →','inline')}`,'panel')+
      msg(trouble|| (s.mode==='manual'?'Verify each change in the vehicle app. An open session can wait for the car.':'Inspection denies charging. Leave the car unplugged until you choose access.'),trouble?'attention':'ok')+
      (generic(s)?'':offlineDiagnostics(ok?l.offlineSettings:null))
  }
  function checks(){
    return heading('Connection check','Follow the connection from Homebridge to the cable. These checks read the latest bridge report.')+
      (generic(s)?msg(profileLabel+' · One connector. Confirm charging and stopping in the vehicle.','attention'):'')+
      '<div id="tc-check-status">'+checkStatus()+'</div>'+
      '<details id="tc-link" hidden><summary>Connection history · Read only</summary><div id="tc-link-body"></div></details>'+
      (!s.child?msg('After saving, choose Plugin Actions → Set Up Child Bridge. Enable Use Child Bridge, save and restart the parent once. Reopen Plugin Config afterward.'):'')+
      (!s.aligned&&s.mode==='manual'&&s.child?tick('reactivate',generic(s)?
        'I verified the unplugged charger and approve reactivating Home control.':
        'I verified the unplugged charger and approve reactivating this manual profile, including its existing card-free and tag permissions.'):'')+
      actions(go(3,guide()),(!s.aligned?button('stage-current','Stage '+s.mode+' settings','primary'):''),go(5,'Review access →','primary'))
  }
  function reporting(){
    if(generic(s))return ''
    const l=s.live,access=meterAccess(s)
    const state=l?.reporting?.state
    const waiting=l?.reporting?.busy&&!['checking','writing','verifying'].includes(state)
    const result=!available(l,Date.now())||!Object.hasOwn(reportingText,state)?'Reporting status unknown.':
      waiting?'A request is waiting for the bridge. It expires after 30 seconds if the bridge cannot start it.':meterCheckNotice(l)||reportingText[state]
    const enable=access.enable?`
      <p>Ask this charger to send power, energy, current drawn, current offered, voltage and temperature every <strong>15 seconds</strong>. Actual readings depend on the charger.</p>
      <p>This saves your approval privately for this charger and changes its reporting settings. The changes can persist after the plugin stops. Closing this window or turning off Matter leaves them in place.</p>
      <p>Use Restore original reporting here to undo the change. If the charger requires a reboot, the plugin will leave it to you.</p>
      ${tick('meter-enable','I approve all six readings every 15 seconds for this verified charger.')}
      ${actions(button('meter-enable','Enable live monitoring','primary'))}`:''
    const restore=access.restore?`
      <p>Restore the charger’s original measurement list and reporting interval. This also turns off live monitoring and its optional Matter power reading.</p>
      ${tick('meter-restore','I approve restoring the saved reporting settings on this charger.')}
      ${actions(button('meter-restore','Restore original reporting'))}`:''
    return `<details id="tc-reporting"><summary>Reporting settings${enable&&!restore?' · Enable':restore&&!enable?' · Restore':''}</summary>
      <p>${result}</p>${enable}${restore}
      ${access.reason?msg(access.reason):!enable&&!restore?msg('No reporting change is available. Check the charger’s current settings.'):''}
    </details>`
  }
  function monitorBody(){
    const l=s.live,online=available(l,Date.now())
    const connector=currentConnector(l)
    const warning=commandWarning(l)||connectorAdvice(s)
    return (warning?msg(warning,'attention'):'')+box(meterSnapshot(l,Date.now(),expiredAt,generic(s)))+
      box(`<div class="split"><h3>Charging session</h3><strong>${pauseLabel(connector)||connector}</strong></div>
        <p>${online?sessionLine(l,connector,canResume(s)):'Session status unknown'}</p>
        ${warning?'':`<small>${online?connectorLabel(l)+'. ':''}${sessionAdvice(s)||'Check the car to confirm power delivery.'}</small>`}`,'panel')
  }
  function monitor(){
    settingsMarkup=reporting()
    return `<div class="kicker">Connector 1 · Local meter</div>
      <div class="split"><h2>Live monitoring</h2>${button('refresh','Refresh','inline')}</div>
      <p class="hint">${generic(s)?'Read only. During a confirmed session, this page shows supported readings the charger already sends. The plugin leaves reporting settings unchanged.':'Updates automatically. Opening this page leaves the charger’s settings unchanged.'}</p>
      <div id="tc-meter-body">${monitorBody()}</div>
      <div id="tc-meter-settings">${settingsMarkup}</div>`+actions(go(4,'Back to Checks'))
  }
  const modes={'0':'Authorization required','1':'No authorization','2':'Default ID'}
  function nativePanel(){
    if(!s.nativeNoAuth||s.mode!=='manual')return ''
    const n=s.live?.native||{},v=n.value,free=ready(s)
    const head=`<h3>Wallbox authorization</h3><p>${v?html(modes[v])+' · mode '+html(v):'No confirmed reading'}${n.readOnly?' · read only':''}</p>
      <small>${s.live?.nativeActive?'Card-free authorization is active.':'Card-free authorization has not been confirmed.'}</small>
      ${s.original!==null?'<p class="hint">Before the first guided change attempt, the charger reported mode '+html(s.original)+'. Earlier settings may differ. For rollback, check your own record from before setup.</p>':''}`
    if(s.guard||n.rebootRequired) return box(head+
      (s.guard?.attempt?`<p>Requested change from mode ${html(s.guard.from)} to mode ${html(s.guard.to)}.</p>`:'')+
      msg('The mode change needs verification. Check the charger and follow its approved reboot procedure if required. A Homebridge restart alone cannot prove a charger reboot.','attention')+
      (s.guard?.acknowledged?msg('Acknowledgment saved. Reconnect within five minutes for an independent mode read.'):
        `${tick('reboot','I verified a physical charger reboot, an unplugged cable and the displayed mode.')}
        ${actions(button('ack','Confirm reboot and mode','',!s.guard?.attempt||!free||!v||!n.rebootRequired))}`))
    if(s.queued)return box(head+msg(s.queued.expired?'The request expired. Cancel it and check the current mode.':'One change to mode '+html(s.queued.to)+' is queued for up to five minutes. Restarting the bridge expires the request. Refresh to check the result.')+
      actions(button('cancel','Cancel queued request')))
    if(!n.verified||n.readOnly||!free||!s.allowDefaultId)return box(head+msg('Changes require a verified writable mode, card-free permission and an unplugged charger reporting Available.'))
    if(n.writeAttempted)return box(head+msg('One request was made on this connection. For another change, reconnect the unplugged charger and confirm a new mode reading.'))
    return box(head+msg('Each action below sends one persistent change. The pilot used mode 2. Move one step at a time. Restoring mode 0 can require a card again.','attention')+
      tick('consent','I verified the unplugged car and the original setting. I approve one change and understand that modes 1 and 2 can allow anyone at the cable to charge.')+
      actions(...({'0':['1'],'1':['0','2'],'2':['1']}[v]||[]).map(to=>button('native-'+to,'Set '+modes[to]+' ('+to+')',to==='2'?'primary':''))))
  }
  function access(){
    const can=ready(s),tags=s.hasAllowedTags
    if(generic(s))return heading('Choose Home access',profileLabel)+
      msg('Inspection denies charging. With Home control enabled, this profile accepts only sessions started from Home. It cannot authorize cards or automatic plug-in charging.','attention')+
      box(`<h3>Bridge permissions</h3><p class="hint">${s.mode==='manual'?'Home control is enabled in the private profile.':'The charger must report Available within 15 seconds of enabling Home control.'}</p>
        ${tick('home','Allow paired HomeKit and Matter controllers and their automations to request Start and Stop. Charging could begin immediately.',s.mode==='manual')}
        ${unplug()}${tick('agree','Apply these permissions now. I will save the matching Homebridge settings and restart the child.')}
        ${!can||!available(s.live,Date.now())?msg(waitForStatus,'attention'):''}
        ${actions(button('configure','Apply and stage settings','primary',!!s.blocked))}`)+
      msg('Check the vehicle during the first test. Keep its Stop control available. The plugin leaves charger settings unchanged.')+
      actions(go(4,'Checks'),go(6,'Pair in Home →','primary'))
    return heading('Choose who can charge','Card-free charging requires Apple Home control and separate permission. Both leave the vehicle timer and electrical limits unchanged.')+
      (s.live?.native?.value?msg('Charger reports '+html(modes[s.live.native.value])+' (mode '+html(s.live.native.value)+'). OCPP security stays at Level 2.'):'')+
      nativePanel()+
      box(`<h3>Bridge permissions</h3><p class="hint">${s.mode==='manual'?'Home control is enabled in the private profile.':'Inspection currently denies all charging authorization.'}</p>
      ${s.live?.reporting?.canRestore?msg('Before withdrawing Home control, restore original reporting in Checks → Live monitoring while the charger is connected.','attention'):''}
      ${tick('home','Allow paired HomeKit and Matter controllers and their automations to request Start and Stop.',s.mode==='manual')}
      ${tags?msg('Configured local tags are preserved. Review them privately before changing authorization.','attention'):
        tick('card','Allow card-free operation in verified modes 1 and 2. Anyone who can reach the cable may charge. Power can resume after an outage.',s.nativeNoAuth)+
        '<p class="hint">With Default ID, Off in Home ends only the current session. The wallbox may request another session immediately on the same cable. The car may wait for its schedule.</p>'+
        (s.nativeNoAuth&&!s.allowDefaultId?tick('legacy','Keep the existing restriction to mode 1. Uncheck only to allow Default ID.',true):'')+
        `<details><summary>Advanced waiting option</summary>${tick('waiting','Allow one explicit Start from SuspendedEVSE after the bridge observes the charger. Only use when no other session exists.',s.allowWaitingStart)}</details>`}
      ${s.nativeNoAuth?tick('restore','If withdrawing card-free access, I have restored the original device mode or deliberately chosen to keep it. The charger setting persists separately.') : ''}
      ${unplug()}${tick('agree','Apply the selected permissions to the private profile now. I will save the matching Homebridge settings and restart the child.')}
      ${!can?msg(s.live?.connector==='Available'&&connectorAge(s.live)>15000?waitForStatus:
        'Return to Checks for a verified, unplugged connection before granting control.','attention'):''}
      ${actions(button('configure','Apply and stage settings','primary',!!s.blocked))}`)+
      msg('Saving permissions does not write the wallbox mode. After restart, return here for any separate card-free change. Restore the original charger mode before withdrawing permissions.')+
      actions(go(4,'Checks'),go(6,'Pair in Home →','primary'))
  }
  function matterPanel(){
    const on=s.hostMatterOutlet===true
    const canChange=on||(s.configured&&s.aligned&&s.child&&s.mode==='manual'&&s.hostMode==='manual')
    return box(`<div class="kicker">Optional · Homebridge 2</div><h3>Matter outlet</h3>
      <p>Pair the same charger with a Matter controller. Paired users and automations can request Start and Stop. Pairing both outlets in Apple Home can create duplicate tiles.</p>
      <p>Keep Apple Home (HAP) enabled for your existing pairing. In <strong>Child Bridge Config</strong>, enable Matter separately and use its own pairing code.</p>
      <p>${generic(s)?'Power appears only when your charger sends fresh supported readings and your controller can display them.':'Power needs separate approval in <strong>Checks → Live monitoring</strong> and a compatible controller. The outlet setting alone leaves charger reporting unchanged.'}</p>
      <p><strong>Plugin outlet · ${on?'On':'Off'}</strong> &nbsp; Child bridge Matter · ${s.childMatter?'Configured':'Off'}</p>
      ${canChange?tick('matter','Expose this charger as a Matter outlet.',on)+
        actions(button('stage-matter','Review Matter setting','',true)):
        msg('Enable Home control on a dedicated child bridge to add the Matter outlet.')}`)
  }
  function home(){
    return heading('Pair with Apple Home','Keep an existing pairing. Add the dedicated child only once.')+
      box(`<ol><li>After saving, choose <strong>Plugin Actions → Set Up Child Bridge</strong> if needed. Enable <strong>Use Child Bridge</strong>, save and restart the parent once.</li>
       <li>Open <strong>Plugin Actions → Child Bridge Config</strong> for the pairing QR code. Keep the code private.</li>
       <li>In Apple Home, tap <strong>+ → Add Accessory</strong>, scan the child QR and choose a room for <strong>${html(name)}</strong>.</li></ol>`)+
      msg(s.mode==='manual'&&s.aligned&&s.child?(problem(s)||'Test only when immediate charging is acceptable. Check the vehicle before each tap.'):'Controls are not ready. Finish inspection, enable access and save the matching configuration first.','attention')+
      box(`<h3>Confirm the first session</h3><p>When ready, plug in and check the car. ${generic(s)?'If Checks shows Start available, tap On once.':'A card-free session may open automatically. If none opens and Checks shows Start available, tap On once.'} Verify power in the car. When Stop is available, tap Off once and confirm delivery stops.</p>
      <p><strong>On</strong> can mean the car is waiting. <strong>In Use</strong> follows a fresh Charging report. A failed tap may still complete. Use the vehicle controls if needed.</p>`)+
      matterPanel()+
      actions(go(5,'Access'),go(4,'View live checks','primary'))
  }
  function help(){
    if(isOcpp())return `<div class="kicker">${profileLabel}</div><h2>Recover your connection</h2>
      <p>Check power in the vehicle first. If needed, stop there and wait for power to drop before unplugging. Keep the car unplugged through recovery.</p>
      ${box('<h3>No Response</h3><p>Open Checks. Confirm authentication, station identity and fresh status for connector 1. Missing transaction readings can leave Stop unavailable. Avoid repeated taps.</p>')}
      ${box('<h3>Credentials and network</h3><p>Check the trusted root and full WSS URL. Include the identity once and use it as the Basic username.</p>'+
        (s.configured?'<p>'+passwordHint(s.passwordFormat)+'</p>':'')+
        '<p>For a lost password, wrong format or expiring certificate, replace credentials in Security. Restart the child and update the password and root on the charger.</p>')}
      ${box('<h3>Restore ordinary charging</h3><p>Restore the previous backend, credentials and authorization settings on the charger. Confirm ordinary charging separately. Stage Off, save and restart the child. Off does not stop a session or undo charger settings.</p>')}
      ${tick('off','I have checked the car and restored the station settings.')}
      ${actions(go(s.configured?4:0,'Back'),button('stage-off','Stage Off','danger'))}`
    return `<div class="kicker">Maintenance</div><h2>Recover your connection</h2>
      <p>Check the vehicle first. If a session is uncertain, stop from the vehicle and verify that power delivery has stopped. Keep the car unplugged during setup.</p>
      ${box(`<h3>No Response or a lost connection</h3><p>Review Checks. The bridge needs a fresh matching meter report to recover a known session. It never repeats a command. A missing reading can leave Stop unavailable.</p>`)}
      ${box(`<h3>Credentials and network</h3><p>Verify the bridge IP, port and final slash, then check the separate identity. If the IP changed, restore the original address before reconnecting. For a lost password or expiring certificate, use Security to replace both credentials and update the app.</p>`)}
      ${box(`<h3>Return to the original setup</h3><ol><li>If you enabled live monitoring, restore original reporting in Checks → Live monitoring while the charger is connected.</li><li>Restore the original wallbox mode in Access. Verify each change, reconnecting between steps.</li><li>Restore previous OCPP and authorization settings in Teltonika. Check ordinary charging separately.</li><li>Stage Off, save and restart only the child. Off does not stop a session or undo wallbox settings.</li></ol>`)}
      ${tick('off','I have checked the car and restored the station settings.')}
      ${actions(go(s?.configured?4:0,'Back'),button('stage-off','Stage Off','danger'))}`
  }
  function remember() {
    if(screen!==1 || !$('name'))return
    name=field('name')
    for(const k of ['address','port','identity','serial'])if($(k))draft[k]=field(k)
    if(isOcpp())for(const k of ['vendor','model'])if($(k))draft[k]=$(k).value
  }
  function erase(){
    clearTimeout(timer)
    secret=''
    if($('secret'))$('secret').value=''
  }
  function connection(n){
    // Expire the snapshot in place so an in-flight /state response can
    // still replace it if the owner hasn't changed views or settings.
    const now=Date.now()
    if(n===4&&!currentReport(s.live,now))s.live=null
    const header=$('connection')
    const connected=available(s.live,now)
    const check=n===9||(n===4&&s.child&&s.aligned)
    header.textContent=n===7?'Simulation':connected?'Connected':check?connectionIssue(s.live,now):s.configured?'Setup saved':'Local setup'
    header.className='pill'+(connected&&n!==7?' ok':'')
    // Pages outside Checks and Live monitoring have no background refresh.
    // Expire only their badge, leaving any form edits intact.
    if(connected&&![4,7,9].includes(n))
      expiry=setTimeout(()=>{if(!locked&&!staged&&screen===n)connection(n)},s.live.at+15001-now)
  }
  function draw(n=screen) {
    clearTimeout(refresh)
    clearTimeout(expiry)
    expiredAt=null
    const diagnostics=n===4&&$('offline')?.open
    note()
    screen=n
    const renderedAt=Date.now()
    connection(n)
    $('nav').innerHTML=steps.map((label,i)=>button('step-'+i,i===3?guide():label,i===(n===9?4:n)?'here':'',
      (!s.configured&&i>2)||(i===2&&!s.configured&&(!draft.serial||needsCheck())))).join('')
    $('nav').querySelector('.here')?.setAttribute('aria-current','step')
    view.innerHTML=[welcome,bridge,security,phone,checks,access,home,demo,help,monitor][n]()
    if(diagnostics&&$('offline'))$('offline').open=true
    if(n===4){priorHistory=undefined;updateHistory()}
    if(n===4||n===9){
      scheduleExpiry(renderedAt)
      refresh=setTimeout(poll,5000)
    }
    const prompt=n===1&&needsCheck()&&view.querySelector('#tc-compat-question,#tc-compat-result')
    const h=prompt||view.querySelector('h2,h1')
    if(h){h.tabIndex=-1;h.focus({preventScroll:!prompt})}
    host.fixScrollHeight?.()
  }
  function checkRevision(next){
    if(next.revision!==s.revision || next.hostRevision!==s.hostRevision)failure('STALE')
  }
  // Expire the display independently of /state. A stalled request must not
  // keep an old sample green while the host is waiting for its timeout.
  function scheduleExpiry(renderedAt){
    clearTimeout(expiry)
    const now=Date.now(),l=s.live
    // Account for time spent rendering. If a deadline passed while the
    // DOM was changing, repaint on the next tick and retire the old timer.
    if(!currentReport(l,renderedAt))return
    const sample=l.session?(screen===9?l.meter?.at:null):l.connectorMeter?.at
    const lifetime=l.session?meterLifetime:connectorMeterLifetime
    let deadline=l.at+15001
    if(confirmedEnd(l,renderedAt))deadline=Math.min(deadline,l.stopDisplayUntil)
    if(meterSession(l,renderedAt))deadline=Math.min(deadline,l.meterAt+meterLifetime)
    if(Number.isSafeInteger(sample)&&renderedAt-sample<lifetime)deadline=Math.min(deadline,sample+lifetime)
    if(connectorAge(l,renderedAt)<connectorLifetime)deadline=Math.min(deadline,l.connectorAt+connectorLifetime)
    expiry=setTimeout(()=>{
      if(staged||locked)return
      if(screen===4)updateChecks(s)
      if(screen===9)updateMonitor(s)
    },Math.max(1,deadline-now))
  }
  function updateChecks(next){
    const renderedAt=Date.now()
    const open=$('offline')?.open
    const focused=document.activeElement?.dataset?.action
    // Keep the approval input outside the live region. Editing it must
    // never freeze the status, and refreshing status must not steal focus.
    s=next
    connection(4)
    $('check-status').innerHTML=checkStatus()
    if($('offline'))$('offline').open=open
    updateHistory()
    if(!s.live&&$('reactivate'))$('reactivate').checked=false
    if(['refresh','monitor'].includes(focused))
      $('check-status').querySelector('[data-action="'+focused+'"]')?.focus({preventScroll:true})
    scheduleExpiry(renderedAt)
    host.fixScrollHeight?.()
  }
  function updateMonitor(next){
    const renderedAt=Date.now()
    const before=s.live
    const changed=before?.meterRevision!==next.live?.meterRevision||before?.monitoring!==next.live?.monitoring
    // /state removes expired samples. Keep just their time while watching
    // the same source. Never carry readings across a session change.
    const session=before?.session&&next.live?.session&&!next.live.uncertain&&!next.live.meter
    const connector=connectorOnly(before,renderedAt)&&connectorOnly(next.live,renderedAt)&&!next.live.connectorMeter
    const priorAt=(connector?connectorSample(before,renderedAt):before?.meter)?.at??expiredAt
    expiredAt=!changed&&(session||connector)&&before.connector===next.live.connector&&
      Number.isSafeInteger(priorAt)&&renderedAt-priorAt>=(connector?connectorMeterLifetime:meterLifetime)?priorAt:null
    s=next
    $('meter-body').innerHTML=monitorBody()
    const nextMarkup=reporting()
    // Preserve focus while the same choice is still being reviewed. Any
    // changed approval context clears the checkbox, including a reconnect.
    if(!generic(s)&&(changed||settingsMarkup!==nextMarkup)){
      const open=$('reporting').open
      settingsMarkup=nextMarkup
      $('meter-settings').innerHTML=nextMarkup
      $('reporting').open=open
    }
    connection(9)
    scheduleExpiry(renderedAt)
    host.fixScrollHeight?.()
  }
  async function poll(){
    if(busy||polling||locked||staged||![4,9].includes(screen))return
    const page=screen,prior=s
    polling=true
    try {
      const next=await request('state')
      if(screen!==page||s!==prior||busy||staged)return
      checkRevision(next)
      if(page===9)return updateMonitor(next)
      updateChecks(next)
    } catch(e){
      if(screen!==page||s!==prior||busy||staged)return
      if(page===9)updateMonitor({...s,live:null})
      else updateChecks({...s,live:null})
      showError(e)
    } finally {
      polling=false
      if([4,9].includes(screen)&&!busy&&!locked&&!staged){
        clearTimeout(refresh)
        refresh=setTimeout(poll,5000)
      }
    }
  }
  async function recheck() {
    if(staged)failure('SAVING')
    if(locked)failure('LOCKED')
    const next=blocks(await limit(host.getPluginConfig()))
    if(JSON.stringify(original)!==JSON.stringify(next))failure('STALE')
    await request('validate')
  }
  async function stage(mode,confirmed=false,matter) {
    await recheck()
    staged=matter===undefined?build(original,s,mode,name,confirmed||yes('reactivate')):
      buildMatter(original,s,matter)
    clearTimeout(refresh)
    $('connection').textContent='Review'
    $('connection').className='pill'
    $('nav').hidden=true
    document.querySelector('#tc footer button').hidden=true
    view.innerHTML=`<div class="kicker">Review changes</div><h2>Save to Homebridge</h2>
      <p class="hint">Use only this editor until the save finishes. The outer Save button stays disabled.</p>
      ${box('<h3>'+html(staged[0].name||'EV Charger')+'</h3><p>Connection · '+html(mode)+'</p>'+
        (generic(s)?'<p>'+profileLabel+' · '+formatLabel(s.passwordFormat)+' password</p>':'')+
        (matter!==undefined||staged[0].matterOutlet?'<p>Matter outlet · '+(staged[0].matterOutlet?'On':'Off')+'</p>':'')+
        '<small>'+(s.child?'Keep the existing child bridge and its pairing.':'Set up a dedicated child after saving.')+'</small>','panel')}
      ${matter?msg('Paired Matter users and automations can request Start and Stop. Pair Matter separately. Existing Apple Home (HAP) and charger reporting settings stay unchanged.'):''}
      ${msg('Going back discards this review. Credentials, permissions and wallbox requests already applied remain in place.','attention')}
      ${secret?tick('stored','I saved the one-time password. Go back to copy it if needed.'):''}
      ${actions(button('back-review','Back'),button('commit','Save to Homebridge','primary'))}`
    host.fixScrollHeight?.()
    view.scrollIntoView({block:'nearest'})
  }
  async function commit(){
    if(locked||!staged)failure('LOCKED')
    if($('stored')&&!yes('stored'))return note(secret?'Store the password before saving. Use Back to see it.':'If the password was lost, go back and replace it in Security.',true)
    const mode=staged[0].mode??'off',matterChanged=staged[0].matterOutlet!==original[0]?.matterOutlet
    try{
      await saveReviewed(host,original,staged,()=>request('validate'),async()=>{
        const after=await request('state')
        if(after.protectedRevision!==s.protectedRevision||after.child!==s.child||after.hostMode!==mode||
            after.revision!==s.revision||(matterChanged?after.aligned!==s.aligned:
              ['manual','inspect'].includes(mode)&&!after.aligned))failure('STALE')
        await checkHostSnapshot([{...staged[0],platform:'TeltoCharge'}],after)
      })
    }catch(e){
      locked=true
      $('connection').textContent='Check settings'
      view.innerHTML='<h2>Review required</h2><p>Close this editor and check the current bridge settings. Any private changes already applied remain in place.</p>'
      host.fixScrollHeight?.()
      throw e
    }
    locked=true
    erase()
    $('connection').textContent='Saved'
    $('connection').className='pill ok'
    view.innerHTML=`<div class="kicker">Saved</div><h2>Homebridge settings verified</h2>
      <p>Close this window. ${mode==='off'?'Restart the bridge to stop the plugin. This does not stop charging.':
        s.child?'Select Restart Child Bridge for TeltoCharge. Reopen Plugin Config to check its status.':
        'Choose Plugin Actions → Set Up Child Bridge. Enable Use Child Bridge, keep Apple Home (HAP) enabled and save. Restart the parent once. This briefly interrupts other bridges.'}</p>
      ${mode==='demo'&&!s.child?msg('After restart, open Plugin Actions → Child Bridge Config and scan the child QR code in Apple Home.') : ''}
      ${matterChanged&&staged[0].matterOutlet?msg('Keep Apple Home (HAP) enabled. In Child Bridge Config, enable Matter and pair with its separate code. Check the car before using the outlet.') : ''}
      ${mode==='inspect'?msg('Keep the car unplugged. Reopen Checks and confirm the listener before connecting the '+(generic(s)?'charger.':'phone.'),'attention'):''}`
    host.fixScrollHeight?.()
  }
  function details(){
    remember()
    if(!name || name.length>48)failure('NAME')
    if(!s.configured){
      if(needsCheck())failure('PROFILE')
      if(screen===1&&$('profile')?.value!==(generic(draft)?'ocpp16j':'teltocharge'))failure('PROFILE')
      if(!s.addresses.includes(draft.address))failure('ADDRESS')
      if(!/^\d+$/.test(draft.port)||+draft.port<1024||+draft.port>65535)failure('PORT')
    }
    if(![draft.identity,draft.serial].every(v=>/^[\w-]{1,25}$/.test(v)))failure('IDENTITY')
    if(isOcpp()&&![draft.vendor,draft.model].every(v=>typeof v==='string'&&v.trim()===v&&/^[ -~]{1,20}$/.test(v)))failure('LABEL')
  }
  async function write(op,extra) {
    await recheck()
    return request(op,{confirm:true,unplugged:yes('unplugged'),...extra})
  }
  async function handle(action) {
    if(action!=='refresh')note()
    if(action==='commit')return commit()
    if(action==='back-review'&&staged&&!locked){
      staged=false
      $('nav').hidden=false
      document.querySelector('#tc footer button').hidden=false
      return draw(screen)
    }
    if(staged)failure('SAVING')
    if(action.startsWith('compat-'))return answer(action.slice(7))
    if(action.startsWith('step-')||action==='demo'||action==='help'||action==='monitor'){
      remember()
      let n=action==='demo'?7:action==='help'?8:action==='monitor'?9:Number(action.slice(5))
      if(n===2&&!s.configured)details()
      if([4,5,6,9].includes(n)&&!locked){
        const next=await request('state')
        checkRevision(next)
        s=next
      }
      return draw(n)
    }
    if(action.startsWith('sim-')){sim=action.slice(4);return draw(7)}
    if(action==='network'){details();return draw(2)}
    if(action==='reveal'){
      const el=$('secret')
      el.type=el.type==='password'?'text':'password'
      el.select()
      view.querySelector('[data-action=reveal]').textContent=el.type==='password'?'Show password':'Mask password'
      return
    }
    if(action==='forget'){erase();return draw(2)}
    if(action.startsWith('copy-')){
      const id=action.slice(5)
      const value=id==='secret'?secret:$(id)?.textContent
      if(!value)failure('COPY')
      try{await navigator.clipboard.writeText(value)}
      catch{failure('COPY')}
      note(id==='secret'?'Password copied. Store it securely, then clear your clipboard.':'Copied.')
      return
    }
    if(action==='download'||action==='pem'){
      const pem=await request('root')
      if(!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(pem)||
         pem.includes('PRIVATE KEY'))failure('INVALID_TLS')
      if(action==='pem'){
        $('pem').innerHTML=copy('public','Public certificate',pem)
        return
      }
      const url=URL.createObjectURL(new Blob([pem+'\n'],{type:'application/x-pem-file'}))
      const a=document.createElement('a')
      a.href=url
      a.download='TeltoCharge-Root.pem'
      view.appendChild(a)
      a.click()
      a.remove()
      setTimeout(()=>URL.revokeObjectURL(url),30000)
      note('Look for TeltoCharge-Root.pem in Downloads. If downloads are blocked, use Copy public PEM instead.')
      return
    }
    if(action==='refresh'){
      if(locked)failure('LOCKED')
      const next=await request('state')
      checkRevision(next)
      if(screen===9)return updateMonitor(next)
      note()
      return updateChecks(next)
    }
    if(action==='meter-enable'||action==='meter-restore'){
      const op=action.slice(6),meterRevision=s.live?.meterRevision
      if(screen!==9||!yes(action))failure('CONSENT')
      if(!meterAccess(s)[op])failure('METER')
      $(action).checked=false
      await recheck()
      if(meterRevision!==s.live?.meterRevision||!meterAccess(s)[op])failure('METER')
      const next=await request('meter',{action:op,meterRevision,confirm:true})
      checkRevision(next)
      s=next
      draw(9)
      $('reporting').open=true
      note('Request sent. Check Reporting settings for the verified result before making another change.')
      return
    }
    if(action==='stage-matter'){
      if(screen!==6||!$('matter'))failure('CONSENT')
      return stage(s.hostMode,false,yes('matter'))
    }
    if(action==='stage-off'&&!yes('off'))failure('CONSENT')
    if(action.startsWith('stage-')){
      remember()
      return stage(action==='stage-current'?s.mode:action.slice(6))
    }
    if(action==='correct'){
      details()
      s=await write('correct',{identity:draft.identity,serial:draft.serial,
        ...(generic(s)?{vendor:draft.vendor,model:draft.model}:{})})
      draft.serial=''
      draw(2)
      note('Correction saved. Restart the child bridge and verify the identity again.')
      return
    }
    if(action==='provision'||action==='rotate'){
      const payload={}
      if(action==='provision'){
        if(s.configured||screen!==2)failure('PROFILE')
        details()
        if(generic(draft)&&(!yes('experimental')||!yes('backup')||!yes('unplugged')))failure('CONSENT')
        Object.assign(payload,draft,{port:Number(draft.port)},generic(draft)?{experimental:true,passwordFormat:quiz.answers[formatIndex]}:{})
      }else if(generic(s)){
        const value=field('password-format')
        if(!validFormat(value))failure('PROFILE')
        payload.passwordFormat=value
      }
      const out=await write(action,{...payload,backedUp:yes('backup')})
      s=out.state
      draft.serial=''
      erase()
      secret=out.passwordHex
      timer=setTimeout(()=>{erase();if(screen===2&&!staged)draw(2);note('Password cleared. If it was lost, replace credentials in Security.')},300000)
      draw(2)
      note('Private files created. Save the password and public root before closing.'+(action==='rotate'?' Restart the child, then update the '+(generic(s)?'charger.':'app.'):''))
      return
    }
    if(action==='rollback'){
      if(!yes('backup'))failure('CONSENT')
      s=await write('rollback')
      erase();draw(2);note('Previous credentials restored. Restart the child and use the previous password and root.'+
        (generic(s)?' '+passwordHint(s.passwordFormat):''))
      return
    }
    if(action==='configure'){
      if(!yes('agree'))failure('CONSENT')
      const manual=yes('home'),card=yes('card'),allowWaitingStart=yes('waiting')
      if(!manual&&(card||allowWaitingStart))failure('CONSENT')
      const mode=manual?'manual':'inspect'
      s=await write('configure',generic(s)?{mode,allowHome:manual,chargerProfile:'ocpp16j'}:
        {mode,nativeNoAuth:card,allowDefaultId:card&&!yes('legacy'),allowWaitingStart,
        restoreReviewed:yes('restore'),
        allowCableAccess:card,allowHome:manual,allowWaiting:allowWaitingStart})
      draw(4)
      await stage(mode,manual)
      return
    }
    if(action.startsWith('native-')||action==='ack'||action==='cancel'){
      if(generic(s))failure('PROFILE')
      const op=action==='ack'||action==='cancel'?action:'request'
      const value=s.live?.native?.value
      if(op==='request'&&!yes('consent'))failure('CONSENT')
      if(op==='ack'&&!yes('reboot'))failure('REBOOT')
      s=await write(op,{from:value,to:action.slice(7),actual:value,allowCableAccess:yes('consent'),
        attempt:op==='ack'?s.guard?.attempt:op==='cancel'?s.queued?.attempt:undefined,
        unplugged:yes('consent')||yes('reboot'),rebootConfirmed:yes('reboot')})
      draw(4)
      note(op==='request'?'One change requested. Wait for readback, then review Access.':
        op==='ack'?'Confirmation recorded. Reconnect the child within five minutes to check the new value.':
        'The queued request was removed. Check the displayed mode.')
    }
  }
  $('view').addEventListener('change',event=>{
    if(event.target===$('profile')&&screen===1&&!s.configured){
      if(busy||staged||locked){
        event.target.value=generic(draft)?'ocpp16j':'teltocharge'
        return
      }
      remember()
      // Discard station-specific fields on profile changes. A new
      // TeltoCharge profile must retain its original request shape.
      draft.serial=''
      quiz.index=0
      quiz.answers=[]
      if(event.target.value==='ocpp16j')draft.chargerProfile='ocpp16j'
      else{
        delete draft.chargerProfile
        delete draft.vendor
        delete draft.model
      }
      draw(1)
      if(!needsCheck())$('profile').focus({preventScroll:true})
      return
    }
    if(event.target===$('meter-enable')&&$('meter-restore'))$('meter-restore').checked=false
    if(event.target===$('meter-restore')&&$('meter-enable'))$('meter-enable').checked=false
    if(event.target===$('matter')){
      view.querySelector('[data-action="stage-matter"]').disabled=yes('matter')===s.hostMatterOutlet
    }
    if(event.target===$('home')&&!yes('home')){
      for(const id of ['card','waiting']) if($(id))$(id).checked=false
    }
  })
  $('view').addEventListener('toggle',event=>{
    if(event.target.tagName==='DETAILS')host.fixScrollHeight?.()
  },true)
  document.getElementById('tc').addEventListener('click',async event=>{
    const button=event.target.closest('button[data-action]')
    if(!button||!s||busy||button.disabled)return
    busy=true
    clearTimeout(refresh)
    view.setAttribute('aria-busy','true')
    try{await handle(button.dataset.action)}
    catch(e){
      showError(e)
      if(screen===9&&!staged&&(locked||button.dataset.action==='refresh'))updateMonitor({...s,live:null})
      if(screen===4&&!staged&&(locked||button.dataset.action==='refresh'))updateChecks({...s,live:null})
    }
    finally{
      busy=false
      view.removeAttribute('aria-busy')
      if([4,9].includes(screen)&&!locked&&!staged){clearTimeout(refresh);refresh=setTimeout(poll,5000)}
      if(!$('note').hidden)$('note').scrollIntoView({block:'nearest'})
    }
  })
  function hoobsGuide(){
    document.getElementById('tc').classList.toggle('dark',document.body.classList.contains('dark-mode'))
    $('connection').textContent='HOOBS lab'
    $('nav').hidden=true
    document.querySelector('#tc footer button').hidden=true
    view.innerHTML=`<div class="kicker">Lab only</div><h2>HOOBS simulator</h2>
      <p class="hint">Try the outlet with a virtual car in an isolated test bridge.</p>
      ${msg('HOOBS is unsupported. Version 5.1.8 is outside the required range. The 5.1.17 checks used a simulated hub. Keep real chargers on Homebridge.','attention')}
      ${box('<h3>1 · Try a virtual car</h3><p>From the plugin folder, run the guide in a private terminal and choose <b>demo</b>.</p><div class="copyLine"><code>node tools/hoobs-setup.cjs</code></div><small>The terminal demo uses no charger, port or saved profile.</small>','panel')}
      ${box('<h3>2 · Show the outlet</h3><p>Choose <b>Connection → demo</b> and name the outlet. Wait at least one second after your last edit. Check the mode below, save, then reopen the form to check the values. Leave Matter off if shown.</p>'+
        '<p><strong id="tc-form-mode" role="status">Waiting for the bridge form.</strong></p>'+
        actions(button('hoobs-form','Show bridge fields →','primary')))}
      ${msg('If no form appears, open the plugin’s advanced settings and set mode to demo. See docs/HOOBS.md in the package.')}
      <details><summary>Connection and recovery</summary>
      <p>Use demo mode only. Leave OCPP settings alone and keep real credentials out of this lab.</p>
      <p>If you need to restore an installation, verify the original authorization mode and OCPP settings on the charger before switching the bridge off.</p></details>`
    // The 5.1.8 client delays the form update. Its notification reflects
    // the form buffer only. Never display arbitrary values from the event.
    host.addEventListener('configChanged',event=>{
      const data=event.data
      const mode=Array.isArray(data)&&data.length===1?data[0]?.mode:null
      $('form-mode').textContent=['off','demo','inspect','manual'].includes(mode)
        ?'Form reports '+mode+'.':'Check the mode in the bridge form.'
    })
    document.querySelector('#tc [data-action="hoobs-form"]').addEventListener('click',()=>host.showSchemaForm())
  }
  async function start(){
    try{
      if(isHoobsEditor(host,window.location.pathname))return hoobsGuide()
      host.disableSaveButton?.()
      if(host.serverEnv?.formAuth===false)failure('LOGIN')
      host.userCurrentLightingMode?.().then(mode=>document.getElementById('tc').classList.toggle('dark',mode==='dark')).catch(()=>{})
      original=blocks(await limit(host.getPluginConfig()))
      name=original[0]?.name||'EV Charger'
      s=await request('state')
      await checkHostSnapshot(original,s)
      if((original[0]?.mode??'off')!==s.hostMode)failure('STALE')
      draft.address=s.addresses.length===1?s.addresses[0]:''
      draft.identity=s.identity||draft.identity
      if(generic(s))Object.assign(draft,{vendor:s.vendor,model:s.model})
      draw(s.configured?4:0)
    }catch(e){
      showError(e)
      view.innerHTML='<p>Close this window and check the Homebridge UI service. Existing settings have been preserved.</p>'
    }finally{host.hideSpinner?.()}
  }
  window.addEventListener('pagehide',()=>{clearTimeout(refresh);clearTimeout(expiry);erase();draft.serial=''})
  host.addEventListener('ready',start,{once:true})
})()
