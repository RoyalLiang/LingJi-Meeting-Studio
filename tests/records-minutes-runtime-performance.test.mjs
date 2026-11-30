import test from 'node:test';
import assert from 'node:assert/strict';
import {createRecord,requestMinutes,commitMinutes} from '../packages/records/src/record.mjs';
import {runMinutesPipeline} from '../services/records/src/minutes-pipeline.mjs';

const config={LLM_MODEL:'fixture-model',LLM_API_URL:'http://fixture.invalid'};
function fixture(scope,count=600){
 const record=createRecord('synthetic-owner');
 record.capture=scope==='live'?'recording':'completed';record.transcription='completed';record.transcriptRevision=1;
 record.segments=Array.from({length:count},(_,i)=>({id:`s-${i}`,revision:1,sourceId:'mic',startMs:i*1000,endMs:(i+1)*1000,text:`合成议题${i}：保留条件与原始引用。`}));
 const repo={async change(_id,change){return change(record);}};
 const claim=()=>{const job=requestMinutes(record,{scope,modelVersion:'fixture-model',retry:true});job.status='running';job.fence=job.id;job.lease=Date.now()+300000;return structuredClone(job);};
 return {record,repo,claim};
}
function summarize(job){
 const source=job.snapshot.find(segment=>!segment.contextOnly);
 const items=job.summaries?job.summaries.flatMap(summary=>summary.sections.flatMap(section=>section.items)):[{text:source.text,evidence:[{segmentId:source.id,revision:source.revision}]}];
 return {title:'合成议题汇总',sections:[{heading:'合成议题',items}],actions:[]};
}

test('live pipeline checks frozen revisions with linear source reads on a long meeting',async t=>{
 const f=fixture('live'),claim=f.claim();let reads=0;
 for(const segment of f.record.segments){const id=segment.id;Object.defineProperty(segment,'id',{enumerable:true,get(){reads++;return id;}});}
 const result=await runMinutesPipeline(f.repo,f.record.id,claim,config,summarize);
 t.diagnostic(JSON.stringify({segments:f.record.segments.length,windows:result.coverage.windows,sourceIdReads:reads}));
 assert.ok(reads<f.record.segments.length*80,`snapshot guards scanned source IDs ${reads} times`);
 assert.equal(result.coverage.completed,result.coverage.windows);
});

test('reused validated windows advance displayed progress without new provider calls',async()=>{
 const f=fixture('final'),first=f.claim();
 const result=await runMinutesPipeline(f.repo,f.record.id,first,config,summarize);
 commitMinutes(f.record,first.id,result,first.fence);
 const next=f.claim();
 const reused=await runMinutesPipeline(f.repo,f.record.id,next,config,()=>assert.fail('unchanged windows must reuse the validated cache'));
 assert.ok(reused.coverage.reused>0);
 const job=f.record.jobs.find(job=>job.id===next.id);
 assert.equal(job.progress.completed,job.progress.total);
});

test('final synthesis is visible before the provider finishes merging nodes',async()=>{
 const f=fixture('final'),claim=f.claim();let synthesis=false;
 await runMinutesPipeline(f.repo,f.record.id,claim,config,job=>{
  if(job.stage==='synthesis'){
   synthesis=true;
   const progress=f.record.jobs.find(entry=>entry.id===claim.id).progress;
   assert.equal(progress.completed,progress.total);
   assert.equal(progress.stage,'synthesis');
  }
  return summarize(job);
 });
 assert.ok(synthesis);
});
test('window cache policy binds the frozen minutes Skill version',async()=>{
  const {buildMinutesManifest}=await import('../services/records/src/minutes-pipeline.mjs');
  const {builtinSkill}=await import('../services/records/src/builtin-skills.mjs');
  const job={snapshot:[{id:'s',revision:1,text:'Fixed source',startMs:0,endMs:1000}],scope:'live',template:'meeting',generation:1};
  const current=builtinSkill('minutes-runtime'),first=buildMinutesManifest(job,{},undefined,current.contractDigest),changed=buildMinutesManifest(job,{},undefined,'different-verified-skill');
  assert.equal(first.skillDigest,current.contractDigest);assert.notEqual(first.policy,changed.policy);assert.notEqual(first.windows[0].key,changed.windows[0].key);
});

test('terminal minutes history bounds failed checkpoints and retains dated and late usage', () => {
  const {record} = fixture('final', 1);
  const old = '2000-01-01T00:00:00Z';
  record.jobs = Array.from({length: 200}, (_, index) => ({
    id: String(index), status: 'failed', createdAt: old, manifest: {windows: []}, snapshot: record.segments,
    windowCache: [{key:String(index), policy:'v1', result:'a'.repeat(90000)}],
  }));
  for (const job of record.jobs.slice(0, 3)) job.usageCalls = {request:{reported:true,totalTokens:5}};
  record.jobs[0].createdAt = new Date().toISOString();
  record.events.push({type:'minutes.usage', payload:{jobId:'1'}});
  const queued = requestMinutes(record, {scope:'final'});
  assert.equal(record.jobs.length, 67);
  assert.ok(record.jobs.find(job => job.id === '0')?.usageCalls.request);
  assert.ok(record.jobs.find(job => job.id === '1')?.usageCalls.request);
  assert.ok(!record.jobs.some(job => job.id === '2'));
  assert.ok(record.jobs.filter(job => job !== queued).every(job => !job.manifest && !job.snapshot.length));
  assert.ok(record.jobs.reduce((total, job) => total + Buffer.byteLength(JSON.stringify(job.windowCache || [])), 0) < 4 * 1024 * 1024);
  assert.ok(queued.snapshot.length);
});
