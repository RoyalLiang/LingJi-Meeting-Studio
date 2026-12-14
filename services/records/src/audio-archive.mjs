import {randomUUID} from 'node:crypto';
import {open,link,rm,readFile,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {flushAudioObject} from './audio-storage-sync.mjs';
import {decodeAudioStorage,encodeAudioStorage} from './storage-codec.mjs';
import {digest,DomainError,requireThat} from '../../../packages/records/src/record.mjs';

// Independently seekable groups cap decompression at eight seconds. Each
// object retains its original key and is verified after slicing the group.
const groupMagic = Buffer.from('LJG1');
const maxFrameBytes = 32000;
const maxFrames = 8;
async function packGroup(frames) {
  // Tiny tails are cheaper to seek independently than to re-encode.
  if (frames.length < 4) return null;
  const original = frames.reduce((sum, frame) => sum + frame.bytes.length, 0);
  const header = Buffer.alloc(9 + 2 * frames.length);
  groupMagic.copy(header);
  header.writeUInt32BE(frames[0].chunk.sequence, 4);
  header[8] = frames.length;
  frames.forEach(({pcm}, i) => header.writeUInt16BE(pcm.length, 9 + 2 * i));
  const packed = await encodeAudioStorage(Buffer.concat(frames.map(frame => frame.pcm)));
  if (!packed.compressed || packed.bytes.length + header.length >= original) return null;
  const bytes = Buffer.concat([header,packed.bytes]);
  // Do not delete any source unless the new representation has round-tripped.
  const decoded = await unpackGroup(bytes);
  for (const {chunk,pcm} of frames) {
    requireThat(decoded.get(chunk.sequence)?.equals(pcm), 'audio_object_corrupt', 500);
  }
  return bytes;
}
async function unpackGroup(bytes) {
  const count=bytes[8], start=9 + count * 2;
  requireThat(count>=2 && count<=maxFrames && bytes.length>=start+41,'audio_object_corrupt',500);
  const frames=new Map(), first=bytes.readUInt32BE(4);
  const expected=bytes.readUInt32BE(start+5);
  requireThat(expected>0 && expected<=count*maxFrameBytes,'audio_object_corrupt',500);
  const raw=await decodeAudioStorage(bytes.subarray(start));
  let offset=0;
  for(let i=0;i<count;i++){
    const length=bytes.readUInt16BE(9+i*2);
    requireThat(length>0 && length<=maxFrameBytes && length%2===0,'audio_object_corrupt',500);
    frames.set(first+i,raw.subarray(offset,offset+length));
    offset+=length;
  }
  requireThat(offset===raw.length,'audio_object_corrupt',500);
  return frames;
}
async function readBlock(file, row) {
  const bytes=Buffer.alloc(Number(row.byte_length));
  let offset=0;
  while(offset<bytes.length){
    const read=await file.read(bytes,offset,bytes.length-offset,Number(row.byte_offset)+offset);
    requireThat(read.bytesRead>0,'audio_object_corrupt',500);
    offset+=read.bytesRead;
  }
  if (!bytes.subarray(0,4).equals(groupMagic)) return {bytes};
  // A legacy uncompressed PCM frame may start with the same four bytes.
  const group=await unpackGroup(bytes).catch(()=>null);
  return {bytes,group};
}

export async function createAudioArchive({root,db,pool,header,compressAudio=false}) {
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
        const batch = await rows('SELECT object,archive,sequence,byte_offset,byte_length FROM record_audio_archive_offsets WHERE object=ANY($1::text[])', [[...keys]]);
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
    const row=(await rows('SELECT archive,sequence,byte_offset,byte_length FROM record_audio_archive_offsets WHERE object=$1',[object]))[0];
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
  const archiveStore = {
    async read(object, { fresh = false } = {}) {
      if (fresh) offsets.delete(object);
      const row=await lookup(object);
      if(!row)return null;
      requireThat(/^[a-f0-9-]{36}\/archive-[a-f0-9-]{36}\.pcm(?:\.pack)?$/.test(row.archive) &&
        row.archive.startsWith(object.split('/')[0] + '/'), 'audio_object_corrupt', 500);
      requireThat(Number.isSafeInteger(Number(row.byte_offset))&&Number(row.byte_offset)>=0&&Number.isSafeInteger(Number(row.byte_length))&&Number(row.byte_length)>0&&Number(row.byte_length)<=32*1024*1024,'audio_object_corrupt',500);
      // Retry cleanup must verify the installed path, even if an older
      // descriptor still points at a readable, unlinked inode.
      if (fresh) await closeFile(row.archive);
      let entry=handles.get(row.archive);
      if(!entry){entry={file:open(join(root,'audio',row.archive),'r'),readers:0,retired:false};
        handles.set(row.archive,entry);
        const opened=entry;
        opened.file.catch(()=>{if(handles.get(row.archive)===opened)handles.delete(row.archive);});}
      entry.readers++;
      try {
        const file=await entry.file, key=row.byte_offset+':'+row.byte_length;
        // Coalesce adjacent parallel reads. Keep at most one decoded group
        // per open archive and invalidate it when the file changes.
        let block;
        if (entry.last?.key===key) {
          const info=await file.stat({bigint:true});
          if(entry.last?.key===key && entry.last.stamp===info.ctimeNs)block=entry.last.block;
        }
        if(!block){
          if(entry.loading?.key!==key)entry.loading={key,promise:readBlock(file,row)};
          const current=entry.loading;
          try {
            block=await current.promise;
            if(block.group && entry.loading===current){
              const info=await file.stat({bigint:true});
              entry.last={key,stamp:info.ctimeNs,block};
            }
          } finally { if(entry.loading===current)entry.loading=null; }
        }
        const hash=object.split('/')[1], frame=block.group?.get(Number(row.sequence));
        if (frame && digest(frame)===hash) return Buffer.from(frame);
        try{return await decodeAudioStorage(block.bytes,hash);}catch{throw new DomainError('audio_object_corrupt',500);}
      } finally {entry.readers--;if(entry.retired&&!entry.readers)await releaseHandle(entry);await prune();}
    },
    async compact(record) {
      if(record.deleted || record.capture!=='completed' || !record.retainAudio || record.audioPurged || record.chunks.some(chunk=>chunk.state!=='done'))return false;
      const archived=new Set((await rows('SELECT object FROM record_audio_archive_offsets WHERE record_id=$1',[record.id])).map(row=>row.object));
      for(const object of archived){
        requireThat(/^[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(object)&&object.startsWith(record.id+'/'),'invalid_object',400);
        // A previous commit may have lost its response. Retain the original
        // if the installed copy is now missing, truncated or damaged.
        const source=join(root,'audio',object);
        try { await lstat(source); }
        catch(error){if(error.code==='ENOENT')continue;throw error;}
        requireThat(await archiveStore.read(object,{fresh:true}),'audio_object_corrupt',500);
        await rm(source,{force:true});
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
            // Keep uncompressed deployments and legacy single-frame reads intact.
            const writeBlock=async (bytes, items)=>{
              if (buffered + bytes.length > 256 * 1024) await flush();
              pending.push(bytes);
              buffered += bytes.length;
              for (const {chunk} of items) offsets.push({...chunk,byteOffset:offset,byteLength:bytes.length});
              offset += bytes.length;
              if (pending.length >= 64) await flush();
            };
            let frames=[];
            const submit=async()=>{
              if(!frames.length)return;
              const packed=await packGroup(frames);
              if(packed)await writeBlock(packed,frames);
              else for(const frame of frames)await writeBlock(frame.bytes,[frame]);
              frames=[];
            };
            for (const chunk of batch) {
              requireThat(/^[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(chunk.object) && chunk.object.startsWith(record.id+'/'),'invalid_object',400);
              const bytes = await readFile(join(root, 'audio', chunk.object));
              const pcm = await decodeAudioStorage(bytes,chunk.object.split('/')[1]);
              requireThat(pcm.length===chunk.sampleCount*2,'audio_object_corrupt',500);
              if(!compressAudio || pcm.length>maxFrameBytes || bytes.length>maxFrameBytes){
                await submit();
                await writeBlock(bytes,[{chunk}]);
              }else{
                frames.push({chunk,bytes,pcm});
                if(frames.length===maxFrames)await submit();
              }
            }
            await submit();
            await flush();
            await file.sync();
          } finally { await file.close(); }
          await link(temporary,destination);await flushAudioObject(destination,directory);
          const committed = new Set();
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
                const result = await client.query(`INSERT INTO record_audio_archive_offsets
                  (object,record_id,source_id,epoch,sequence,archive,byte_offset,byte_length)
                  SELECT object,$1,$2,$3,sequence,$4,byte_offset,byte_length
                  FROM unnest($5::text[],$6::integer[],$7::bigint[],$8::integer[])
                  AS items(object,sequence,byte_offset,byte_length)
                  ON CONFLICT(object) DO NOTHING RETURNING object`, [
                  record.id, page[0].sourceId, page[0].epoch, archive,
                  page.map(c => c.object), page.map(c => c.sequence), page.map(c => c.byteOffset), page.map(c => c.byteLength),
                ]);
                for (const row of result.rows) committed.add(row.object);
              }
            } else {
              const insert = db.prepare('INSERT OR IGNORE INTO record_audio_archive_offsets VALUES(?,?,?,?,?,?,?,?)');
              for (const chunk of offsets) {
                const result=insert.run(chunk.object, record.id, chunk.sourceId, chunk.epoch,
                  chunk.sequence, archive, chunk.byteOffset, chunk.byteLength);
                if (result.changes) committed.add(chunk.object);
              }
            }
            if(client)await client.query('COMMIT');else db.exec('COMMIT');installed=true;
          }catch(error){try{if(client)await client.query('ROLLBACK');else db.exec('ROLLBACK');}catch{/* Commit may have reached the database before the connection failed. */}throw error;}finally{client?.release();}
          // Old hash references remain valid through the committed offset table.
          for(const object of committed)await rm(join(root,'audio',object),{force:true});
          if(committed.size)changed=true;
          else await rm(destination,{force:true});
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
  return archiveStore;
}
