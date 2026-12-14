import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { encodeStorage, decodeStorage, encodeAudioStorage, decodeAudioStorage } from '../services/records/src/storage-codec.mjs';
import { createS3Objects } from '../services/records/src/s3.mjs';
import { decodeAsrFrame } from '../services/records/src/doubao.mjs';
import { processDoubaoModelAudio } from '../services/records/src/doubao-model-transcription.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('16-bit speech prediction is lossless across wraparound, old frames and the synchronous decoder', async () => {
  const pcm=Buffer.alloc(32000);
  for(let i=0;i<16000;i++)pcm.writeInt16LE(Math.round(27000*Math.sin(i/51)+700*Math.cos(i/12)),i*2);
  pcm.writeInt16LE(-32768,112);pcm.writeInt16LE(32767,114);
  const before=Buffer.from(pcm), expected=digest(pcm);
  const encoded=await encodeAudioStorage(pcm);
  assert.equal(encoded.bytes[4],2);
  assert.ok(encoded.bytes.length < encodeStorage(pcm).bytes.length * .85);
  assert.deepEqual(pcm,before);
  assert.deepEqual(await decodeAudioStorage(encoded.bytes,expected),before);
  assert.deepEqual(decodeStorage(encoded.bytes,expected),before);
  const damaged=Buffer.from(encoded.bytes);damaged[damaged.length>>1]^=0x80;
  await assert.rejects(decodeAudioStorage(damaged,expected),{code:'storage_corrupt'});
  const raw=Buffer.from(pcm);raw.write('LJZ1');raw[4]=2;raw.writeUInt32BE(pcm.length,5);
  assert.deepEqual(await decodeAudioStorage(raw,digest(raw)),raw);
  const odd=pcm.subarray(0,31999),stored=await encodeAudioStorage(odd);
  assert.deepEqual(await decodeAudioStorage(stored.bytes,digest(odd)),odd);
});

test('async audio compression reads legacy LJZ1, handles PCM magic collisions and verifies every hash', async () => {
  for (const pcm of [Buffer.alloc(480000, 7), randomBytes(32000), Buffer.alloc(512)]) {
    const expected = digest(pcm), stored = await encodeAudioStorage(pcm);
    const legacy = encodeStorage(pcm);
    assert.deepEqual(await decodeAudioStorage(legacy.bytes,expected), pcm);
    assert.deepEqual(decodeStorage(stored.bytes,expected), pcm);
    await assert.rejects(decodeAudioStorage(stored.bytes,'0'.repeat(64)), {code:'storage_corrupt'});
  }
  const raw=Buffer.alloc(32000);
  raw.write('LJZ1');raw[4]=1;raw.writeUInt32BE(0x3000000,5);
  assert.deepEqual(await decodeAudioStorage(raw,digest(raw)),raw);
});

test('an S3 conflict requires an identical object and oversized bodies are closed',async()=>{
  const bytes=Buffer.alloc(32000,3), id=randomUUID(), object=id+'/'+digest(bytes);
  let response={Body:Readable.from([bytes])}, removed;
  const client={send:async command=>{
    switch(command.constructor.name){
      case 'GetBucketVersioningCommand': return {};
      case 'PutObjectCommand':
        assert.equal(command.input.ChecksumSHA256,Buffer.from(digest(bytes),'hex').toString('base64'));
        assert.equal(command.input.Key,'meeting-audio/'+object);
        assert.equal(command.input.IfNoneMatch,'*');
        throw Object.assign(new Error('collision'),{$metadata:{httpStatusCode:409}});
      case 'GetObjectCommand': return response;
      case 'ListObjectsV2Command': return {Contents:[{Key:'meeting-audio/'+object},{Key:'meeting-audio/foreign/object'}]};
      case 'DeleteObjectsCommand': removed=command.input.Delete.Objects; return {};
      default:assert.fail(command.constructor.name);
    }
  }};
  const store=await createS3Objects({bucket:'fixture',client});
  assert.equal((await store.put(id,bytes)).object,object);
  response={Body:Readable.from([Buffer.from('damaged')])};
  await assert.rejects(store.put(id,bytes),{code:'audio_object_corrupt'});
  for(const body of [{ContentLength:1048577,Body:Readable.from([bytes])},{Body:Readable.from([Buffer.alloc(1048576),Buffer.alloc(1)])}]){
    response=body;
    await assert.rejects(store.read(object),{code:'audio_object_too_large'});
    assert.equal(body.Body.destroyed,true);
  }
  await store.clean(id,new Set(),Date.now());
  assert.equal(removed,undefined);
  await store.clean(id);
  assert.deepEqual(removed,[{Key:'meeting-audio/'+object}]);
});

test('doubao rejects truncated sequence, metadata and error headers as protocol errors',()=>{
  for(const frame of [[0x1f,0x91],[0x11,0x91],[0x1f,0xf0],[0x10,0x90]]){
    assert.throws(()=>decodeAsrFrame(Buffer.from([...frame,0,0,0,0,0,0])),{code:'doubao_invalid_frame'});
  }
});

test('audio only skips write transactions while waiting for a live batch',async()=>{
  const candidate={id:randomUUID(),realtimeAudioConsent:true,sources:[{id:'input',epoch:'1',watermark:0}],
    chunks:[{sourceId:'input',epoch:'1',sequence:0,sampleCount:16000,sampleOffset:0,state:'pending',attempts:0}]};
  await processDoubaoModelAudio({change:async()=>assert.fail('unnecessary write transaction')},candidate,{});
});

test('malformed ASR payloads consistently report a protocol error without leaking decoder exceptions',()=>{
  for(const [flags,format,payload] of [[0,0x11,'bad gzip'],[0,0x10,'['],[0,0x10,'null'],[0,0x10,'[]'],[4,0x10,'{}'],[0,0x12,'{}']]){
    const frame=Buffer.concat([Buffer.from([0x11,0x90|flags,format,0,0,0,0,payload.length]),Buffer.from(payload)]);
    assert.throws(()=>decodeAsrFrame(frame),{code:'doubao_invalid_frame'});
  }
  const valid=Buffer.from([0x11,0x92,0x10,0,0,0,0,2,123,125]);
  assert.deepEqual(decodeAsrFrame(valid),{final:true,result:{}});
});

test('Doubao provider error codes survive well-formed frames but truncated error bodies fail closed',()=>{
  const frame=Buffer.from([0x11,0xf0,0x10,0,0,0,0,42,0,0,0,2,123,125]);
  assert.throws(()=>decodeAsrFrame(frame),{code:'doubao_asr_42'});
  for(const end of [8,11,13])assert.throws(()=>decodeAsrFrame(frame.subarray(0,end)),{code:'doubao_invalid_frame'});
});

test('audio storage round-trips over 1 MiB while rejecting oversized headers and corrupt streams', async () => {
  for (const length of [1_048_578, 32 * 1024 * 1024, 64 * 1024 * 1024]) {
    const pcm = Buffer.alloc(length, 0x32), expected = digest(pcm);
    const stored = await encodeAudioStorage(pcm);
    assert.equal(stored.compressed, true);
    assert.deepEqual(await decodeAudioStorage(stored.bytes, expected), pcm);
    const oversized = Buffer.from(stored.bytes);
    oversized.writeUInt32BE(64 * 1024 * 1024 + 1, 5);
    await assert.rejects(decodeAudioStorage(oversized, expected), {code: 'storage_corrupt'});
    await assert.rejects(decodeAudioStorage(stored.bytes.subarray(0, 90), expected), {code: 'storage_corrupt'});
  }
});
