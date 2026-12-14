import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import 'fake-indexeddb/auto';

const bundled=await build({stdin:{
  contents:['mobile-library','mobile','mobile-pcm','phone-writer','vault'].map(file=>'export * from "./apps/web/src/sync/'+file+'";').join('\n'),
  resolveDir:process.cwd(),loader:'ts'
},bundle:true,write:false,format:'esm'});
const mobile=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64'));

function samples(){
  let seed=123;
  const noise=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>16;};
  const frame=fn=>{
    const data=new Uint8Array(32000),view=new DataView(data.buffer);
    for(let i=0;i<16000;i++)view.setInt16(i*2,Math.round(fn(i)),true);
    return data;
  };
  const tone=i=>11600*Math.sin(i*0.071)+9000*Math.sin(i*0.173);
  const silence=new Uint8Array(32000),nearly=silence.slice();
  nearly[31999]=1;
  return [silence,silence.slice(),nearly,frame(i=>Math.sin(i*.13)*2),frame(tone),frame(i=>tone(i)+(noise()-32768)/64),
    frame(noise),new Uint8Array(484).fill(19)];
}

for(const [label,legacy,ios] of [['legacy',true,false],['v2',false,false],['v2-ios',false,true]]){
  test(label+' phone writer preserves every sample, nonce, ordering and original retry bytes',async t=>{
    const {vault,root}=await mobile.createVault(), frames=samples(), original=Buffer.concat(frames);
    const entry={id:randomUUID(),at:1700000000000,seconds:7,title:'保真样本',marks:[]};
    const writer=mobile.phoneWriter(vault,legacy,false,ios);
    const inflate=t.mock.method(globalThis,'DecompressionStream');
    try {await writer(root,entry,0,0,frames);assert.equal(inflate.mock.callCount(),0);}
    finally {inflate.mock.restore();}
    assert.deepEqual(Buffer.concat(frames),original);
    const wav=await mobile.mobilePlayback(vault,root,entry.id);
    assert.deepEqual(Buffer.from(await wav.arrayBuffer()).subarray(44),original);
    const sent=[];
    let bodyBytes=0;
    t.mock.method(globalThis,'fetch',async(path,options)=>{
      assert.equal(path,'/api/private-sync/live-audio'+(legacy?'':'-v2'));
      const {operations}=JSON.parse(options.body);
      bodyBytes+=Buffer.byteLength(options.body);
      const acknowledgements=operations.map(operation=>({id:operation.id,seq:sent.push(operation)}));
      return Response.json({acknowledgements});
    });
    const signal=new AbortController().signal;
    for(let i=0;i<8&&sent.length<8;i++)await mobile.pushLiveAudio(vault,legacy?'phone':'phone-v2',signal);
    assert.equal(sent.length,8);
    assert.equal(new Set(sent.map(operation=>operation.nonce)).size,8);
    assert.equal(new Set(sent.map(operation=>operation.id)).size,8);
    let offset=0;
    const lengths=[];
    for(const [i,operation] of sent.entries()){
      const frame=await mobile.openLiveAudio(vault,root,operation,!legacy);
      assert.equal(frame.sequence,i);assert.equal(frame.offset,offset);
      assert.deepEqual(await mobile.unpackMobilePcm(frame.pcm),frames[i]);
      lengths.push({pcm:frames[i].length,encoded:frame.pcm.bytes.length,sealed:mobile.decodeBytes(operation.body).length,json:Buffer.byteLength(JSON.stringify(operation))});
      offset+=frames[i].length/2;
    }
    t.diagnostic(JSON.stringify({label,raw:original.length,bodyBytes,lengths}));
  });
}

