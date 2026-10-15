import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setup, ROOT, testEnvironment } from './helpers.mjs';
import { contained, remove, contains } from '../plugins/ultragemini/scripts/lib/paths.mjs';
import { atomic, readJson } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { claim, liveLease, newRunId } from '../plugins/ultragemini/scripts/lib/store.mjs';
import { records, intent, transition } from '../plugins/ultragemini/scripts/lib/journal.mjs';
import { ledgerEvent, readLedger, totals, recoverReservations } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { gc, purge } from '../plugins/ultragemini/scripts/lib/maintenance.mjs';
import { cacheKey, cacheIdentity, canonical, cacheRead, cacheWrite } from '../plugins/ultragemini/scripts/lib/cache.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { compact, addSecrets, clean } from '../plugins/ultragemini/scripts/lib/output.mjs';

const worker=(args)=>new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[path.join(ROOT,'tests/fixtures/journal-writer.mjs'),...args],{env:testEnvironment(),windowsHide:true,stdio:['ignore','ignore','pipe']});let err='';p.stderr.on('data',b=>err+=b);const timer=setTimeout(()=>p.kill(),10000);
  p.on('error',reject);p.on('close',code=>{clearTimeout(timer);code===0?resolve():reject(new Error(err));});
});
test('junction ancestors above storage are allowed; links below storage remain refused', async t => {
  const s = await setup(t);
  const real = path.join(s.dir, 'redirected-profile');
  const alias = path.join(s.dir, 'profile-junction');
  await fs.mkdir(real);
  await fs.symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const root = path.join(alias, 'storage');
  await fs.mkdir(root);
  const target = await contained(root, 'private.json');
  await atomic(root, target, { ok: true });
  assert.equal((await readJson(target)).ok, true);
  const below = path.join(root, 'escape');
  await fs.symlink(real, below, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(() => contained(root, 'escape', 'source'), { kind: 'path' });
    await assert.rejects(() => remove(root, below), { kind: 'path' });
  } finally {
    await fs.unlink(below);
    await fs.unlink(alias);
  }
});
test('atomic writes survive concurrent publication; paths and removals refuse traversal and junctions',async t=>{
  const s=await setup(t),root=s.ctx.root,file=path.join(root,'atomic.json');await Promise.all(Array.from({length:10},(_,i)=>atomic(root,file,{i,data:'ț'.repeat(1000)})));assert.equal(typeof(await readJson(file)).i,'number');
  assert.equal(contains(root,root+'-outside'),false);await assert.rejects(()=>contained(root,'..','escape'),{kind:'path'});await assert.rejects(()=>remove(root,root),{kind:'path'});
  const outside=path.join(s.dir,'outside');await fs.mkdir(outside);await fs.writeFile(path.join(outside,'keep'),'source');
  const link=path.join(root,'linked');await fs.symlink(outside,link,process.platform==='win32'?'junction':'dir');
  await assert.rejects(()=>contained(root,'linked','keep'),{kind:'path'});await assert.rejects(()=>remove(root,link),{kind:'path'});assert.equal(await fs.readFile(path.join(outside,'keep'),'utf8'),'source');await fs.unlink(link);
  const dir=path.join(root,'nested');await fs.mkdir(dir);const nested=path.join(dir,'junction');await fs.symlink(outside,nested,process.platform==='win32'?'junction':'dir');await assert.rejects(()=>remove(root,dir),{kind:'path'});await fs.unlink(nested);
});
test('run id claims are exclusive; live leases protect status and cache',async t=>{
  const s=await setup(t);assert.match(newRunId(),/^\d{8}t\d{6}z-[0-9a-f]{6}$/);const r=await claim(s.ctx,'exclusive-run',s.request);await assert.rejects(()=>claim(s.ctx,'exclusive-run',s.request),{kind:'run_id_conflict'});assert.equal(liveLease(r.status),true);
  assert.equal(liveLease({...r.status,lease:{...r.status.lease,heartbeatAt:'2000-01-01T00:00:00Z'}}),true);
  assert.equal(liveLease({...r.status,lease:{pid:2147483647,hostname:os.hostname(),heartbeatAt:'2000-01-01T00:00:00Z'}}),false);
  assert.equal(liveLease({...r.status,state:'done'}),false);
  const key='a'.repeat(64);r.status.cacheKeysInUse=[key];await s.ctx.write(path.join(r.dir,'status.json'),r.status);await s.ctx.write(path.join(s.ctx.dir,'cache',key+'.json'),{privacy:'client',expiresAt:'2000-01-01T00:00:00Z'});
  assert.deepEqual((await gc(s.ctx,null)).skippedKeys,[key]);assert.ok((await purge(s.ctx,{cache:key})).skipped.includes(key));await assert.rejects(()=>purge(s.ctx,{run:'exclusive-run'}),{kind:'run_live'});assert.equal((await purge(s.ctx,{allClient:true})).removed.length,0);
});
test('per-upload journal concurrency, forward transitions, credential ownership and live leases',async t=>{
  const s=await setup(t);await Promise.all([worker([s.ctx.root,'journal','1']),worker([s.ctx.root,'journal','2']),worker([s.ctx.root,'journal','3'])]);assert.equal((await records(s.ctx)).length,24);assert.ok((await records(s.ctx)).every(r=>r.state==='deleted'&&r.attempts===2));
  const pending=await intent(s.ctx,{runId:'stale-upload',keyId:'abcdef0123456789'});await assert.rejects(()=>transition(s.ctx,pending.uploadId,'intent'));await transition(s.ctx,pending.uploadId,'created','files/x');await transition(s.ctx,pending.uploadId,'delete_failed');await transition(s.ctx,pending.uploadId,'deleted');await assert.rejects(()=>transition(s.ctx,pending.uploadId,'created','files/y'));
  const r=await claim(s.ctx,'live-upload1',s.request),live=await intent(s.ctx,{runId:r.status.runId,keyId:'abcdef0123456789'});const report=await gc(s.ctx,'abcdef0123456789');assert.ok(!report.pending.some(x=>x.uploadId===live.uploadId));assert.equal((await records(s.ctx)).find(x=>x.uploadId===live.uploadId).state,'intent');
  const foreign=await intent(s.ctx,{runId:'foreign-run1',keyId:'1111111111111111'}),own=await intent(s.ctx,{runId:'own-run123',keyId:'abcdef0123456789'});
  for(const record of [foreign,own]) await s.ctx.write(path.join(s.ctx.dir,'journal',record.uploadId+'.json'),{...record,updatedAt:'2000-01-01T00:00:00Z'});
  const report2=await gc(s.ctx,'abcdef0123456789');assert.ok(report2.pending.some(r=>r.uploadId===foreign.uploadId&&!r.keyMatches));assert.equal((await records(s.ctx)).find(x=>x.uploadId===foreign.uploadId).state,'intent');assert.equal((await records(s.ctx)).find(x=>x.uploadId===own.uploadId).state,'abandoned_reconcile');
});
test('ledger concurrent admission and exactly-one-outcome budget arithmetic',async t=>{
  const s=await setup(t);await Promise.all([worker([s.ctx.root,'ledger','1']),worker([s.ctx.root,'ledger','2'])]);const entries=await readLedger(s.ctx);assert.equal(entries.length,1);assert.equal(totals(entries).reservedUsd,0.75);
  const base={runId:'account-run1',batch:0,attempt:1,model:'gemini-3.8-flash',privacy:'client',usd:0.1};await ledgerEvent(s.ctx,{...base,type:'reserve'});await ledgerEvent(s.ctx,{...base,type:'settle',usd:0.05});await ledgerEvent(s.ctx,{...base,type:'uncertain'});await ledgerEvent(s.ctx,{...base,type:'release',usd:0});const result=totals(await readLedger(s.ctx),{runId:base.runId});assert.equal(result.totalUsd,0.05);assert.equal(result.uncertainUsd,0);assert.equal(result.reservedUsd,0);
  assert.equal((await readLedger(s.ctx)).filter(e=>e.runId===base.runId&&['settle','uncertain','release'].includes(e.type)).length,1);
  await recoverReservations(s.ctx,entries[0].runId);await recoverReservations(s.ctx,entries[0].runId);const all=await readLedger(s.ctx);assert.equal(all.filter(e=>e.runId===entries[0].runId&&e.type==='uncertain').length,1);assert.equal(totals(all).totalUsd,0.8);
});
test('cache identity changes for each effective field; canonical equivalence and privacy TTL',async t=>{
  const s=await setup(t),r=await validateRequest(s.request,{testMode:true}),timeMap={clip:{sourceSha256:'hash',recipe:'echo-v1',prepIdentity:{recipe:'r',filters:'identity',geometry:[1,2],fps:30,audio:'mono',ffmpeg:'version',encoders:['h264']}}};
  const identity=cacheIdentity(r,'project-a','origin-a',timeMap),key=cacheKey(identity);let mutations=0;
  const visit=(v,keys=[])=>{
    if(v&&typeof v==='object')for(const k of Object.keys(v))visit(v[k],[...keys,k]);
    else {const copy=JSON.parse(JSON.stringify(identity)),parent=keys.slice(0,-1).reduce((o,k)=>o[k],copy),last=keys.at(-1);parent[last]=typeof v==='number'?v+1:typeof v==='string'?v+'x':v===null?'changed':'added';assert.notEqual(cacheKey(copy),key,keys.join('/'));mutations++;}
  };visit(identity);assert.ok(mutations>30);
  const changedMeta=cacheIdentity({...r,label:'different',meta:{echoResult:{answer:'other'}}},'project-a','origin-a',timeMap);assert.equal(cacheKey(changedMeta),key);assert.equal(canonical({b:'t\u0326',a:1}),canonical({a:1,b:'ț'}));
  for(const privacy of ['client','non-client']) {
    const request={...r,privacy};await cacheWrite(s.ctx,key,{request,runId:'cache-origin1',analysis:{answer:'yes'},usage:{inputTokens:2},modelVersion:'v',timeMap});
    const entry=await cacheRead(s.ctx,key,privacy,()=>{});assert.ok(entry);assert.equal(Math.round((Date.parse(entry.expiresAt)-Date.parse(entry.createdAt))/86400000),privacy==='client'?7:30);
    assert.equal(await cacheRead(s.ctx,key,privacy,()=>{throw new Error('invalid schema');}),null);
    entry.expiresAt='2000-01-01T00:00:00Z';await s.ctx.write(path.join(s.ctx.dir,'cache',key+'.json'),entry);assert.equal(await cacheRead(s.ctx,key,privacy,()=>{}),null);
  }
});
test('all-state paging bounds, private files and recursive secret redaction',async t=>{
  const s=await setup(t),secret='secret-with-ț-123';addSecrets(secret);assert.deepEqual(clean({a:secret,b:'https://example.test/upload/session?token=abc'}),{a:'[REDACTED]',b:'[REDACTED_UPLOAD_URL]'});
  for(const ok of [true,false]) {
    const full={ultragemini:1,ok,state:ok?'done':'failed',result:{text:'x'.repeat(20000)},error:ok?undefined:{kind:'server',message:secret+' '.repeat(10000)},meta:{secret}},small=await compact(full,{root:s.ctx.root,write:s.ctx.write});
    assert.ok(JSON.stringify(small).length<8000);assert.ok(small.paged.file);if(!ok)assert.ok(small.detailFile);const disk=await fs.readFile(small.paged.file,'utf8');assert.ok(disk.length>20000);assert.ok(!disk.includes(secret));
    if(process.platform!=='win32')assert.equal((await fs.stat(small.paged.file)).mode&0o777,0o600);
  }
});
test('purge all-client and retention remove only inactive generated artifacts',async t=>{
  const s=await setup(t),client=await claim(s.ctx,'client-old1',{...s.request,privacy:'client'}),other=await claim(s.ctx,'other-run1',s.request);
  client.status.state='done';client.status.startedAt='2000-01-01T00:00:00Z';await s.ctx.write(path.join(client.dir,'status.json'),client.status);await s.ctx.write(path.join(client.dir,'result.json'),{ok:true,provenance:{policy:{privacy:'client'}}});
  const pending=await intent(s.ctx,{runId:'client-old1',keyId:'abcdef0123456789'});
  for(const [key,privacy]of [['b'.repeat(64),'client'],['c'.repeat(64),'non-client']])await s.ctx.write(path.join(s.ctx.dir,'cache',key+'.json'),{privacy,expiresAt:'2099-01-01T00:00:00Z'});
  const expired=await gc(s.ctx,'abcdef0123456789');assert.ok(expired.pending.length);assert.ok(expired.removed.includes('client-old1'));await assert.rejects(fs.access(client.dir),{code:'ENOENT'});
  const result=await purge(s.ctx,{allClient:true});assert.ok(result.removed.includes('b'.repeat(64)));assert.ok(result.pending.some(r=>r.uploadId===pending.uploadId));await fs.access(other.dir);await fs.access(path.join(s.ctx.dir,'cache','c'.repeat(64)+'.json'));assert.ok((await records(s.ctx)).some(r=>r.uploadId===pending.uploadId));
  assert.equal(await fs.readFile(path.join(s.projectRoot,'clip ț.mp4'),'utf8'),'offline source');
});
