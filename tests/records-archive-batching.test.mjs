import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {digest} from '../packages/records/src/record.mjs';
import {createAudioArchive} from '../services/records/src/audio-archive.mjs';
import {encodeStorage} from '../services/records/src/storage-codec.mjs';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'lingji-archive-batch-'));
  const record={id:randomUUID(),generation:1,capture:'completed',retainAudio:true,chunks:[]};
  await mkdir(join(root,'audio',record.id),{recursive:true});
  t.after(async()=>{await rm(root,{recursive:true,force:true});});
  return {root,record};
}

test('SQLite offsets invalidate on external deletion and reject another meeting even with identical audio',async t=>{
  const {root,record}=await fixture(t);
  const db=new DatabaseSync(join(root,'index.sqlite')),external=new DatabaseSync(join(root,'index.sqlite'));
  const archive=await createAudioArchive({root,db});
  const pcm=Buffer.alloc(32000,11),object=record.id+'/'+digest(pcm);
  const path=record.id+'/archive-'+randomUUID()+'.pcm.pack';
  await writeFile(join(root,'audio',path),pcm);
  try {
    external.prepare('INSERT INTO record_audio_archive_offsets VALUES(?,?,?,?,?,?,?,?)').run(object,record.id,'mic','one',0,path,0,pcm.length);
    assert.deepEqual(await archive.read(object),pcm);
    assert.deepEqual(await archive.read(object),pcm);
    external.prepare('UPDATE record_audio_archive_offsets SET archive=?').run(randomUUID()+path.slice(36));
    await assert.rejects(archive.read(object),{code:'audio_object_corrupt'});
    external.exec('DELETE FROM record_audio_archive_offsets');
    assert.equal(await archive.read(object),null);
  } finally {await archive.close();db.close();external.close();}
});

test('Postgres batches 600 archive offsets and same-turn reads without stale hits after deletion', {skip:!process.env.RECORD_TEST_DATABASE_URL}, async t=>{
  const databaseUrl=process.env.RECORD_TEST_DATABASE_URL;
  assert.match(new URL(databaseUrl).pathname,/test/i);
  const {Client}=await import('pg');
  const client=new Client({connectionString:databaseUrl});
  await client.connect();
  t.after(async()=>{await client.end();});
  await client.query('SET search_path=pg_temp');
  await client.query('CREATE TEMP TABLE record_aggregates (id TEXT PRIMARY KEY,data JSONB NOT NULL)');
  const {root,record}=await fixture(t);
  await client.query('INSERT INTO record_aggregates VALUES ($1,$2)',[record.id,record]);
  let inserts=0,reads=0;
  const query=(sql,params)=>{
    if(sql.startsWith('INSERT INTO record_audio_archive_offsets'))inserts++;
    if(sql.includes('FROM record_audio_archive_offsets WHERE object='))reads++;
    return client.query(sql,params);
  };
  const archive=await createAudioArchive({root,pool:{query,connect:async()=>({query,release(){}})}});
  const pcm=i=>{const data=Buffer.alloc(32000,i%197);data.writeUInt32LE(i);return data;};
  try {
    for(let i=0;i<600;i++){
      const bytes=pcm(i),object=record.id+'/'+digest(bytes);
      await writeFile(join(root,'audio',object),i%2?bytes:encodeStorage(bytes).bytes);
      record.chunks.push({object,sequence:i,sourceId:'mic',epoch:'one',sampleOffset:i*16000,sampleCount:16000,state:'done'});
    }
    assert.equal(await archive.compact(record),true);
    const rows=(await client.query('SELECT * FROM record_audio_archive_offsets ORDER BY sequence')).rows;
    assert.equal(rows.length,600);
    let offset=0;
    for(const [i,row] of rows.entries()){
      assert.equal(row.object,record.chunks[i].object);
      assert.equal(Number(row.byte_offset),offset);
      offset+=row.byte_length;
    }
    const batch=[0,1,255,256,511,512,599,0];
    const values=await Promise.all(batch.map(i=>archive.read(record.chunks[i].object)));
    for(const [index,value] of values.entries())assert.deepEqual(value,pcm(batch[index]));
    t.diagnostic(JSON.stringify({frames:rows.length,inserts,reads,packBytes:offset}));
    assert.equal(inserts,3);
    assert.equal(reads,1);
    await client.query('DELETE FROM record_audio_archive_offsets WHERE object=$1',[record.chunks[0].object]);
    assert.equal(await archive.read(record.chunks[0].object),null);
    assert.deepEqual(await archive.read(record.chunks[1].object),pcm(1));
    const files=await archive.liveFiles(record.id,new Set());
    await files.remove(rows[0].archive);
    assert.equal(await archive.read(record.chunks[1].object),null);
  } finally {await archive.close();}
});

test('a missing archive read retains ENOENT during eviction and does not block row removal', async t => {
  const {root,record}=await fixture(t);
  const db=new DatabaseSync(':memory:');
  const archive=await createAudioArchive({root,db});
  const object=record.id+'/'+digest(Buffer.alloc(8)),path=record.id+'/archive-'+randomUUID()+'.pcm.pack';
  try {
    db.prepare('INSERT INTO record_audio_archive_offsets VALUES(?,?,?,?,?,?,?,?)').run(object,record.id,'mic','one',0,path,0,8);
    const files=await archive.liveFiles(record.id,new Set());
    const read=assert.rejects(archive.read(object),{code:'ENOENT'});
    await Promise.resolve();
    await Promise.resolve();
    await files.remove(path);
    await read;
    assert.equal(await archive.read(object),null);
  } finally {await archive.close();db.close();}
});
