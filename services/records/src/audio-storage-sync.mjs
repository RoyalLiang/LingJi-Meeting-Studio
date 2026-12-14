import {open} from 'node:fs/promises';

// Windows FlushFileBuffers requires GENERIC_WRITE and rejects a directory fsync.
// After linking the already-synced object, flush its file handle before the ACK.
// POSIX platforms retain the parent-directory durability barrier.
export async function flushAudioObject(file,directory,platform=process.platform){
  const handle=await open(platform==='win32'?file:directory,platform==='win32'?'r+':'r');
  try{await handle.sync();}finally{await handle.close();}
}

// Each file has already been synced and linked before joining the POSIX
// directory barrier. Never admit a later link to an in-flight sync. A sole
// writer (or a Windows file handle) always flushes immediately.
export function createAudioWriter() {
  const groups = new Map();
  async function flush(group,file,directory) {
    if (process.platform === 'win32' || group.files.size === 1) return flushAudioObject(file,directory);
    if (!group.batch) {
      const batch = group.batch = {...Promise.withResolvers(), count:0};
      batch.start = () => {
        clearTimeout(batch.timer);
        group.batch = undefined;
        flushAudioObject(file,directory).then(batch.resolve,batch.reject);
      };
      // A slower concurrent file may join a later barrier instead.
      batch.timer = setTimeout(batch.start,2);
    }
    const batch = group.batch;
    if (++batch.count === group.files.size) batch.start();
    await batch.promise;
  }
  return async (directory,file,bytes,write) => {
    let group = groups.get(directory);
    if (!group) groups.set(directory,group={files:new Map()});
    const prior = group.files.get(file);
    if (prior && prior.bytes.equals(bytes)) {
      await prior.done;
      return;
    }
    // Distinct payloads with the same digest must still run the on-disk
    // identity check. Keep the original writer registered until it completes.
    if (prior) { await write(); await flushAudioObject(file,directory); return; }
    const done = write().then(()=>flush(group,file,directory));
    group.files.set(file,{bytes,done});
    try { await done; }
    finally {
      group.files.delete(file);
      if (!group.files.size) groups.delete(directory);
    }
  };
}
