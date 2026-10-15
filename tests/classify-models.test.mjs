import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../plugins/ultragemini/scripts/lib/classify.mjs';
import { MODELS, defaults } from '../plugins/ultragemini/scripts/lib/models.mjs';
import { price, estimate } from '../plugins/ultragemini/scripts/lib/pricing.mjs';
import { generateUsage, interactionUsage, sumUsage, zeroUsage } from '../plugins/ultragemini/scripts/lib/usage.mjs';
import { plan } from '../plugins/ultragemini/scripts/lib/planning.mjs';
import { reservation } from '../plugins/ultragemini/scripts/lib/budget.mjs';
import { parseCapabilities } from '../plugins/ultragemini/scripts/lib/doctor.mjs';

const cases=[
  ...['INVALID_ARGUMENT','FAILED_PRECONDITION'].map(code=>[{status:400,code},'invalid_request',false]),
  [{status:400,code:'API_KEY_INVALID'},'auth',false],... [401,403].map(status=>[{status},'auth',false]),[{status:402},'billing',false],[{status:404,resource:'model'},'model',false],[{status:404,resource:'file'},'file_not_found',false],
  ...[408,500,502,503,504].map(status=>[{status},'server',true]),[{status:429},'rate_limit',true],
  [{status:429,body:{error:{details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'RequestsPerDayPerProject'}]}]}}},'quota',false],
  [{status:429,message:'exceeded daily quota'},'quota',false],[{status:429,body:{error:{details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'RequestsPerMinutePerProject'}]}]}}},'rate_limit',true],
  [{network:true},'network',true],[{timeout:true},'timeout',false],[{name:'AbortError'},'cancelled',false],[{cancelled:true},'cancelled',false],[{body:{promptFeedback:{blockReason:'SAFETY'}}},'blocked',false],
  ...['SAFETY','PROHIBITED_CONTENT','BLOCKLIST','SPII','RECITATION','IMAGE_SAFETY'].map(finishReason=>[{finishReason},'blocked',false]),
  ...['MAX_TOKENS','CONTINUATION'].map(finishReason=>[{finishReason},'truncated',false]),
  ...['MALFORMED_RESPONSE','MALFORMED_FUNCTION_CALL','MISSING_THOUGHT_SIGNATURE','LANGUAGE','OTHER'].map(finishReason=>[{finishReason},'provider_output',false]),
  [{finishReason:'STOP',text:''},'empty_output',true],[{finishReason:'NEW_REASON'},'unknown_finish',false],
  ...['failed','cancelled','incomplete','requires_action'].map(interactionStatus=>[{interactionStatus},'provider_output',false]),...['in_progress','queued'].map(interactionStatus=>[{interactionStatus},'timeout',false]),
  [{code:'rate_limit_exceeded'},'rate_limit',true],[{code:'service_unavailable'},'server',true],[{code:'deadline_exceeded'},'timeout',true],[{code:'quota_exceeded'},'quota',false],
  ...['parse','schema_mismatch','semantic_invalid'].map(kind=>[{kind},kind,false]),[{fileState:'FAILED'},'file_processing',false]
];
for(const [i,[input,kind,retryable]]of cases.entries())test(`classification row ${i+1}: ${kind}`,()=>{const result=classify(input);assert.equal(result.kind,kind);assert.equal(result.retryable,retryable);if(input.finishReason)assert.equal(result.provider.finishReason,input.finishReason);});
test('provider successes, thought-only emptiness, and one budgeted empty retry',()=>{
  assert.equal(classify({finishReason:'STOP',text:'{}'}),null);assert.equal(classify({interactionStatus:'completed'}),null);
  assert.equal(classify({body:{candidates:[{finishReason:'STOP',content:{parts:[{thought:true,text:'hidden'}]}}]}}).maxRetries,1);
});
test('dated prices include promotional endpoints; unknown-price budget requests are refused',()=>{
  for(const model of ['gemini-3.6-flash','gemini-3.8-flash']){assert.equal(price(model,'2026-12-31').input,0.75);assert.equal(price(model,'2027-01-01').input,1.5);}
  assert.equal(price('gemini-4-argon','2026-11-30').input,2);assert.equal(price('gemini-4-argon','2026-12-01').input,4);assert.equal(price('gemini-3.5-flash-lite','2026-10-15').output,2.5);assert.equal(price('gemini-3.5-transcribe','2026-10-15').output,12);
  assert.throws(()=>price('unknown','2026-10-15'),{kind:'unknown_price'});assert.throws(()=>price('gemini-4-argon','2026-10-14'));
  assert.throws(()=>price('constructor','2026-10-15'),{kind:'unknown_price'});
  assert.equal(estimate('gemini-4-argon',{inputTokens:1e6,outputTokens:1e6,toolTokens:0},'2026-10-15'),12);
  assert.equal(MODELS['gemini-4-argon'].maxOutput,32768);assert.equal(MODELS['gemini-3.5-transcribe'].endpoint,'interactions');assert.equal(defaults('watch','cuts').thinking,'low');assert.equal(defaults('inventory').maxOutputTokens,16384);
});
test('pure usage adapters preserve raw counters, unknown values, and bill thoughts once', () => {
  const raw = { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 7, toolUsePromptTokenCount: 2 };
  const usage = generateUsage(raw);
  assert.equal(usage.outputTokens, 17);
  assert.equal(usage.thinkingTokens, 7);
  assert.equal(usage.raw, raw);
  const interaction = interactionUsage({ total_input_tokens: 20, total_output_tokens: 10, total_thought_tokens: 3,
    input_tokens_by_modality: [{ modality: 'AUDIO', tokens: 20 }] });
  assert.equal(interaction.outputTokens, 10);
  assert.equal(interaction.thinkingTokens, 3);
  const omittedZeros = generateUsage({ promptTokenCount: 10 });
  assert.equal(omittedZeros.outputTokens, 0);
  assert.deepEqual(omittedZeros.unknown, []);
  const missing = generateUsage({});
  assert.equal(missing.outputTokens, null);
  assert.ok(missing.unknown.includes('thinkingTokens'));
  assert.equal(sumUsage([usage, missing]).outputTokens, null);
  assert.equal(sumUsage([usage, usage]).outputTokens, 34);
  assert.equal(zeroUsage().inputTokens, 0);
  assert.equal(generateUsage(null).inputTokens, null);
  assert.equal(interactionUsage(null).outputTokens, null);
  assert.equal(estimate('gemini-4-argon', generateUsage({ candidatesTokenCount: 1 }), '2026-10-15'), null);
});
test('deadline, total durations, source windows, capacity and budget reserve primitives',()=>{
  const request={kind:'watch',...defaults('watch'),media:[{id:'a',size:1024**3}],task:'x',schema:{type:'object'}},facts={a:{windowSec:60,decodeFactor:0.3}};
  const p=plan(request,facts,'2026-10-15');assert.equal(p.deadlineSec,183);assert.equal(p.cleanupSec,60);assert.equal(p.foreground,true);
  const tight=plan({...request,timeoutSec:30},facts,'2026-10-15');assert.equal(tight.deadlineSec,30);assert.equal(tight.warnings[0].code,'deadline_tight');
  assert.throws(()=>plan(request,{a:{windowSec:3601,decodeFactor:0.3}},'2026-10-15'),{kind:'too_long'});
  assert.throws(()=>plan({...request,kind:'transcribe'},{a:{windowSec:1681,decodeFactor:0.3}},'2026-10-15'),{kind:'too_long'});
  assert.throws(()=>plan({...request,kind:'inventory'},{a:{windowSec:601,decodeFactor:0.3}},'2026-10-15'),{kind:'too_long'});
  assert.throws(()=>plan({...request,mediaResolution:'high',fps:10},{a:{windowSec:1000,decodeFactor:3}},'2026-10-15'),{kind:'too_large'});
  assert.equal(reservation({...request,kind:'transcribe',model:'gemini-3.5-transcribe'},0,2,'2026-10-15'),0.03);
});
test('doctor parses old and FFmpeg 8 filter flags and exact decoder/encoder names offline',()=>{
  const text=' .. scale V->V Scale\n .S zscale V->V Scale\n T. drawtext V->V Text\n ... setpts V->V Timestamps\n VFS..D hevc Decoder\n V....D libx264 Encoder\n .. scale_cuda V->V Other';
  assert.deepEqual(parseCapabilities(text,['scale','zscale','drawtext','setpts','hevc','libx264','aac','tonemap']),{scale:true,zscale:true,drawtext:true,setpts:true,hevc:true,libx264:true,aac:false,tonemap:false});
});