test('identical silence is compressed once per batch, never across recordings or batches',async t=>{
  const {vault,root}=await mobile.createVault(),frames=Array.from({length:8},()=>new Uint8Array(32000));
  const entry={id:randomUUID(),at:1700000000000,seconds:8,title:'静音',marks:[]};
  const writer=mobile.phoneWriter(vault,false,true,false);
  const gzip=t.mock.method(globalThis,'CompressionStream');
  try{
    await writer(root,entry,0,0,frames);
    assert.equal(gzip.mock.callCount(),1);
    await writer(root,entry,8,128000,frames);
    assert.equal(gzip.mock.callCount(),2);
  }finally{gzip.mock.restore();}
  const wav=await mobile.mobilePlayback(vault,root,entry.id);
  assert.deepEqual(Buffer.from(await wav.arrayBuffer()).subarray(44),Buffer.alloc(16*32000));
});

test('local-only recording skips the outbox, preserves playback and compresses each unique frame at most once', async t => {
  const {vault,root}=await mobile.createVault(),frames=samples();
  const entry={id:randomUUID(),at:1700000000000,seconds:7,title:'仅本机',marks:[]};
  const gzip=t.mock.method(globalThis,'CompressionStream');
  const send=t.mock.method(globalThis,'fetch',async()=>{throw new Error('unexpected network');});
  await mobile.phoneWriter(vault,false,false,false,true)(root,entry,0,0,frames);
  assert.ok(gzip.mock.callCount() > 0 && gzip.mock.callCount() <= frames.length);
  const playback=await mobile.mobilePlayback(vault,root,entry.id);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()).subarray(44),Buffer.concat(frames));
  for (const lane of ['phone','phone-v2']) await mobile.pushLiveAudio(vault,lane,new AbortController().signal);
  assert.equal(send.mock.callCount(),0);
  assert.equal(await mobile.hasHeldAudio(vault,entry.id),false);
});

test('phone packing overlaps within a bounded batch, drains on compression failure and keeps the source for retry', async t => {
  const {vault,root}=await mobile.createVault(), frames=samples(), raw=Buffer.concat(frames);
  const entry={id:randomUUID(),at:1700000000000,seconds:7,title:'压缩重试',marks:[]};
  const writer=mobile.phoneWriter(vault,false,true,true);
  const original=Response.prototype.arrayBuffer;
  let active=0, peak=0, attempts=0;
  const stall=t.mock.method(Response.prototype,'arrayBuffer',async function(){
    const id=++attempts;
    peak=Math.max(peak,++active);
    try {
      if(id===2)throw Error('compression failed');
      await new Promise(resolve=>setImmediate(resolve));
      return await original.call(this);
    } finally {active--;}
  });
  try { await assert.rejects(writer(root,entry,0,0,frames),/compression failed/); }
  finally { stall.mock.restore(); }
  assert.equal(active,0);
  assert.ok(peak>1 && peak<=8);
  assert.equal(await mobile.hasHeldAudio(vault,entry.id),false);
  assert.deepEqual(Buffer.concat(frames),raw);
  await writer(root,entry,0,0,frames);
  const playback=await mobile.mobilePlayback(vault,root,entry.id);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()).subarray(44),raw);
});

test('a failed playback transaction cannot expose a parallel outbox operation, and retry keeps every byte', async t => {
  const {vault,root}=await mobile.createVault(),frames=samples(),raw=Buffer.concat(frames);
  const entry={id:randomUUID(),at:1700000000000,seconds:7,title:'写入失败',marks:[]};
  const writer=mobile.phoneWriter(vault,false,true,false);
  const original=IDBDatabase.prototype.transaction;
  const fail=t.mock.method(IDBDatabase.prototype,'transaction',function(stores,...args) {
    if (Array.isArray(stores) && stores.includes('recordings') && args[0]==='readwrite') throw new Error('injected write failure');
    return original.call(this,stores,...args);
  });
  try { await assert.rejects(writer(root,entry,0,0,frames),/injected write failure/); }
  finally { fail.mock.restore(); }
  assert.equal(await mobile.hasHeldAudio(vault,entry.id),false);
  assert.deepEqual(Buffer.concat(frames),raw);
  await writer(root,entry,0,0,frames);
  assert.equal(await mobile.hasHeldAudio(vault,entry.id),true);
  const playback=await mobile.mobilePlayback(vault,root,entry.id);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()).subarray(44),raw);
});

