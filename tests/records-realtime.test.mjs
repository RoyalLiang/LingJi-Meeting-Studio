import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source=await readFile(new URL('../apps/web/src/record-subscription.ts',import.meta.url),'utf8');
const javascript=stripTypeScriptTypes(source).replaceAll('export function','function')+'\nexports.subscribeToRecord=subscribeToRecord;exports.applyRecordDelta=applyRecordDelta;';
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};

test('a committed event wakes SSE immediately after an empty read, including concurrent readers', async () => {
  const {mkdtemp, rm} = await import('node:fs/promises'), {tmpdir} = await import('node:os'), {join} = await import('node:path');
  const {createRepository} = await import('../services/records/src/repository.mjs');
  const {createRecordServer} = await import('../services/records/src/server.mjs');
  const {emit} = await import('../packages/records/src/record.mjs');
  const root = await mkdtemp(join(tmpdir(), 'sse-empty-wake-')), repo = await createRepository({root, databaseUrl: ''});
  const app = await createRecordServer({repo, port: 0}), controllers = [];
  try {
    const address = await app.start(), base = `http://127.0.0.1:${address.port}/api`;
    const registration = await fetch(base + '/auth/register', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email: 'wake@example.test', password: 'synthetic-wake-test-password'})});
    const account = await registration.json(), headers = {Cookie: registration.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': account.csrf, 'Content-Type': 'application/json'};
    const record = await (await fetch(base + '/records', {method: 'POST', headers, body: '{}'})).json();
    let readDone; const initialRead = new Promise(resolve => {readDone = resolve;});
    const eventsAfter = repo.eventsAfter.bind(repo);
    repo.eventsAfter = async (...args) => {const result = await eventsAfter(...args); readDone(); return result;};
    const get = repo.get.bind(repo);
    let aggregateReads = 0;
    repo.get = id => {
      if (id === record.id) aggregateReads++;
      return get(id);
    };
    const readers = await Promise.all([0, 1].map(async () => {
      const controller = new AbortController(); controllers.push(controller);
      return (await fetch(`${base}/records/${record.id}/events?after=${record.cursor}`, {headers, signal: controller.signal})).body.getReader();
    }));
    await initialRead; await new Promise(resolve => setImmediate(resolve));
    assert.equal(aggregateReads, 0, 'delta SSE must not read the full meeting snapshot');
    const started = performance.now();
    await repo.change(record.id, value => {value.notes = 'Synthetic'; emit(value, 'transcript.updated');});
    await Promise.all(readers.map(async reader => {
      let data = '', timer;
      try {
        await Promise.race([(async () => {while (!data.includes('"type":"transcript.updated"')) {const next = await reader.read(); assert.equal(next.done, false); data += new TextDecoder().decode(next.value);}})(), new Promise((_, reject) => {timer = setTimeout(() => reject(new Error('SSE wake waited for the one-second recovery poll')), 600);})]);
        assert.match(data, /event: heartbeat\ndata: \{\}\n\n/);
      } finally {clearTimeout(timer);}
    }));
    assert.ok(performance.now() - started < 600);
  } finally {for (const controller of controllers) controller.abort(); await app.stop(); await rm(root, {recursive: true, force: true});}
});

test('API unavailable is distinguished from a broken SSE stream and retries without discarding the last snapshot', async () => {
  let unavailable = false;
  const h = harness(async () => { if (unavailable) throw Object.assign(new Error('service down'), {status: 502}); return {cursor: '7'}; });
  await settle(); h.streams[0].onopen(); unavailable = true; h.streams[0].onerror();
  assert.equal(h.states.at(-1), 'reconnecting'); await h.tick();
  assert.equal(h.states.at(-1), 'unavailable'); assert.equal(h.records.at(-1).cursor, '7');
  assert.equal(h.errors.length, 0); unavailable = false; await h.tick();
  h.streams.at(-1).onopen(); assert.equal(h.states.at(-1), 'connected'); h.stop();
});
function harness(loadRecord=async()=>({cursor:'1'}),applyDelta,localBackend=false){
  const streams=[],timers=new Map(),states=[],records=[],errors=[],navigator={onLine:true};let next=0;
  class EventSource{
    constructor(url){this.url=url;this.listeners={};this.closed=false;streams.push(this);}
    addEventListener(name,handler){this.listeners[name]=handler;}
    close(){this.closed=true;}
  }
  const exports={};vm.runInNewContext(javascript,{exports,EventSource,navigator,AbortController,setTimeout(fn,delay){const id=++next;timers.set(id,{fn,delay});return id;},clearTimeout(id){timers.delete(id);}});
  const stop=exports.subscribeToRecord({recordId:'test-record',localBackend,loadRecord,applyDelta,onRecord:r=>records.push(r),onState:s=>states.push(s),onFatal:e=>errors.push(e)});
  return{streams,timers,states,records,errors,navigator,stop,apply:exports.applyRecordDelta,async tick(){const [id,timer]=timers.entries().next().value;timers.delete(id);timer.fn();await settle();return timer.delay;}};
}

