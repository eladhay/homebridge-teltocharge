'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {build,buildMatter,problem,meterSnapshot,meterAccess,compatibility,compatibilityQuestions}=
  require(join(root,'homebridge-ui/public/editor.js'))

const sample={configured:true,chargerProfile:'ocpp16j',vendor:'Sample Energy',model:'AC One',
  child:true,aligned:true,hostMatterOutlet:false,mode:'manual',hostMode:'manual',address:'192.168.10.10',port:9443,
  identity:'Example',url:'wss://192.168.10.10:9443/ocpp/'}
const now=Date.now()
const connected={listening:true,identified:true,authenticated:true,at:now,
  connector:'Charging',connectorAt:now,session:true,canStop:true,monitoring:true,
  meter:{at:now,powerW:7000},reporting:{state:'enabled',busy:false,canRestore:true}}

test('Generic compatibility requires five explicit answers and never treats uncertainty as support',()=>{
  const choices=['yes','no','unsure']
  const combinations=[choices,choices,['text','hex','no','unsure'],choices,choices]
    .reduce((rows,values)=>rows.flatMap(row=>values.map(value=>[...row,value])),[[]])
  assert.equal(combinations.length,324)
  const pass=[]
  for(const answers of combinations){
    const expected=answers.includes('no')?'Currently unsupported':
      answers.includes('unsure')?'Needs verification':'Looks compatible'
    const result=compatibility(Object.freeze(answers))
    assert.equal(result,expected,answers.join(', '))
    if(result==='Looks compatible')pass.push(answers)
  }
  assert.deepEqual(pass,[['yes','yes','text','yes','yes'],['yes','yes','hex','yes','yes']])
})

test('A partial, sparse or malformed compatibility draft cannot reach setup',()=>{
  const pass=['yes','yes','text','yes','yes']
  const sparse=pass.slice()
  delete sparse[2]
  const inherited=Object.setPrototypeOf(sparse.slice(),{2:'text'})
  for(const draft of [null,undefined,{},'yes',[],sparse,inherited,pass.slice(0,4),[...pass,'yes']]){
    assert.equal(compatibility(draft),'Needs verification')
  }
  for(const [index] of pass.entries()){
    const wrongChoices=index===2?['yes','HEX','Text','binary',' hex ',['text']]:['hex','text','Yes']
    for(const value of [...wrongChoices,true,1,'',null,undefined]){
      const draft=pass.slice()
      draft[index]=value
      assert.equal(compatibility(draft),'Needs verification')
    }
  }
})

test('Each requirement has its own guidance and explanation, with metering optional',()=>{
  assert.equal(compatibilityQuestions.length,5)
  const guidance=compatibilityQuestions.map(({title,question,guide,reason})=>{
    for(const value of [title,question,guide,reason])assert.ok(value.trim().length)
    return [title,question,guide,reason].join(' ')
  }).join(' ')
  assert.equal(new Set(compatibilityQuestions.map(item=>item.reason)).size,5)
  for(const topic of [/connector/i,/OCPP 1\.6/i,/WSS/i,/Basic/i,/40/,/certificate/i,
    /vendor/i,/model/i,/serial/i,/Available/i,/Preparing/i,/Start/i,/Stop/i]){
    assert.match(guidance,topic)
  }
  const secure=compatibilityQuestions[2]
  for(const topic of [/WSS/,/HTTP Basic/,/private root/,/PEM/,/validate.*IPv4/,/identity.*username/])
    assert.match(secure.question+' '+secure.guide,topic)
  assert.match(secure.reason,/Text.*40 literal characters.*Hex.*20 bytes.*Not sure/)
  assert.ok(compatibilityQuestions.every(item=>!/meter|watts|power readings/i.test(item.title)))
})

test('Generic profile is private, including when the Matter outlet is staged',()=>{
  const child={username:'02:01:02:03:04:05',port:51234,hap:{enabled:false},matter:{enabled:true}}
  const entry={platform:'TeltoCharge',name:'Garage',mode:'manual',bindAddress:sample.address,port:9443,_bridge:child}
  for(const passwordFormat of [undefined,'text','hex']){
    const state={...sample,passwordFormat,previousPasswordFormat:'hex'}
    assert.deepEqual(build([entry],state,'manual','Garage'),[entry])
    assert.deepEqual(buildMatter([entry],state,true),[{...entry,matterOutlet:true}])
  }
})

test('Generic connection advice follows the active Basic format and exact boot fields',()=>{
  const advice=(error,passwordFormat)=>problem({...sample,passwordFormat,previousPasswordFormat:'hex',live:{...connected,error}})
  assert.match(advice('identity'),/vendor.*model.*serial/i)
  assert.equal(advice('credentials'),advice('credentials','text'))
  assert.match(advice('credentials'),/Text.*40.*literal text/)
  assert.match(advice('credentials','hex'),/Hex.*40.*20 bytes/)
  assert.doesNotMatch(advice('credentials','hex'),/literal text/)
  assert.throws(()=>advice('credentials','unknown'),/PROFILE/)
  assert.match(advice('tls'),/WSS/)
  for(const value of ['identity','credentials','tls'])
    assert.doesNotMatch(advice(value),/Teltonika|EVC121|Level 2/)
})

test('Passive readings never offer configuration or promote a stale report to zero',()=>{
  const access=meterAccess({...sample,live:connected},now)
  assert.deepEqual(Object.keys(access),['reason'])
  assert.match(access.reason,/settings unchanged/)
  const snapshot=patch=>meterSnapshot({...connected,...patch},now,null,true).replace(/<[^>]+>/g,'')
  assert.match(snapshot({}),/Power7 kW/)
  assert.match(snapshot({meter:{at:now,powerW:0}}),/Power0 W/)
  for(const change of [{session:false},{uncertain:true},{meter:null},{meter:{at:now-45000,powerW:7000}},
    {monitoring:false},{identified:false},{connector:'Unknown'},{connector:'Finishing'}])
    assert.doesNotMatch(snapshot(change),/Power7 kW|Power0 W|Reporting settings below/)
})
