'use strict'

// The optional profile lives in the host's private binding. An absent
// discriminator is the original EVC121 contract, including pilot bindings.
const isGeneric=b=>b?.chargerProfile==='ocpp16j'
const validPasswordFormat=value=>value==='text' || value==='hex'
const validLabel=value=>typeof value==='string' && value===value.trim() && /^[\x20-\x7e]{1,20}$/.test(value)
function validProfile(b) {
  if (!b || typeof b!=='object' || Array.isArray(b)) return false
  if (b.chargerProfile===undefined) return true
  return isGeneric(b) && b.setupVersion===1 && validLabel(b.vendor) && validLabel(b.model) &&
    (b.passwordFormat===undefined || validPasswordFormat(b.passwordFormat)) &&
    ['nativeNoAuth','allowDefaultId','allowWaitingStart'].every(k=>b[k]===undefined || b[k]===false) &&
    (b.allowedTags===undefined || (Array.isArray(b.allowedTags) && !b.allowedTags.length))
}

// Keep the two enrollment rules disjoint. A station never selects its
// own profile. The caller still checks the serial on both paths.
function matchesModel(expected,vendor,model) {
  if (expected.chargerProfile===undefined)
    return /^Teltonika( Energy)?$/i.test(vendor) && /^(TeltoCharge_)?EVC121[A-Z0-9]*$/i.test(model)
  return isGeneric(expected) && validLabel(vendor) && validLabel(model) &&
    expected.vendor===vendor && expected.model===model
}

module.exports={isGeneric,validLabel,validPasswordFormat,validProfile,matchesModel}
