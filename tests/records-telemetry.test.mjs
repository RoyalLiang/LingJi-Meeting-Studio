import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelemetry } from '../services/records/src/telemetry.mjs';
test('bounded stage traces preserve result and errors without recording content', async () => {
  const t = createTelemetry({ enabled:true, limit:3, sink:()=>{throw Error('sink failed');} });
  try {
    assert.equal(await t.measure('ack', {recordId:'r', pcm:'SECRET_AUDIO', text:'SECRET_TRANSCRIPT', key:'SECRET_KEY'},()=>42),42);
    const error = Error('SECRET_ERROR');
    await assert.rejects(t.measure('provider', {},()=>{throw error;}),e=>e===error);
    t.event('queue',{bytes:4}); t.event('queue',{bytes:8});
    const s=t.snapshot(); assert.equal(s.events.length,3); assert.equal(s.timings.ack.count,1);
    assert.equal(s.events[0].outcome,'error'); assert.ok(!JSON.stringify(s).includes('SECRET'));
    assert.ok(s.timings.provider.p95Ms>=0); assert.ok(s.memory.rss>0);assert.equal(s.versions.protocol,'record/v1');assert.equal(s.events[0].errorClass,'operation_failed');
  } finally { t.close(); }
});
test('disabled traces do not invoke sink or change operations',async()=>{
  const t=createTelemetry({sink:()=>assert.fail('disabled')});
  assert.equal(await t.measure('disabled',{},()=>7),7); assert.deepEqual(t.snapshot().events,[]);
});

test('frequent HTTP events preserve recent ASR timings within the stage limit', () => {
  const tracer = createTelemetry({ enabled: true, limit: 3 });
  try {
    for (const durationMs of [2000, 15, 20, 25]) tracer.event('asr.confirmed', { durationMs });
    for (let i = 0; i < 6; i++) tracer.event('http.complete', { durationMs: 1 });
    const { events, timings } = tracer.snapshot();
    assert.ok(events.every(event => event.stage === 'http.complete'));
    assert.deepEqual(timings['asr.confirmed'], { count: 4, retained: 3, p50Ms: 20, p95Ms: 25, p99Ms: 25 });
  } finally {
    tracer.close();
  }
});


test('opt-in client diagnostic export includes bounded correlation IDs and omits meeting and source data',async()=>{
  const {transpileTypeScript}=await import('./helpers/typescript.mjs');
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  const source=transpileTypeScript(await readFile(new URL('../apps/web/src/telemetry.ts',import.meta.url),'utf8')).replace(/^export /gm,'');
  const values=new Map(),sessionStorage={getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
  const traceApi=runInNewContext(source+';({trace,setTraceEnabled,clearTrace,diagnosticTrace})',{sessionStorage,performance});
  traceApi.trace('http.received',{traceId:'disabled'});
  assert.equal(traceApi.diagnosticTrace().requests.length,0);
  assert.equal(traceApi.setTraceEnabled(true),true);
  for(let i=0;i<40;i++) traceApi.trace('http.received',{traceId:'http-'+i,durationMs:i,status:200,recordId:'private-record',sourceId:'private-source'});
  traceApi.trace('http.interrupted',{traceId:'interrupted',durationMs:19});
  const snapshot=traceApi.diagnosticTrace();
  assert.equal(snapshot.requests.length,32);
  assert.equal(snapshot.requests.at(-1).traceId,'interrupted');
  assert.equal(snapshot.stages['http.received'].count,40);
  assert.doesNotMatch(JSON.stringify(snapshot),/private-record|private-source|disabled/);
  traceApi.clearTrace();
  assert.equal(traceApi.diagnosticTrace().requests.length,0);
  traceApi.trace('http.received',{traceId:'last'});
  assert.equal(traceApi.setTraceEnabled(false),false);
  assert.equal(traceApi.diagnosticTrace().requests.length,0);
});
