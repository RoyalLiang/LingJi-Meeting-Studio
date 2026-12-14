import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {flushAudioObject} from '../services/records/src/audio-storage-sync.mjs';

test('Windows audio flush opens the committed object without truncating bytes and propagates failure',async()=>{
 const root=await mkdtemp(join(tmpdir(),'lingji-object-flush-')),file=join(root,'object');
 try{
  const bytes=Buffer.from([0,1,2,255]);await writeFile(file,bytes);
  await flushAudioObject(file,join(root,'unused-directory'),'win32');
  assert.deepEqual(await readFile(file),bytes);
  await assert.rejects(flushAudioObject(join(root,'missing'),root,'win32'),{code:'ENOENT'});
 }finally{await rm(root,{recursive:true,force:true});}
});
test('POSIX directory flush remains active before the audio object is acknowledged',{skip:process.platform==='win32'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'lingji-directory-flush-'));
 try{await flushAudioObject(join(root,'unused-file'),root,process.platform);await assert.rejects(flushAudioObject(join(root,'unused-file'),join(root,'missing'),process.platform),{code:'ENOENT'});}
 finally{await rm(root,{recursive:true,force:true});}
});

test('concurrent audio links share only a not-yet-started directory sync and propagate failure to all waiters',
  {skip:process.platform==='win32'},async t=>{
  const {createAudioWriter}=await import('../services/records/src/audio-storage-sync.mjs');
  const {open}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'lingji-sync-race-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sample=await open(root,'r'),prototype=Object.getPrototypeOf(sample),sync=prototype.sync;await sample.close();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let calls=0,fail=false,linked=0;
  t.mock.method(prototype,'sync',async function(){
    calls++;
    if(calls===1){entered.resolve();await release.promise;}
    if(fail)throw new Error('disk unavailable');
    return sync.call(this);
  });
  const writer=createAudioWriter(),publish=key=>writer(root,join(root,key),Buffer.from(key),async()=>{linked++;});
  const early=Promise.all([publish('one'),publish('two'),publish('one')]);
  await entered.promise;
  assert.equal(linked,2);
  const late=publish('later');
  await late;
  assert.equal(calls,2,'a later link cannot use the earlier in-flight barrier');
  release.resolve();await early;
  fail=true;
  const failures=await Promise.allSettled([publish('three'),publish('four')]);
  assert.ok(failures.every(row=>row.status==='rejected'&&/disk unavailable/.test(row.reason.message)));
  assert.equal(calls,3);
  fail=false;await publish('three');
  assert.equal(calls,4,'a failed barrier is never reused');
});