test('SSE HTTP failure recreates the stream with a freshly validated snapshot cursor',async()=>{
  let cursor=1;const h=harness(async()=>({cursor:String(cursor++)}));await settle();
  const first=h.streams[0];first.readyState=2;first.onerror();
  assert.equal(first.closed,true);assert.equal(h.states.at(-1),'reconnecting');assert.equal(h.timers.size,1);
  first.onerror();assert.equal(h.timers.size,1);
  assert.equal(await h.tick(),1000);assert.equal(h.streams.length,2);assert.match(h.streams[1].url,/after=2$/);
  h.streams[1].onopen();assert.equal(h.states.at(-1),'connected');
  first.onopen();first.onerror();assert.equal(h.states.at(-1),'connected');assert.equal(h.timers.size,0);
  h.stop();assert.ok(h.streams.every(s=>s.closed));
});

test('an SSE connection that never opens retries from a newly loaded cursor', async () => {
  let cursor=0;const h=harness(async()=>({cursor:String(++cursor)}));
  await settle();assert.equal(await h.tick(),35000);assert.equal(h.streams[0].closed,true);
  assert.equal(await h.tick(),1000);assert.match(h.streams[1].url,/after=2$/);h.stop();
});

test('a local stream silent since open reconnects even before its first heartbeat', async () => {
  const h = harness(undefined, undefined, true);
  await settle();
  h.streams[0].onopen();
  assert.equal(await h.tick(), 35000);
  assert.equal(h.streams[0].closed, true);
  await h.tick();
  assert.equal(h.streams.length, 2);
  h.stop();
});

test('heartbeat-enabled SSE recovers from a silent stream without probing a comment-only server', async () => {
  let reads = 0;
  const h = harness(async () => ({cursor: String(++reads)}));
  await settle();
  const first = h.streams[0];
  first.onopen();
  assert.equal(h.timers.size, 0);
  first.listeners.heartbeat();
  const initialWatchdog = h.timers.keys().next().value;
  first.onmessage({data: JSON.stringify({projection: true})});
  assert.equal(h.timers.has(initialWatchdog), false);
  assert.equal(h.timers.size, 1);
  assert.equal(reads, 1);

  assert.equal(await h.tick(), 35000);
  assert.equal(first.closed, true);
  assert.equal(h.states.at(-1), 'reconnecting');
  assert.equal(h.records.at(-1).cursor, '1');
  assert.equal(await h.tick(), 1000);
  const second = h.streams[1];
  assert.match(second.url, /after=2$/);
  first.listeners.heartbeat();
  assert.equal(h.timers.size, 1, 'stale callbacks leave the new connection deadline intact');
  second.onopen();
  second.listeners.heartbeat();
  assert.equal(h.timers.size, 1);
  h.stop();
  assert.equal(h.timers.size, 0);
});

test('initial transient API failures retry with capped backoff; auth and access failures stop',async()=>{
  const h=harness(async()=>{throw Object.assign(new Error('unavailable'),{status:503});});await settle();
  const delays=[];for(let i=0;i<7;i++)delays.push(await h.tick());assert.deepEqual(delays,[1000,2000,4000,8000,15000,15000,15000]);h.stop();assert.equal(h.timers.size,0);
  for(const status of [401,403,404,410]){const permanent=harness(async()=>{throw Object.assign(new Error('access denied'),{status});});await settle();assert.equal(permanent.states.at(-1),'inaccessible');assert.equal(permanent.errors.length,1);assert.equal(permanent.timers.size,0);assert.equal(permanent.streams.length,0);}
});