for (const legacy of [false, true]) {
  test((legacy ? 'legacy' : 'v2') + ' blocks playback removal until the latest phone envelope has been acknowledged', async t => {
    const { vault, root } = await mobile.createVault();
    const entry = { id: randomUUID(), at: Date.now(), seconds: 1, title: '断网重试', marks: [] };
    const lane = legacy ? 'phone' : 'phone-v2';
    const data = [new Uint8Array(32000).fill(81)];
    await mobile.phoneWriter(vault, legacy, false, false)(root, entry, 0, 0, data);
    assert.equal(await mobile.hasPendingPhoneAudio(vault, entry.id), true);
    assert.equal(await mobile.hasHeldAudio(vault, entry.id), false);
    assert.equal(await mobile.hasPendingPhoneAudio((await mobile.createVault()).vault, entry.id), false);
    for (const hide of [false, true]) await assert.rejects(mobile.deleteMobileRecording(vault, entry.id, hide), /录音尚未发送/);
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      const operation = JSON.parse(options.body).operations[0];
      sent.push(operation.id);
      if (sent.length === 1) {
        await mobile.phoneWriter(vault, legacy, true, false)(root, entry, 0, 0, data);
        await mobile.releaseHeldAudio(vault, entry.id, true);
      }
      return Response.json({ acknowledgements: [{ id: operation.id, seq: sent.length }] });
    });
    const signal = new AbortController().signal;
    await mobile.pushLiveAudio(vault, lane, signal);
    assert.equal(await mobile.hasPendingPhoneAudio(vault, entry.id), true);
    assert.equal((await mobile.mobilePlayback(vault, root, entry.id)).size, 32044);
    await mobile.pushLiveAudio(vault, lane, signal);
    assert.equal(new Set(sent).size, 2);
    assert.equal(await mobile.hasPendingPhoneAudio(vault, entry.id), false);
    await mobile.deleteMobileRecording(vault, entry.id);
    assert.equal(await mobile.mobilePlayback(vault, root, entry.id), null);
  });
}

test('a strict manual recording handle survives a lost web checkpoint and refuses a foreign release', async () => {
  const { vault, root } = await mobile.createVault();
  const first = { id: randomUUID(), at: 1234, delivery: 'held', marks: [2], secret: 'never mirror this' };
  const other = { ...first, id: randomUUID() };
  await mobile.updateManualHandle(vault.id, first);
  const restored = { id: first.id, at: first.at, delivery: first.delivery, sequence: 0, offset: 0, marks: [] };
  assert.deepEqual(await mobile.manualRecordingHandle(vault.id), restored);
  assert.equal(await mobile.manualRecordingHandle(randomUUID()), null);
  await assert.rejects(mobile.updateManualHandle(vault.id, other));
  await mobile.updateManualHandle(vault.id, other, true);
  assert.deepEqual(await mobile.manualRecordingHandle(vault.id), restored);
  const entry = { ...first, seconds: 3, title: '测试恢复' };
  const write = mobile.phoneWriter(vault, false, false, false, true);
  const frame = new Uint8Array(32000);
  await write(root, entry, 0, 0, [frame]);
  await write(root, entry, 2, 32000, [frame]);
  assert.equal(await mobile.hasMobilePrefix(vault.id, entry.id, 3), false);
  await write(root, entry, 1, 16000, [frame]);
  assert.equal(await mobile.hasMobilePrefix(vault.id, entry.id, 3), true);
  await assert.rejects(mobile.deleteMobileRecording(vault, entry.id), /先恢复/);
  await mobile.updateManualHandle(vault.id, first, true);
  assert.equal(await mobile.manualRecordingHandle(vault.id), null);
  await mobile.deleteMobileRecording(vault, entry.id);
});
