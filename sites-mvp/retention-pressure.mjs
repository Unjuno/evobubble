// A policy decision only. Integrators must persist the mode and enforce it in the write transaction.
export function retentionPressure({previous='normal', sample, quotaBytes, now, policy}) {
  if (!['normal','conserve','paused'].includes(previous)) throw new TypeError('Invalid mode');
  if (!policy || policy.enabled!==true) return {mode:'normal', evidence:'disabled', cleanupPages:0, allowNew:true};
  const {resumeBytes, conserveBytes, pauseBytes, maxAgeMs, cleanupPages}=policy;
  if (![resumeBytes,conserveBytes,pauseBytes,maxAgeMs,cleanupPages,now].every(Number.isSafeInteger) ||
      ! (resumeBytes>conserveBytes && conserveBytes>pauseBytes && pauseBytes>=0) ||
      maxAgeMs<1 || cleanupPages<1 || now<0) throw new TypeError('Invalid policy');
  const fresh=Number.isSafeInteger(quotaBytes) && quotaBytes>=resumeBytes &&
    Number.isSafeInteger(sample?.sizeAfter) && sample.sizeAfter>=0 &&
    Number.isSafeInteger(sample?.at) && sample.at>=0 && sample.at<=now &&
    now-sample.at<=maxAgeMs;
  if(!fresh) return {mode:previous,evidence:'unknown',cleanupPages:0,allowNew:previous!=='paused'};
  const free=Math.max(0,quotaBytes-sample.sizeAfter);
  let mode=previous;
  if(free>=resumeBytes) mode='normal';
  else if(previous!=='paused') {
    if(free<=pauseBytes && sample.cleanupExhausted===true) mode='paused';
    else if(free<=conserveBytes) mode='conserve';
  }
  return {mode,evidence:'measured',cleanupPages:mode==='normal'?0:cleanupPages,allowNew:mode!=='paused'};
}
