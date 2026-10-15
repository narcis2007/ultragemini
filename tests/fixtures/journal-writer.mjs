import { project } from '../../plugins/ultragemini/scripts/lib/store.mjs';
import { intent, transition } from '../../plugins/ultragemini/scripts/lib/journal.mjs';
import { ledgerEvent } from '../../plugins/ultragemini/scripts/lib/ledger.mjs';
import { template } from '../../plugins/ultragemini/scripts/lib/policy.mjs';
const [root,mode,index]=process.argv.slice(2),ctx=await project(root,template()),runId=`writer-${index.padStart(8,'0')}`;
if(mode==='journal') {
  for(let i=0;i<8;i++){const r=await intent(ctx,{runId,keyId:'abcdef0123456789'});await transition(ctx,r.uploadId,'created','files/test');await transition(ctx,r.uploadId,'deleted');}
}else {
  try{await ledgerEvent(ctx,{runId,type:'reserve',model:'gemini-3.8-flash',privacy:'client',usd:0.75},{perRun:1,perDay:1});}catch(e){if(e.kind!=='budget')throw e;}
}
