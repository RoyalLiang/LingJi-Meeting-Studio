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
        // An older tab used put() and could replace an in-flight operation.
        // Simulate that write even though the new handoff rejects collisions.
        const { operation: replacement } = await mobile.heldAudio(vault, entry.id, 0);
        await outboxRow([vault.id, lane, entry.id, 0], replacement);
        await mobile.releaseHeldAudio(vault, entry.id, { fallback:true, v2:!legacy });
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


test('native restore authenticates saved frames even with the expected row count and checks the short tail', async () => {
  const { vault, root } = await mobile.createVault();
  const entry = { id: randomUUID(), at: Date.now(), seconds: 17, title: '恢复完整性', marks: [] };
  const writer = mobile.phoneWriter(vault, false, false, false, true);
  const frames = Array.from({length: 17}, (_,i)=>new Uint8Array(i===16 ? 404 : 32000).fill(i));
  const samples = 16*16000 + 202;
  for(let i=0;i<frames.length;i+=8) await writer(root, entry, i, i*16000, frames.slice(i,i+8));
  const check = (signal, length=samples) => mobile.verifyMobilePrefix(vault, root, entry.id, 17, length, signal);
  assert.equal(await check(),true);
  assert.equal(await check(undefined,samples-1),false);
  await assert.rejects(check(AbortSignal.abort()),{name:'AbortError'});
  await assert.rejects(mobile.verifyMobilePrefix(vault, new Uint8Array(32), entry.id, 17, samples), /资料库/);
  const db = await new Promise((resolve,reject)=>{
    const req = indexedDB.open('lingji-mobile-library');
    req.onsuccess = ()=>resolve(req.result);
    req.onerror = ()=>reject(req.error);
  });
  const update = (sequence, transform) => new Promise((resolve,reject)=>{
    const tx=db.transaction('audio','readwrite');
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    const store=tx.objectStore('audio'),key=[vault.id,entry.id,sequence],read=store.get(key);
    read.onsuccess=()=>store.put(transform(read.result),key);
  });
  try {
    await update(15, envelope=>{ new Uint8Array(envelope.body)[5]^=1; return envelope; });
    assert.equal(await mobile.hasMobilePrefix(vault.id,entry.id,17),true);
    await assert.rejects(mobile.mobilePlayback(vault,root,entry.id));
    assert.equal(await check(),false);
    await writer(root,entry,15,15*16000,[frames[15]]);
    assert.equal(await check(),true);
    const invalid = await mobile.sealBinary(root,vault,'phone-pcm/2',entry.id+':16',new Uint8Array([1,1,148,1,2,3]));
    await update(16,()=>invalid);
    assert.equal(await check(),false);
    await writer(root,entry,16,16*16000,[frames[16]]);
    assert.equal(await check(),true);
    const playback=await mobile.mobilePlayback(vault,root,entry.id);
    assert.deepEqual(Buffer.from(await playback.arrayBuffer()).subarray(44),Buffer.concat(frames));
  } finally {db.close();}
});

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

test('numbered upload retries the exact same page after local ACK transaction abort', async t => {
  const {vault,root}=await mobile.createVault(), id=randomUUID();
  await mobile.queueLiveAudio(vault,root,id,'同步恢复',{kind:'finish',sequence:0});
  const sent=[];
  t.mock.method(globalThis,'fetch',async (_,options)=>{
    const {upload}=JSON.parse(options.body);
    sent.push(upload);
    return Response.json({acknowledgements:[{id:upload.operations[0].id,seq:1}]});
  });
  const send=()=>mobile.pushLiveAudio(vault,'phone-v2',new AbortController().signal,false,true);
  const del=IDBObjectStore.prototype.delete;
  const fault=t.mock.method(IDBObjectStore.prototype,'delete',function(...args){
    const result=del.apply(this,args);
    if(this.name==='live-outbox')this.transaction.abort();
    return result;
  });
  try {await assert.rejects(send());} finally {fault.mock.restore();}
  assert.equal(await mobile.hasPendingPhoneAudio(vault,id),true);
  await send();
  assert.equal(sent.length,2);
  assert.deepEqual(sent[0],sent[1]);
  assert.equal(await mobile.hasPendingPhoneAudio(vault,id),false);
});