test('disposing while loading or retrying cannot create orphaned subscriptions',async()=>{
  let resolve,signal;const h=harness(s=>{signal=s;return new Promise(r=>{resolve=r;});});h.stop();assert.equal(signal.aborted,true);resolve({cursor:'1'});await settle();assert.equal(h.streams.length,0);
  const retry=harness();await settle();retry.streams[0].onerror();retry.stop();assert.equal(retry.timers.size,0);assert.ok(retry.streams[0].closed);
});

test('revocation revalidates access, coalesces event refreshes, and ignores stale snapshots',async()=>{
  let calls=0,release;const h=harness(async()=>{calls++;if(calls===2)return new Promise(r=>{release=r;});if(calls>=4)throw Object.assign(new Error('expired'),{status:401});return{cursor:String(calls)};});await settle();
  const stream=h.streams[0];stream.onmessage();stream.listeners.reset();stream.onmessage();assert.equal(calls,2);release({cursor:'2'});await settle();assert.equal(calls,3);assert.equal(h.records.at(-1).cursor,'3');
  stream.listeners.revoked();await h.tick();assert.equal(h.states.at(-1),'inaccessible');assert.equal(h.errors[0].status,401);assert.equal(h.timers.size,0);assert.equal(h.streams.length,1);
  const offline=harness();await settle();offline.navigator.onLine=false;offline.streams[0].onerror();assert.equal(offline.states.at(-1),'offline');assert.equal(offline.timers.size,0);offline.stop();
});


test('projection notifications apply without GET; gaps refresh a snapshot',async()=>{
  let calls=0,apply;const h=harness(async()=>({cursor:String(++calls===1?1:7),segments:[],title:'initial'}),(record,delta)=>apply(record,delta));apply=h.apply;await settle();
  const stream=h.streams[0];stream.onmessage({data:JSON.stringify({projection:true,cursor:'2'})});await settle();assert.equal(calls,1);
  const delta={baseCursor:'1',cursor:'3',set:{title:'changed'},remove:[],segments:{upsert:[{id:'s',text:'delta'}],remove:[],order:['s']}};
  stream.onmessage({data:JSON.stringify({projection:true,delta})});await settle();assert.equal(calls,1);assert.equal(h.records.at(-1).segments[0].text,'delta');
  stream.onmessage({data:JSON.stringify({projection:true,delta})});await settle();assert.equal(calls,1);
  stream.onmessage({data:JSON.stringify({projection:true,delta:{...delta,baseCursor:'5',cursor:'6'}})});await settle();assert.equal(calls,2);assert.equal(h.records.at(-1).cursor,'7');h.stop();
});

test('local backend reconnects SSE without internet; Web stays offline',async()=>{
  const local=harness(undefined,undefined,true);await settle();local.navigator.onLine=false;local.streams[0].onerror();
  assert.equal(local.states.at(-1),'reconnecting');assert.equal(local.timers.size,1);await local.tick();assert.equal(local.streams.length,2);local.stop();
  const web=harness();await settle();web.navigator.onLine=false;web.streams[0].onerror();assert.equal(web.states.at(-1),'offline');assert.equal(web.timers.size,0);web.stop();
});

test('deltas received during snapshot recovery replay from its cursor without another GET', async () => {
  let reads = 0, release, apply;
  const h = harness(async () => {
    if (++reads === 1) return { cursor: '1', segments: [] };
    if (reads === 2) return new Promise(resolve => { release = resolve; });
    return { cursor: '8', segments: [] };
  }, (record, delta) => apply(record, delta));
  apply = h.apply;
  await settle();
  const stream = h.streams[0];
  for (let n = 2; n < 8; n++) {
    stream.onmessage({ data: JSON.stringify({ delta: {
      baseCursor: String(n), cursor: String(n + 1), set: { title: String(n + 1) },
      remove: [], segments: { upsert: [], remove: [] }
    } }) });
  }
  release({ cursor: '2', segments: [] });
  await settle();
  assert.equal(reads, 2);
  assert.equal(h.records.at(-1).cursor, '8');
  assert.equal(h.records.at(-1).title, '8');
  h.stop();
});
