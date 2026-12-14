import {randomUUID} from 'node:crypto';
import {open,link,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {flushAudioObject} from './audio-storage-sync.mjs';
import {decodeAudioStorage} from './storage-codec.mjs';
import {DomainError,requireThat} from '../../../packages/records/src/record.mjs';

export async function createAudioArchive({root,db,pool,header}) {
  const schema='CREATE TABLE IF NOT EXISTS record_audio_archive_offsets(object TEXT PRIMARY KEY,record_id TEXT NOT NULL,source_id TEXT NOT NULL,epoch TEXT NOT NULL,sequence INTEGER NOT NULL,archive TEXT NOT NULL,byte_offset BIGINT NOT NULL,byte_length INTEGER NOT NULL)';
  if(pool){const client=await pool.connect();try{await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('lingji-audio-archive-v1'))");await client.query(schema);await client.query('CREATE INDEX IF NOT EXISTS audio_archive_record ON record_audio_archive_offsets(record_id)');await client.query('COMMIT');}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}
  else db.exec(schema+'; CREATE INDEX IF NOT EXISTS audio_archive_record ON record_audio_archive_offsets(record_id)');
  async function rows(sql,params){
    if(pool)return (await pool.query(sql,params)).rows;
    const bound=[];sql=sql.replace(/\$(\d+)/g,(_,i)=>{bound.push(params[Number(i)-1]);return '?';});
    return db.prepare(sql).all(...bound);
  }
  const handles=new Map();
  const offsets=new Map();
  const versionQuery=db?.prepare('PRAGMA data_version');
  let version, pending;
  function lookupPostgres(object) {
    // Playback prefetches four objects and waveform reads up to eight. Share one
    // indexed query per event-loop turn without caching rows past a later purge.
    if (!pending) {
      const keys = new Set();
      const result = new Promise(resolve => setImmediate(resolve)).then(async () => {
        if (pending?.keys === keys) pending = undefined;
        const batch = await rows('SELECT object,archive,byte_offset,byte_length FROM record_audio_archive_offsets WHERE object=ANY($1::text[])', [[...keys]]);
        return new Map(batch.map(row => [row.object, row]));
      });
      pending = {keys, result};
    }
    const {keys, result} = pending;
    keys.add(object);
    if (keys.size >= 128) pending = undefined;
    return result.then(batch => batch.get(object));
  }
  async function lookup(object){
    if (pool) return lookupPostgres(object);
    if(versionQuery){
      const current=versionQuery.get().data_version;
      if(current!==version){offsets.clear();version=current;}
      const hit=offsets.get(object);
      if(hit)return hit;
    }
    const row=(await rows('SELECT archive,byte_offset,byte_length FROM record_audio_archive_offsets WHERE object=$1',[object]))[0];
    if(row&&versionQuery){
      if(offsets.size>=2048)offsets.delete(offsets.keys().next().value);
      offsets.set(object,row);
    }
    return row;
  }
  async function releaseHandle(entry) {
    // The reader owns the original open error. A rejected open allocated
    // no descriptor and must not interrupt deletion of the offset rows.
    const file = await entry.file.catch(() => null);
    if (file) await file.close();
  }
  async function closeFile(path) {
    const entry = handles.get(path);
    handles.delete(path);
    if (entry) {
      entry.retired = true;
      if (!entry.readers) await releaseHandle(entry);
    }
  }
  async function prune(){for(const [path,entry] of handles){if(handles.size<=4)break;if(!entry.readers)await closeFile(path);}}
  return {
    async read(object) {
      const row=await lookup(object);
      if(!row)return null;
      requireThat(/^[a-f0-9-]{36}\/archive-[a-f0-9-]{36}\.pcm(?:\.pack)?$/.test(row.archive) &&
        row.archive.startsWith(object.split('/')[0] + '/'), 'audio_object_corrupt', 500);
      requireThat(Number.isSafeInteger(Number(row.byte_offset))&&Number(row.byte_offset)>=0&&Number.isSafeInteger(Number(row.byte_length))&&Number(row.byte_length)>0&&Number(row.byte_length)<=32*1024*1024,'audio_object_corrupt',500);
      let entry=handles.get(row.archive);
      if(!entry){entry={file:open(join(root,'audio',row.archive),'r'),readers:0,retired:false};
        handles.set(row.archive,entry);
        const opened=entry;
        opened.file.catch(()=>{if(handles.get(row.archive)===opened)handles.delete(row.archive);});}
      entry.readers++;
      try {
        const file=await entry.file,bytes=Buffer.alloc(Number(row.byte_length));let offset=0;
        while(offset<bytes.length){const read=await file.read(bytes,offset,bytes.length-offset,Number(row.byte_offset)+offset);requireThat(read.bytesRead>0,'audio_object_corrupt',500);offset+=read.bytesRead;}
    try{return await decodeAudioStorage(bytes,object.split('/')[1]);}catch{throw new DomainError('audio_object_corrupt',500);}
      } finally {entry.readers--;if(entry.retired&&!entry.readers)await releaseHandle(entry);await prune();}
    },
    async compact(record) {
      if(record.deleted || record.capture!=='completed' || !record.retainAudio || record.audioPurged || record.chunks.some(chunk=>chunk.state!=='done'))return false;
      const archived=new Set((await rows('SELECT object FROM record_audio_archive_offsets WHERE record_id=$1',[record.id])).map(row=>row.object));
      for(const object of archived){
        requireThat(/^[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(object)&&object.startsWith(record.id+'/'),'invalid_object',400);
        await rm(join(root,'audio',object),{force:true});
      }
   const occurrences=new Map();for(const chunk of record.chunks)if(!chunk.expired)occurrences.set(chunk.object,(occurrences.get(chunk.object)||0)+1);
   // Repeated PCM already shares one stored object; expanding it would undo deduplication.
   const chunks=record.chunks.filter(chunk=>!chunk.expired&&!archived.has(chunk.object)&&occurrences.get(chunk.object)===1).sort((a,b)=>a.sourceId.localeCompare(b.sourceId)||a.epoch.localeCompare(b.epoch)||a.sequence-b.sequence);
      const groups=[];let group=[];
      for(const chunk of chunks){const last=group.at(-1);if(last&&(last.sourceId!==chunk.sourceId||last.epoch!==chunk.epoch||last.sequence+1!==chunk.sequence||last.sampleOffset+last.sampleCount!==chunk.sampleOffset||chunk.sampleOffset+chunk.sampleCount-group[0].sampleOffset>16000*600)){groups.push(group);group=[];}group.push(chunk);}
      if(group.length)groups.push(group);
      let changed=false;
      for(const batch of groups.filter(items=>items.length>1)){
    const name=`archive-${randomUUID()}.pcm.pack`,archive=`${record.id}/${name}`,directory=join(root,'audio',record.id),temporary=join(directory,`.tmp-${name}`),destination=join(directory,name);
        let installed=false;
        try{
          const file=await open(temporary,'wx',0o600),offsets=[];let offset=0;
          try {
            // Preserve the independent frame index for random reads. Batch
            // small writes without dropping verification before source purge.
            let pending = [], buffered = 0;
            async function flush() {
              if (buffered) await file.writeFile(pending.length === 1 ? pending[0] : Buffer.concat(pending, buffered));
              pending = [];
              buffered = 0;
            }
            for (const chunk of batch) {
              requireThat(/^[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(chunk.object) && chunk.object.startsWith(record.id+'/'),'invalid_object',400);
              const bytes = await readFile(join(root, 'audio', chunk.object));
              requireThat((await decodeAudioStorage(bytes,chunk.object.split('/')[1])).length===chunk.sampleCount*2,'audio_object_corrupt',500);
              if (buffered + bytes.length > 256 * 1024) await flush();
              pending.push(bytes);
              buffered += bytes.length;
              offsets.push({...chunk,byteOffset:offset,byteLength:bytes.length});
              offset += bytes.length;
              if (pending.length >= 64) await flush();
            }
            await flush();
            await file.sync();
          } finally { await file.close(); }
          await link(temporary,destination);await flushAudioObject(destination,directory);
          const client=pool?await pool.connect():null;
          try{
            if(client)await client.query('BEGIN');else db.exec('BEGIN IMMEDIATE');
            const raw=client?(await client.query('SELECT data FROM record_aggregates WHERE id=$1 FOR UPDATE',[record.id])).rows[0]?.data:header(JSON.parse(db.prepare('SELECT data FROM aggregates WHERE id=?').get(record.id)?.data||'null'));
            requireThat(raw&&!raw.deleted&&raw.retainAudio&&raw.capture==='completed'&&raw.generation===record.generation,'audio_archive_stale',409);
            if (client) {
              // Each packed file belongs to one source and epoch. Keep the
              // existing transaction and conflict handling, with bounded binds.
              for (let i = 0; i < offsets.length; i += 256) {
                const page = offsets.slice(i, i + 256);
                await client.query(`INSERT INTO record_audio_archive_offsets
                  (object,record_id,source_id,epoch,sequence,archive,byte_offset,byte_length)
                  SELECT object,$1,$2,$3,sequence,$4,byte_offset,byte_length
                  FROM unnest($5::text[],$6::integer[],$7::bigint[],$8::integer[])
                  AS items(object,sequence,byte_offset,byte_length)
                  ON CONFLICT(object) DO NOTHING`, [
                  record.id, page[0].sourceId, page[0].epoch, archive,
                  page.map(c => c.object), page.map(c => c.sequence), page.map(c => c.byteOffset), page.map(c => c.byteLength),
                ]);
              }
            } else {
              const insert = db.prepare('INSERT OR IGNORE INTO record_audio_archive_offsets VALUES(?,?,?,?,?,?,?,?)');
              for (const chunk of offsets) insert.run(chunk.object, record.id, chunk.sourceId, chunk.epoch,
                chunk.sequence, archive, chunk.byteOffset, chunk.byteLength);
            }
            if(client)await client.query('COMMIT');else db.exec('COMMIT');installed=true;
          }catch(error){try{if(client)await client.query('ROLLBACK');else db.exec('ROLLBACK');}catch{/* Commit may have reached the database before the connection failed. */}throw error;}finally{client?.release();}
          // Old hash references remain valid through the committed offset table.
          for(const object of new Set(batch.map(chunk=>chunk.object)))await rm(join(root,'audio',object),{force:true});
          changed=true;
        }finally{await rm(temporary,{force:true});if(!installed){const references=await rows('SELECT object FROM record_audio_archive_offsets WHERE archive=$1 LIMIT 1',[archive]).catch(()=>null);if(references&&!references.length)await rm(destination,{force:true});}}
      }
      return changed;
    },
    async liveFiles(recordId,liveObjects){
      const entries=await rows('SELECT object,archive FROM record_audio_archive_offsets WHERE record_id=$1',[recordId]);
      const keep=new Set(entries.filter(row=>liveObjects.has(row.object)).map(row=>row.archive));
      return {keep,async remove(archive){offsets.clear();await closeFile(archive);if(pool)await pool.query('DELETE FROM record_audio_archive_offsets WHERE record_id=$1 AND archive=$2',[recordId,archive]);else db.prepare('DELETE FROM record_audio_archive_offsets WHERE record_id=? AND archive=?').run(recordId,archive);}};
    },
    async close(){offsets.clear();await Promise.all([...handles.keys()].map(closeFile));},
  };
}
