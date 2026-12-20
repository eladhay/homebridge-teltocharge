'use strict'

// Each logger keeps its own counters across socket reconnects. Use a fixed
// event name for noisy conditions only. No frame data, IDs, timers or files.
const WINDOW=5*60*1000
function eventLog(host,clock=()=>performance.now()) {
  const last=new Map()
  function emit(level,text,event) {
    if (event) {
      const previous=last.get(event)
      const now=clock()
      if (previous && now>=previous.at && now-previous.at<WINDOW) {
        previous.skipped++
        return
      }
      if (previous?.skipped) text+=' Suppressed '+previous.skipped+(previous.skipped===1?' repeat.':' repeats.')
      last.set(event,{at:now,skipped:0})
    }
    host[level]?.(text)
  }
  return {
    debug:(text,event)=>emit('debug',text,event),
    info:(text,event)=>emit('info',text,event),
    warn:(text,event)=>emit('warn',text,event),
    error:text=>host.error(text)
  }
}
module.exports={eventLog}
