import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSchema, validateValue, validateInstance } from '../plugins/ultragemini/scripts/lib/schema.mjs';
import { validateBindings, mapTimes, providerSchema } from '../plugins/ultragemini/scripts/lib/timebind.mjs';

for(const keyword of ['$ref','$defs','oneOf','allOf','not','pattern','format','const','minLength','maxLength','multipleOf','patternProperties','unevaluatedProperties','title','default','examples','unknown'])test(`schema rejects ${keyword}`,()=>assert.throws(()=>validateSchema({type:'object',[keyword]:{}})));
test('schema depth, total nodes, enums, strict array caps and keyword shapes',()=>{
  let deep={type:'string'};for(let i=0;i<8;i++)deep={type:'object',properties:{next:deep}};assert.throws(()=>validateSchema(deep));
  assert.throws(()=>validateSchema({type:'object',properties:Object.fromEntries(Array.from({length:400},(_,i)=>[i,{type:'string'}]))}));
  for(const s of [{type:'string',enum:Array.from({length:101},(_,i)=>i)},{type:'string',enum:[]},{type:'string',enum:['a','a']},{type:'object',additionalProperties:true},{type:['string','null']},{type:'array',items:{type:'string'}},{type:'array',items:{type:'string'},maxItems:2001},{type:'array',items:{type:'string'},minItems:-1,maxItems:2},{type:'array',items:{type:'string'},minItems:3,maxItems:2},{type:'array',items:{type:'string'},maxItems:1.1},{type:'string',minimum:0},{type:'number',minimum:5,maximum:2},{type:'object',required:['absent']},{type:'object',properties:{a:{type:'string'}},required:['a','a']},{type:'array',items:3,maxItems:2},{type:'object',description:1},{type:'string',anyOf:[{type:'string'},{type:'number'}]}])assert.throws(()=>validateSchema(s),JSON.stringify(s));
  validateSchema({type:'array',items:{type:'integer',minimum:0,maximum:3},minItems:1,maxItems:2000});
});
test('local schema subset validates values and nullability; bounded instances',()=>{
  const schema={type:'object',properties:{a:{type:'array',items:{anyOf:[{type:'number',minimum:1,maximum:2},{type:'null'}]},minItems:1,maxItems:2},b:{type:'string',enum:['yes','no']}},required:['a','b'],additionalProperties:false};
  validateSchema(schema);validateValue({a:[1,null],b:'yes'},schema);
  validateValue({b:2,a:1},{type:'object',enum:[{a:1,b:2}]});
  for(const v of [{a:[],b:'yes'},{a:[0],b:'yes'},{a:[3],b:'yes'},{a:[1,1,1],b:'yes'},{a:['1'],b:'yes'},{a:[1],b:'other'},{a:[1]},{a:[1],b:'yes',extra:1}])assert.throws(()=>validateValue(v,schema),{kind:'schema_mismatch'});
  assert.throws(()=>validateValue(1.1,{type:'integer'}));assert.throws(()=>validateValue(null,{type:'object'}));assert.throws(()=>validateValue([],{type:'object'}));
  assert.throws(()=>validateInstance({s:'ț'.repeat(32769)}));assert.throws(()=>validateInstance(Array(100000).fill(0)));
  let v=0;for(let i=0;i<17;i++)v={v};assert.throws(()=>validateInstance(v));assert.throws(()=>validateInstance({value:NaN}));
});

