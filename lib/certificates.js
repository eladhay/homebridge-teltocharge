'use strict'
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {isIPv4}=require('node:net')
const {execFileSync}=require('node:child_process')
const {generateKeyPairSync,randomBytes,X509Certificate,createPrivateKey}=require('node:crypto')

// The issuer only signs this one leaf. Its key never enters Homebridge storage.
// Use a config file instead of req -addext for compatibility with LibreSSL.
function issueCertificate(address) {
  if (!isIPv4(address)) throw Error('Invalid address')
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-issuer-'))
  const save=(file,bytes)=>fs.writeFileSync(join(dir,file),bytes,{mode:0o600,flag:'wx'})
  const serial=()=>'0x01'+randomBytes(16).toString('hex')
  const key=()=>generateKeyPairSync('rsa',{modulusLength:2048,
    privateKeyEncoding:{type:'pkcs8',format:'pem'}}).privateKey
  const run=(...args)=>execFileSync('openssl',args,{
    cwd:dir,timeout:15000,maxBuffer:65536,stdio:['ignore','pipe','pipe'],
    env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:dir,OPENSSL_CONF:join(dir,'local.cnf')}
  })
  try {
    const label=randomBytes(5).toString('hex')
    save('local.cnf',`[req]
prompt=no
distinguished_name=dn
[dn]
CN=TeltoCharge local ${label}
[issuer]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[server]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:${address}
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
`)
    save('issuer.key',key())
    const root=run('req','-new','-x509','-sha256','-key','issuer.key','-days','3650',
      '-set_serial',serial(),'-config','local.cnf','-extensions','issuer')
    save('issuer.pem',root)
    const privateKey=key()
    save('server.key',privateKey)
    save('server.csr',run('req','-new','-sha256','-key','server.key','-subj','/CN='+address,'-config','local.cnf'))
    const leaf=run('x509','-req','-in','server.csr','-CA','issuer.pem','-CAkey','issuer.key',
      '-set_serial',serial(),'-sha256','-days','365','-extfile','local.cnf','-extensions','server')
    const result={key:privateKey,cert:leaf,root}
    verifyCertificates(result,address)
    return result
  } finally {
    fs.rmSync(dir,{recursive:true,force:true})
  }
}

function verifyCertificates({key,cert,root},address) {
  const leaf=new X509Certificate(cert)
  if (leaf.ca || !leaf.checkPrivateKey(createPrivateKey(key))) throw Error('Invalid server certificate')
  const issuer=root && new X509Certificate(root)
  if (issuer && (!issuer.ca || !issuer.verify(issuer.publicKey) ||
      !leaf.checkIssued(issuer) || !leaf.verify(issuer.publicKey) || !leaf.checkIP(address)))
    throw Error('Invalid certificate chain')
  return {leaf,issuer}
}

module.exports={issueCertificate,verifyCertificates}
