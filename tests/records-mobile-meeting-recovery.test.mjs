import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

test('meeting recovery accepts complete packets and a short tail only at their original sequence', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../apps/web/src/sync/native-recording-checkpoint.ts', import.meta.url))],
    write: false, bundle: true, format: 'iife', globalName: 'checkpoint',
  });
  const values = new Map();
  const { readNativeCheckpoint, meetingRecoveryIssue, recoveryStoppedEarly } = runInNewContext(outputFiles[0].text + '\ncheckpoint', {
    localStorage: { getItem: key => values.get(key) },
  });
  const key = 'lingji:native-recording:test';
  const base = { id: 'bdfe5afd-0045-46ac-a124-df594b80493d', at: 1, marks: [], meeting: true };
  function read(offset, sequence, meeting = true) {
    values.set(key, JSON.stringify({ ...base, offset, sequence, meeting }));
    return readNativeCheckpoint(key);
  }
  assert.equal(read(0, 0).id, base.id);
  assert.equal(read(16000, 1).offset, 16000);
  const tail = read(124000, 8);
  assert.equal(tail.sequence, 8);
  assert.equal(meetingRecoveryIssue(tail, 248000), '');
  assert.equal(meetingRecoveryIssue(tail, 248001), ''); // Torn last sample.
  assert.equal(meetingRecoveryIssue(read(16000, 1), 248000), '');
  assert.match(meetingRecoveryIssue(tail, 248002), /进度不符/);
  assert.match(meetingRecoveryIssue(tail, 247998), /进度不符/);
  assert.match(meetingRecoveryIssue(tail, Number.NaN), /无法确认/);
  assert.match(meetingRecoveryIssue(tail, 2 ** 32), /无法确认/);
  for (const event of ['permission','interrupted','end']) {
    assert.equal(recoveryStoppedEarly(event,true,32000,0),true);
    assert.equal(recoveryStoppedEarly(event,false,32000,96000),true);
  }
  assert.equal(recoveryStoppedEarly('missing',true,32000,0),false);
  assert.equal(recoveryStoppedEarly('missing',false,32000,96000),true);
  assert.equal(recoveryStoppedEarly('end',false,96000,96000),false);
  // Native signals a failed capture at the *end* of the readable spool.
  assert.equal(recoveryStoppedEarly('interrupted',false,96000,96000,true),false);
  assert.equal(recoveryStoppedEarly('interrupted',false,96000,96000),true);
  assert.equal(recoveryStoppedEarly('interrupted',false,32000,96000,true),true);
  assert.equal(recoveryStoppedEarly('interrupted',false,0,0,true),true);
  assert.equal(recoveryStoppedEarly('interrupted',true,96000,96000,true),true);
  assert.equal(recoveryStoppedEarly('permission',false,96000,96000,true),true);
  assert.equal(recoveryStoppedEarly('status:96000:0',true,32000,0),false);
  assert.equal(readNativeCheckpoint('lingji:native-recording:other'), null);
  assert.equal(read(124000, 7), null);
  assert.equal(read(124000, 9), null);
  assert.equal(read(124000, 8, 'true'), null);
  assert.equal(read(0x80000000, 134218), null);
  // Existing manual checkpoints need not use the new framing constraint.
  values.set(key, JSON.stringify({ ...base, meeting: undefined, offset: 1000, sequence: 2 }));
  assert.equal(readNativeCheckpoint(key).sequence, 2);
});

test('offline starts respect a confirmed local-only vault without dropping unknown-server or direct delivery', async () => {
  const {outputFiles}=await build({
    entryPoints:[fileURLToPath(new URL('../apps/web/src/sync/native-recording-checkpoint.ts',import.meta.url))],
    write:false,bundle:true,format:'iife',globalName:'checkpoint',
  });
  const {phoneDelivery}=runInNewContext(outputFiles[0].text+'\ncheckpoint');
  assert.equal(phoneDelivery(false,false,false,false,true,true),'local');
  assert.equal(phoneDelivery(false,false,false,false,true,false),'live');
  assert.equal(phoneDelivery(false,false,false,true,true,false),'local');
  assert.equal(phoneDelivery(false,false,true,true,true,false),'live');
  assert.equal(phoneDelivery(false,true,true,false,true,false),'legacy');
  assert.equal(phoneDelivery(true,false,false,false,true,true),'held');
  assert.equal(phoneDelivery(true,true,true,true,true,false),'held-legacy');
});

test('a recovery checkpoint preserves its delivery mode across offline and direct reconnects', async () => {
  const {outputFiles}=await build({
    entryPoints:[fileURLToPath(new URL('../apps/web/src/sync/native-recording-checkpoint.ts',import.meta.url))],
    write:false,bundle:true,format:'iife',globalName:'checkpoint',
  });
  const base={id:'bdfe5afd-0045-46ac-a124-df594b80493d',at:1,offset:16000,sequence:1,marks:[],meeting:true};
  let delivery;
  const {readNativeCheckpoint}=runInNewContext(outputFiles[0].text+'\ncheckpoint',{
    localStorage:{getItem:()=>JSON.stringify({...base,delivery})},
  });
  for(delivery of ['held','held-legacy','live','legacy','local'])assert.equal(readNativeCheckpoint('key').delivery,delivery);
  delivery='unknown';
  assert.equal(readNativeCheckpoint('key'),null);
});

test('deferring a damaged meeting preserves the verified saved prefix and does not replace a newer recording', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../apps/web/src/sync/native-recording-checkpoint.ts', import.meta.url))],
    write: false, bundle: true, format: 'iife', globalName: 'checkpoint',
  });
  const key = 'lingji:native-recording:test';
  const saved = { id: 'bdfe5afd-0045-46ac-a124-df594b80493d', at: 1, sequence: 9, offset: 143500, marks: [3], meeting: true, delivery: 'held-legacy' };
  const items = new Map([[key, JSON.stringify(saved)]]);
  let full = true;
  const localStorage = {
    getItem: name => items.get(name),
    setItem: (name, value) => { if (full) throw Error('storage full'); items.set(name, value); },
    removeItem: name => items.delete(name),
  };
  const { deferNativeMeeting, deferredCheckpointKey, readNativeCheckpoint } = runInNewContext(outputFiles[0].text + '\ncheckpoint', { localStorage });
  assert.equal(deferNativeMeeting(key, 'other'), false);
  assert.throws(() => deferNativeMeeting(key, saved.id), /storage full/);
  assert.equal(readNativeCheckpoint(key)?.sequence, 9);
  full = false;
  assert.equal(deferNativeMeeting(key, saved.id), true);
  assert.equal(items.has(key), false);
  assert.equal(items.get(deferredCheckpointKey(key, saved.id)), JSON.stringify(saved));
  assert.equal(readNativeCheckpoint(deferredCheckpointKey(key + '-other', saved.id)), null);
  items.set(key, JSON.stringify({ ...saved, meeting: undefined }));
  assert.equal(deferNativeMeeting(key, saved.id), false);
  assert.ok(items.has(key));
});
