'use strict'
const fs=require('node:fs')
const {join,isAbsolute}=require('node:path')
const {isIPv4}=require('node:net')
const {execFileSync}=require('node:child_process')
const {generateKeyPairSync,randomBytes,X509Certificate,createPrivateKey}=require('node:crypto')

// The one-use issuer stays encrypted even if the process exits mid-setup.
// Its passphrase travels only through a private pipe, never argv or a file.
// Use a config file instead of req -addext for compatibility with LibreSSL.
function issueCertificate(address,storage) {
  if (!isIPv4(address) || !isAbsolute(storage)) throw Error('Invalid signing inputs')
  const parent=fs.lstatSync(storage)
  if(!parent.isDirectory() || parent.uid!==process.getuid() || (parent.mode&0o022))
    throw Error('Unsafe certificate storage')
  const passphrase=randomBytes(32).toString('hex')
  const dir=fs.mkdtempSync(join(storage,'.telto-issuer-'))
  const save=(file,bytes)=>fs.writeFileSync(join(dir,file),bytes,{mode:0o600,flag:'wx'})
  const serial=()=>'0x01'+randomBytes(16).toString('hex')
  const key=options=>generateKeyPairSync('rsa',{modulusLength:2048,
    privateKeyEncoding:{type:'pkcs8',format:'pem',...options}}).privateKey
  const run=(...args)=>execFileSync('openssl',args,{
    cwd:dir,timeout:15000,maxBuffer:65536,stdio:'pipe',input:args.includes('-passin')?passphrase+'\n':undefined,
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
    save('issuer.key',key({cipher:'aes-256-cbc',passphrase}))
    const root=run('req','-new','-x509','-sha256','-key','issuer.key','-passin','stdin','-days','3650',
      '-set_serial',serial(),'-config','local.cnf','-extensions','issuer')
    save('issuer.pem',root)
    const privateKey=key()
    save('server.key',privateKey)
    save('server.csr',run('req','-new','-sha256','-key','server.key','-subj','/CN='+address,'-config','local.cnf'))
    const leaf=run('x509','-req','-in','server.csr','-CA','issuer.pem','-CAkey','issuer.key','-passin','stdin',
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
