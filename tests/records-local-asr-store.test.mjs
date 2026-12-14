import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepository } from '../services/records/src/repository.mjs';
import { deriveProjection } from '../services/records/src/projections.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createRecord, addSource, acknowledge, digest, publicRecord, emit, commitTranscriptBatch } from '../packages/records/src/record.mjs';

test('ASR read paths request consistent snapshots and skip fully completed sources only',async()=>{
 const {createLocalAsrStore}=await import('../services/records/src/local-asr-store.mjs');
 const reads=[],sources=[];
 const store=await createLocalAsrStore({db:{exec(){}},
  select:(sql,params)=>({sql,params}),
  getHeader:function*(){return {kind:'record',$collections:2,$audioVersion:2,$audio:{},sources:[
   {id:'finished',stopped:true,asr:{state:'completed'},watermark:2,lastSequence:2},
   {id:'tail',stopped:true,asr:{state:'completed'},watermark:1,lastSequence:2},
   {id:'live',stopped:false,asr:{state:'running'}}]};},
  transaction(operation,readOnly){
   reads.push(readOnly);
   let step=operation.next();
   while(!step.done){
    if(step.value.sql.includes("field='chunks'")&&step.value.params.length===3)sources.push(step.value.params[1]);
    step=operation.next([]);
   }
   return step.value;
  }});
 await store.inspectLocalAsr('r');await store.localAsrTail('r');await store.localAsrNeedsCleanup({id:'r',createdAt:new Date(0).toISOString()});
 assert.deepEqual(reads,[true,true,true]);
 assert.deepEqual(sources,['tail','live']);
});

for (const driver of ['sqlite','postgres']) test(`${driver} bounded ASR preserves other-source deadlines and partial feed receipts`, {skip:driver==='postgres'&&!process.env.RECORD_TEST_DATABASE_URL}, async t=>{
 const root=await mkdtemp(join(tmpdir(),'lingji-local-asr-store-'));
 const databaseUrl=driver==='postgres'?process.env.RECORD_TEST_DATABASE_URL:undefined;
 if(databaseUrl) assert.match(new URL(databaseUrl).pathname,/test/i);
 const repo=await createRepository({root,databaseUrl});
 const record=createRecord('local-asr-store-synthetic',{language:'zh',autoMinutes:false});
 t.after(async()=>{
  if(databaseUrl){
   const {Pool}=await import('pg'),sql=new Pool({connectionString:databaseUrl});
   for(const table of ['record_feed_events','record_collections','record_documents','record_collection_backups','record_audio_stats','record_audio_ranges','record_knowledge','record_knowledge_state']) await sql.query(`DELETE FROM ${table} WHERE record_id=$1`,[record.id]);
   for(const table of ['record_aggregates','record_feed_meta','record_list_projection']) await sql.query(`DELETE FROM ${table} WHERE id=$1`,[record.id]);
   await sql.end();
  }
  await repo.close();await rm(root,{recursive:true,force:true});
 });
 const one=addSource(record,{kind:'microphone'}),two=addSource(record,{kind:'display'}),bytes=Buffer.alloc(64000);
 record.gcAt=Date.now();
 for(const source of [one,two]){
  const stored=await repo.putAudio(record.id,bytes);
  acknowledge(record,{...stored,sessionId:source.sessionId,sourceId:source.id,epoch:source.epoch,sequence:0,sampleOffset:0,sampleCount:32000,sampleRate:16000,digest:digest(bytes)});
  source.asr={provider:'sensevoice-local',state:'running',streamingLanguage:'zh'};
 }
 one.stopped=true;one.lastSequence=1;
 Object.assign(record.chunks[0],{state:'processing',fence:'synthetic-fence',lease:Date.now()+180000});
 await repo.insert(record);
 await repo.changeLocalAsr(record.id,{sourceId:one.id,epoch:one.epoch},r=>{
  const chunk=r.chunks.find(c=>c.fence==='synthetic-fence');chunk.state='pending';delete chunk.fence;delete chunk.lease;
 },{streaming:true});
 const before=await repo.get(record.id);
 assert.ok(before.workAt.audio<=Date.now()+1000,'ready second source must remain runnable');
 assert.ok((await repo.listWork({lane:'audio',metadataOnly:true})).some(r=>r.id===record.id));
 await repo.changeLocalAsr(record.id,{sourceId:one.id,epoch:one.epoch},r=>{
  r.sources[0].asr.preview={text:'synthetic draft',startMs:0,updatedAt:Date.now()};emit(r,'asr.partial',{sourceId:one.id});
 },{streaming:true});
 const replay=publicRecord(before),feed=await repo.eventsAfter(record.id,before.cursor);
 for(const event of feed.events){Object.assign(replay,event.delta.set);for(const key of event.delta.remove)delete replay[key];}
 const after=publicRecord(await repo.get(record.id));
 assert.deepEqual(replay.audio,after.audio);assert.deepEqual(replay.transcription,after.transcription);
 await assert.rejects(repo.changeLocalAsr(record.id,null,r=>{r.title='must not overwrite user content';}),/invalid_local_asr_mutation/);
 assert.equal((await repo.get(record.id)).title,before.title);
});

