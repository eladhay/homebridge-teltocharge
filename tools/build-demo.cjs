'use strict'
const {readFileSync,writeFileSync}=require('node:fs')
const {join}=require('node:path')
const source=path=>readFileSync(join(__dirname,'..',path),'utf8')
const target=join(__dirname,'../demo/TeltoCharge.html')
function bundle(filename) {
  return '(()=>{const module={exports:{}};\n'+source('lib/'+filename+'.js')+'\nreturn module.exports})()'
}
const code="const modules=Object.create(null);\nconst require=name=>modules[name];\n"+
  ['measurements','profile','station'].map(name=>"modules['./"+name+"']="+bundle(name)+";\n").join('')+
  "const {simulate}="+bundle('simulator')+";"
const html=source('demo/template.html').replace('/* CORE */',()=>code)
if (process.argv.includes('--check')) {
  if (readFileSync(target,'utf8')!==html) throw Error('Run npm run demo to refresh the offline preview.')
} else writeFileSync(target,html)