test('direct ACK releases only its own final packet and transport generation',async()=>{
  const {vault,root}=await mobile.createVault(), id=randomUUID();
  for(const legacy of [false,true])await mobile.queueLiveAudio(vault,root,id,'直传',{kind:'finish',sequence:0},legacy,true);
  const packet=await mobile.heldAudio(vault,id,0);
  assert.equal(packet.v2,true);
  const proof={fallback:false,v2:true,sequence:0,operationId:packet.operation.id};
  await assert.rejects(mobile.releaseHeldAudio(vault,id,{...proof,sequence:1}));
  await assert.rejects(mobile.releaseHeldAudio(vault,id,{...proof,operation:{...packet.operation, body:'changed'}}));
  assert.deepEqual((await mobile.heldAudio(vault,id,0,false)).v2,false);
  await mobile.releaseHeldAudio(vault,id,proof);
  assert.equal((await mobile.heldAudio(vault,id,0)).v2,false);
  await assert.rejects(mobile.releaseHeldAudio(vault,id,proof));
  assert.equal(await mobile.hasHeldAudio(vault,id),true);
});

async function outboxRow(key, value) {
  const db=await new Promise((resolve,reject)=>{
    const open=indexedDB.open('lingji-mobile-audio');
    open.onsuccess=()=>resolve(open.result);
    open.onerror=()=>reject(open.error);
  });
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('live-outbox',value?'readwrite':'readonly');
      const store=tx.objectStore('live-outbox');
      const op=value?store.put(value,key):store.get(key);
      tx.oncomplete=()=>resolve(op.result);
      tx.onabort=()=>reject(tx.error);
    });
  } finally { db.close(); }
}

for(const legacy of [true,false]) {
  const lane=legacy?'phone':'phone-v2';
  test(lane+' direct-to-cloud preserves ciphertext, refuses a conflicting copy, and never resurrects a settled finish', async t=>{
    const {vault,root}=await mobile.createVault(),id=randomUUID(),frames=samples();
    const entry={id,title:'冲突检查',at:Date.now(),seconds:8,marks:[]};
    const write=mobile.phoneWriter(vault,legacy,true,false);
    const finish=()=>mobile.queueLiveAudio(vault,root,id,entry.title,{kind:'finish',sequence:8},legacy,true);
    await write(root,entry,0,0,frames);
    await Promise.all([finish(),finish()]);
    const original=await Promise.all(Array.from({length:9},async(_,i)=>(await mobile.heldAudio(vault,id,i)).operation));
    const key=[vault.id,lane,id,7];
    const release=()=>mobile.releaseHeldAudio(vault,id,{fallback:true,v2:!legacy,root});
    for(const conflicting of [{...original[7],id:randomUUID()},{...original[7],body:'changed'},{...original[7],nonce:'changed'}]){
      await outboxRow(key,conflicting);
      await assert.rejects(release());
      assert.deepEqual(await outboxRow(key),conflicting);
      assert.equal(await outboxRow([vault.id,lane,id,0]),undefined);
      assert.deepEqual((await mobile.heldAudio(vault,id,0)).operation,original[0]);
      assert.deepEqual((await mobile.heldAudio(vault,id,7)).operation,original[7]);
    }
    await outboxRow(key,original[7]);
    await Promise.all([release(),finish()]);
    assert.equal(await release(),false);
    assert.equal(await mobile.hasHeldAudio(vault,id),false);
    const sent=[];
    t.mock.method(globalThis,'fetch',async(_,options)=>{
      const {operations}=JSON.parse(options.body);
      return Response.json({acknowledgements:operations.map(op=>({id:op.id,seq:sent.push(op)}))});
    });
    for(let i=0;i<4&&sent.length<9;i++) await mobile.pushLiveAudio(vault,lane,new AbortController().signal);
    assert.deepEqual(sent,original);
    const replay=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#after-'+lane);
    await replay.phoneWriter(vault,legacy,true,false)(root,entry,0,0,frames);
    await replay.queueLiveAudio(vault,root,id,entry.title,{kind:'finish',sequence:8},legacy,true);
    await replay.queueLiveAudio(vault,root,id,entry.title,{kind:'finish',sequence:8},legacy,false);
    assert.equal(await replay.hasPendingPhoneAudio(vault,id),false);
    await assert.rejects(replay.queueLiveAudio(vault,root,id,entry.title,{kind:'finish',sequence:9},legacy,true));
    const wav=await replay.mobilePlayback(vault,root,id);
    assert.deepEqual(Buffer.from(await wav.arrayBuffer()).subarray(44),Buffer.concat(frames));
    const decoded=[];
    for(const op of sent.slice(0,-1)){
      const frame=await replay.openLiveAudio(vault,root,op,!legacy);
      decoded.push(await replay.unpackMobilePcm(frame.pcm));
    }
    assert.deepEqual(Buffer.concat(decoded),Buffer.concat(frames));
  });
}