for (const driver of ['sqlite','postgres']) test(`${driver} live transcript commits one claimed window and reproduces full list, feed, deadlines and restart state`,
  {skip:driver==='postgres'&&!process.env.RECORD_TEST_DATABASE_URL}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'lingji-live-commit-')),owner=crypto.randomUUID();
  const databaseUrl=driver==='postgres'?process.env.RECORD_TEST_DATABASE_URL:'';
  if(databaseUrl) assert.match(new URL(databaseUrl).pathname,/test/i);
  const options={root,databaseUrl,compressAggregates:true}, repo=await createRepository(options);
  const record=createRecord(owner,{autoMinutes:true}), source=addSource(record,{kind:'microphone'});
  const job={kind:'workspace-analysis',id:crypto.randomUUID(),scope:'all',owner,status:'completed'};
  const db=!databaseUrl&&new DatabaseSync(join(root,'records.sqlite'));
  const pool=databaseUrl&&new (await import('pg')).Pool({connectionString:databaseUrl});
  t.after(async()=>{
    if(pool){
      for(const table of ['record_feed_events','record_collections','record_documents','record_collection_backups','record_audio_stats','record_audio_ranges','record_knowledge','record_knowledge_state']) await pool.query(`DELETE FROM ${table} WHERE record_id=$1`,[record.id]);
      for(const table of ['record_aggregates','record_feed_meta','record_list_projection']) await pool.query(`DELETE FROM ${table} WHERE id IN ($1,$2)`,[record.id,job.id]);
      await pool.end();
    }
    if(db)db.close();
    await repo.close();await rm(root,{recursive:true,force:true});
  });
  record.gcAt=Date.now();
  const bytes=Buffer.alloc(64000), stored=await repo.putAudio(record.id,bytes);
  acknowledge(record,{...stored,sessionId:source.sessionId,sourceId:source.id,epoch:source.epoch,sequence:0,sampleOffset:0,sampleCount:32000,sampleRate:16000,digest:digest(bytes)});
  record.segments=Array.from({length:1500},(_,i)=>({id:'old-'+i,revision:1,text:'历史会议记录'+i,sourceId:source.id,speaker:'',startMs:i,endMs:i+1}));
  record.transcriptRevision=1500;
  record.translationTarget='en';record.translationLiveFromMs=1400;
  record.jobs.push({id:'old-job',status:'completed',snapshot:{text:'frozen'.repeat(20000)}});
  const fence=crypto.randomUUID();
  Object.assign(record.chunks[0],{state:'processing',fence,lease:Date.now()+60000});
  await repo.insert(record);await repo.insert(job);
  const claim={fence,generation:record.generation,chunks:record.chunks};
  const commit=r=>{
    assert.equal(r.segments.length,0,'no historical segment is hydrated');
    assert.equal(r.jobs,undefined,'no historical job is hydrated');
    r.speakers=[{id:'S1',label:'主持人',hash:'speaker'}];
    commitTranscriptBatch(r,[record.chunks[0].key],'新增片段',r.generation,'test',{turns:[{text:'新增片段',speakerId:'S1',startMs:0,endMs:2000}]});
    r.sources[0].asr={provider:'sensevoice-local',state:'queued'};
  };
  const before=publicRecord(await repo.get(record.id));
  assert.equal(await repo.commitLiveTranscript(record.id,{...claim,fence:'stale'},commit),false);
  await assert.rejects(repo.commitLiveTranscript(record.id,claim,r=>{commit(r);r.title='unexpected edit';}),/invalid_local_asr_mutation/);
  assert.equal((await repo.get(record.id)).title,before.title);
  if(db){
    db.exec("CREATE TRIGGER reject_projection BEFORE UPDATE ON record_list_projection BEGIN SELECT RAISE(ABORT,'projection_rejected');END");
    await assert.rejects(repo.commitLiveTranscript(record.id,claim,commit),/projection_rejected/);
    db.exec('DROP TRIGGER reject_projection');
    assert.deepEqual(publicRecord(await repo.get(record.id)),before);
    assert.equal((await repo.get(job.id)).status,'completed');
    assert.deepEqual(await repo.listSummaries(owner,'all','新增片段'),[]);
  }
  assert.equal(await repo.commitLiveTranscript(record.id,claim,commit),true);
  assert.equal(await repo.commitLiveTranscript(record.id,claim,commit),false);
  assert.equal((await repo.get(job.id)).status,'stale');
  const next=await repo.get(record.id);
  assert.equal(next.segments.length,1501);
  assert.equal(next.jobs[0].snapshot.text.length,120000);
  assert.equal(next.transcriptRevision,1501);
  assert.ok(Number.isFinite(next.workAt.minutes));
  assert.ok(next.workAt.intents<=Date.now());
  assert.ok(Number.isFinite(next.workAt.translation) && Number.isFinite(next.workAt['translation-live']));
  assert.equal(next.segments.at(-1).translationPending,1);
  const expected=JSON.parse(JSON.stringify(deriveProjection(next,before)));
  const actual=db?JSON.parse(db.prepare('SELECT data FROM record_list_projection WHERE id=?').get(record.id).data)
    :(await pool.query('SELECT data FROM record_list_projection WHERE id=$1',[record.id])).rows[0].data;
  assert.deepEqual(actual,expected.list);
  const feed=await repo.eventsAfter(record.id,before.cursor);
  assert.equal(feed.events.length,1);
  const {delta}=feed.events[0];
  assert.deepEqual(delta.segments,expected.events[0].delta.segments);
  Object.assign(before,delta.set);before.segments.push(...delta.segments.upsert);
  assert.deepEqual(JSON.parse(JSON.stringify(before)),JSON.parse(JSON.stringify(publicRecord(next))));
  const reopened=await createRepository(options);
  try {
    assert.deepEqual(await reopened.get(record.id),next);
    assert.equal((await reopened.listSummaries(owner,'all','新增片段'))[0].segments,1501);
  }finally{await reopened.close();}
});
