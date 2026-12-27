import { readHelperWork } from './helper-reads.mjs'
// Use exactly the automatic watcher's request and idempotency identity. Never create a new user ask.
// `read`: where the state.db reads run (the Service's slow-reads worker, issue 1041).
export async function resumeHelper({ sessionDbPath, sessionId, admit, now=Date.now(), read=input=>readHelperWork(sessionDbPath,input) }) {
  const found=await read({op:'resume',sessionId,now})
  if(!found) return {status:409,body:{error:'helper_not_resumable'}}
  const {pending,token}=found
  const key=pending.key??`wizard-follow-through-${pending.sessionId}-${pending.messageId}`
  try {
    await admit(sessionId,pending.input??'[Wizard follow-through] The delegated results above have arrived. Finish the original request now.',key,token)
  } catch(error) {
    if(error?.status===410) return {status:409,body:{error:'helper_not_resumable'}}
    throw error
  }
  return {status:202,body:{ok:true,state:'queued'}}
}