const binding=(name,kind='point')=>({path:'/shots/*/'+name,kind,media:{pointer:'/shots/*/clip_id'}});
const bindings=[binding('start_s','rangeStart'),binding('end_s','rangeEnd'),binding('duration','duration')];
const timeMap={a:{windowStartSec:10,windowEndSec:20,proxyDurationSec:10,proxyVideoFps:30,audioSampleRate:48000,slowdownFactor:1},b:{windowStartSec:100,windowEndSec:105,proxyDurationSec:5,proxyVideoFps:25,audioSampleRate:16000,slowdownFactor:1}};
test('wildcards map each point/range exactly once; duration and unrelated fields stay unchanged',()=>{
  validateBindings(bindings,['a','b']);
  const input={shots:[{clip_id:'a',start_s:1,end_s:3,duration:2,other:9},{clip_id:'b',start_s:2,end_s:4,duration:2,other:8}]};
  const result=mapTimes(input,bindings,timeMap).analysis;assert.equal(result.shots[0].start_s,11);assert.equal(result.shots[1].start_s,102);assert.equal(result.shots[1].end_s,104);assert.equal(result.shots[0].duration,2);assert.equal(result.shots[0].other,9);assert.equal(input.shots[0].start_s,1);
  assert.deepEqual(mapTimes(result,bindings,timeMap,{mapped:true}).analysis,result);
  assert.deepEqual(mapTimes(input,[],timeMap).analysis,input);
  assert.equal(mapTimes({shots:[{clip_id:'a',start_s:null}]},bindings,timeMap).analysis.shots[0].start_s,null);
});
test('binding associations, overlaps and traversal are strictly validated',()=>{
  for(const b of [ [{path:'/shots/*/start_s',kind:'guess',media:{fixed:'a'}}], [{path:'/shots/*/start_s',kind:'point',media:{pointer:'/other/*/clip_id'}}], [{path:'/shots/*/start_s',kind:'point',media:{fixed:'missing'}}], [binding('start_s'),binding('start_s')], [{path:'/__proto__/x',kind:'point',media:{fixed:'a'}}], [{path:'/shots/~2',kind:'point',media:{fixed:'a'}}], [{path:'/shots/*/start_s',kind:'point',media:{fixed:'a',pointer:'/shots/*/clip_id'}}]])assert.throws(()=>validateBindings(b,['a']));
  validateBindings([{path:'/a~1b/*/time',kind:'point',media:{fixed:'a'}}],['a']);
});
test('semantic errors reject out-of-window times, invalid ranges and unknown ids',()=>{
  for(const shot of [{clip_id:'a',start_s:10.04,end_s:10.04},{clip_id:'a',start_s:-0.04,end_s:2},{clip_id:'a',start_s:3,end_s:2},{clip_id:'a',start_s:-0.01,end_s:-0.02},{clip_id:'unknown',start_s:1,end_s:2}])assert.throws(()=>mapTimes({shots:[shot]},bindings,timeMap),{kind:'semantic_invalid'});
  assert.throws(()=>mapTimes({shots:[{clip_id:'a',start_s:9}]},bindings,timeMap,{mapped:true}),{kind:'semantic_invalid'});
  const clamped=mapTimes({shots:[{clip_id:'a',start_s:-0.03,end_s:10.03}]},bindings,timeMap);assert.equal(clamped.analysis.shots[0].start_s,10);assert.equal(clamped.analysis.shots[0].end_s,20);assert.equal(clamped.warnings.length,2);
  const audioTol=mapTimes({shots:[{clip_id:'b',start_s:-0.06,end_s:5.06}]},bindings,timeMap);assert.equal(audioTol.analysis.shots[0].start_s,100);
});
test('inventory coverage and uniqueness; repeated references in shots are allowed',()=>{
  for(const clips of [[{id:'a'}],[{id:'a'},{id:'a'}],[{id:'a'},{id:'unknown'}]])assert.throws(()=>mapTimes({clips},[],timeMap,{kind:'inventory'}),{kind:'semantic_invalid'});
  mapTimes({clips:[{id:'a'},{id:'b'}]},[],timeMap,{kind:'inventory'});mapTimes({shots:[{clip_id:'a'},{clip_id:'a'}]},[],timeMap);
  assert.throws(()=>mapTimes({words:[{start_s:1},{start_s:0.94}]},[],timeMap,{kind:'transcribe'}),{kind:'semantic_invalid'});mapTimes({words:[{start_s:1},{start_s:0.96}]},[],timeMap,{kind:'transcribe'});
});
test('source-time numeric constraints are stripped only for provider validation and restored after mapping',()=>{
  const schema={type:'object',properties:{shots:{type:'array',maxItems:2,items:{type:'object',properties:{clip_id:{type:'string'},start_s:{anyOf:[{type:'number',minimum:10,maximum:20},{type:'null'}]}}}}}};
  validateSchema(schema);const provider=providerSchema(schema,[binding('start_s')]),raw={shots:[{clip_id:'a',start_s:2},{clip_id:'a',start_s:null}]};
  validateValue(raw,provider);assert.throws(()=>validateValue(raw,schema));const mapped=mapTimes(raw,[binding('start_s')],timeMap).analysis;validateValue(mapped,schema);assert.equal(mapped.shots[0].start_s,12);assert.equal(schema.properties.shots.items.properties.start_s.anyOf[0].minimum,10);
});