test('direct replay after a lost release result does not requeue held audio or delete an unknown copy',async()=>{
  const {vault,root}=await mobile.createVault(),id=randomUUID(),other=randomUUID();
  const entry={id,title:'重复回执',at:Date.now(),seconds:1,marks:[]};
  const write=mobile.phoneWriter(vault,false,true,false);
  const pcm=[new Uint8Array(32000).fill(19)];
  await write(root,entry,0,0,pcm);
  const finish=()=>mobile.queueLiveAudio(vault,root,id,entry.title,{kind:'finish',sequence:1},false,true);
  await finish();
  const last=await mobile.heldAudio(vault,id,1);
  await mobile.releaseHeldAudio(vault,id,{fallback:false,v2:true,sequence:1,operationId:last.operation.id});
  await Promise.all([finish(),write(root,entry,0,0,pcm)]);
  assert.equal(await mobile.hasPendingPhoneAudio(vault,id),false);
  const otherVault=(await mobile.createVault()).vault;
  for (const route of ['phone','phone-v2','held-phone','held-phone-v2']){
    for(const seq of [0,1,3]) await outboxRow([vault.id,route,other,seq],last.operation);
    await outboxRow([otherVault.id,route,randomUUID(),0],last.operation);
  }
  assert.equal(await mobile.unmatchedPhoneAudio(vault,new Set()),1);
  assert.equal(await mobile.unmatchedPhoneAudio(vault,new Set([other])),0);
  assert.equal(await mobile.unmatchedPhoneAudio(otherVault,new Set()),4);
  assert.equal(await mobile.hasPendingPhoneAudio(vault,other),true);
  assert.deepEqual(await outboxRow([vault.id,'phone-v2',other,3]),last.operation);
});

test('authenticated fallback rejects a partial, foreign or cancelled handoff and closes older complete queues',async()=>{
  const {vault,root}=await mobile.createVault(),id=randomUUID(),other=randomUUID();
  const title='历史直传', frame={kind:'pcm',sequence:0,offset:0,pcm:{codec:'pcm',length:32000,bytes:new Uint8Array(32000)}};
  const fallback=signal=>mobile.releaseHeldAudio(vault,id,{fallback:true,v2:true,root,signal});
  await mobile.queueLiveAudio(vault,root,id,title,frame,false,true);
  await assert.rejects(fallback(),/完整/);
  await mobile.queueLiveAudio(vault,root,id,title,{kind:'finish',sequence:2},false,true);
  await assert.rejects(fallback()); // missing frame 1, transaction rolls back frame 0
  assert.ok(await mobile.heldAudio(vault,id,0));
  assert.equal(await outboxRow([vault.id,'phone-v2',id,0]),undefined);
  await mobile.queueLiveAudio(vault,root,id,title,{...frame,sequence:1,offset:16000},false,true);
  assert.ok(await mobile.heldAudio(vault,id,1));
  await assert.rejects(fallback(AbortSignal.abort()),{name:'AbortError'});
  await mobile.queueLiveAudio(vault,root,other,title,{kind:'finish',sequence:2},false,true);
  const key=[vault.id,'held-phone-v2',id,2],own=(await mobile.heldAudio(vault,id,2)).operation;
  await outboxRow(key,(await mobile.heldAudio(vault,other,2)).operation);
  await assert.rejects(fallback(),/完整/);
  await outboxRow(key,own);
  // Simulate pre-marker IndexedDB data using only encrypted outbox rows.
  const db=await new Promise((resolve,reject)=>{
    const open=indexedDB.open('lingji-mobile-audio');
    open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);
  });
  try{
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('live-cursor','readwrite');
      tx.objectStore('live-cursor').delete([vault.id,'phone-finish','phone-v2',id]);
      tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    });
  }finally{db.close();}
  assert.equal(await fallback(),true);
  await mobile.queueLiveAudio(vault,root,id,title,{kind:'finish',sequence:2},false,true);
  assert.equal(await mobile.hasHeldAudio(vault,id),false);
  assert.deepEqual(await outboxRow([vault.id,'phone-v2',id,2]),own);
});
