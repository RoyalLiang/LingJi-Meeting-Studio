import { databaseOpener, storageError } from '../local-database.ts';
import { uploadAudio, ApiError } from '../api';
import { trace, traceEnabled } from '../telemetry';
import type { AudioChunk } from '../model';
import { pcmBase64 } from './pcm';
interface Pending { key: string; recordId: string; chunk: AudioChunk; bytes: number; createdAt: number }
interface Manifest { key: string; recordId: string; sourceId: string; epoch: string; lastSequence: number; sampleEnd?: number }
let saving = 0;
let localBackend = false;
export function setLocalQueueBackend(local: boolean) { localBackend = local; }
const canUpload = () => navigator.onLine || localBackend;
const MAX_BYTES = 512 * 1024 * 1024;
let capacity: Promise<number> | undefined;
function queueCapacity() {
  return capacity ||= (async () => {
    const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
    if (!estimate?.quota || estimate.usage === undefined) return MAX_BYTES;
    const { bytes } = await queueStats();
    // Reserve room for other data and for IndexedDB's encoded PCM representation.
    return Math.min(MAX_BYTES, bytes + Math.max(0, estimate.quota - estimate.usage - Math.min(64 * 1024 * 1024, estimate.quota / 10)) / 2);
  })().catch(error => { capacity = undefined; throw error; });
}
export async function ensureAudioCapacity() {
  capacity = undefined;
  const [limit, stats] = await Promise.all([queueCapacity(), queueStats()]);
  if (stats.bytes + 15 * 32000 > limit) throw new Error('本机录音缓存空间不足，尚未开始录音。请先补传已有会议或释放磁盘空间后重试。');
}
let permittedRecords = new Set<string>(), uploading = false;
// The idle status bar is the only reader allowed to reuse an empty count.
// Quit/update checks, active capture and per-record reads are always fresh.
let generation = 0, idleEmptyUntil = 0;
function queueChanged() {
  generation++; idleEmptyUntil = 0;
  if (typeof document !== 'undefined') document.dispatchEvent?.(new Event('meeting:queue-changed'));
}
let draining: Promise<void> | undefined;
let checkTail = false;
let wakeDrain: (() => void) | undefined;
const retryLanes = new Map<string, { recordId: string; attempts: number; nextAt: number; error: unknown }>();
export function resetAudioUploadBackoff() { retryLanes.clear(); }
export const setQueueRecords = (ids: string[]) => {
  const changed = ids.length !== permittedRecords.size || ids.some(id=>!permittedRecords.has(id));
  permittedRecords = new Set(ids);
  if (changed) queueChanged();
  for (const [key, retry] of retryLanes) if (!permittedRecords.has(retry.recordId)) retryLanes.delete(key); };
export const permitQueueRecord = (id: string) => { if (!permittedRecords.has(id)) { permittedRecords.add(id); queueChanged(); } };
const db = databaseOpener(() => {
  const request = indexedDB.open('meeting-studio-audio', 2);
  request.onupgradeneeded = () => {
    const connection=request.result, tx=request.transaction!;
    const chunks=connection.objectStoreNames.contains('chunks') ? tx.objectStore('chunks') : connection.createObjectStore('chunks',{keyPath:'key'});
    const manifests=connection.objectStoreNames.contains('manifests') ? tx.objectStore('manifests') : connection.createObjectStore('manifests',{keyPath:'key'});
    if(!chunks.indexNames.contains('recordId'))chunks.createIndex('recordId','recordId');
    if(!chunks.indexNames.contains('lane'))chunks.createIndex('lane',['recordId','chunk.sourceId','chunk.epoch','chunk.sequence']);
    if(!manifests.indexNames.contains('recordId'))manifests.createIndex('recordId','recordId');
    const stats=connection.createObjectStore('stats',{keyPath:'key'});
    let bytes=0;const cursor=chunks.openCursor();
    cursor.onsuccess=()=>{if(cursor.result){bytes+=cursor.result.value.bytes;cursor.result.continue();}else stats.put({key:'total',bytes});};
  };
  return request;
});
function result<T>(request:IDBRequest<T>):Promise<T>{return new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}
export async function localManifests(recordId:string):Promise<Manifest[]>{
  const connection=await db();
  const manifests:Manifest[]=await result(connection.transaction('manifests').objectStore('manifests').index('recordId').getAll(recordId));
  return Promise.all(manifests.map(async manifest=>{
    if(manifest.sampleEnd!==undefined)return manifest;
    const entry:Pending|undefined=await result(connection.transaction('chunks').objectStore('chunks').get(`${recordId}:${manifest.sourceId}:${manifest.epoch}:${manifest.lastSequence}`));
    // Old v2 queues remain readable without rewriting a concurrently advancing manifest.
    return entry ? {...manifest,sampleEnd:entry.chunk.sampleOffset+entry.chunk.sampleCount} : manifest;
  }));
}
export async function pendingCount(recordId?:string, idleMenu=false){
  if (!recordId && !permittedRecords.size) return 0;
  if (!recordId && idleMenu && performance.now() < idleEmptyUntil) return 0;
  const version = generation;
  const connection=await db(),store=connection.transaction('chunks').objectStore('chunks').index('recordId');
  if (recordId) return result(store.count(recordId));
  // Walk only populated record IDs. No audio payload or request per historical meeting.
  const permitted = new Set(permittedRecords);
  return new Promise<number>((resolve, reject) => {
    let count = 0;
    const cursor = store.openKeyCursor(null, 'nextunique');
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      if (permitted.has(String(entry.key))) {
        const size = store.count(entry.key);
        size.onsuccess = () => { count += size.result; };
      }
      entry.continue();
    };
    store.objectStore.transaction.oncomplete = () => {
      if (idleMenu && !count && generation === version) idleEmptyUntil = performance.now()+15000;
      resolve(count);
    };
    store.objectStore.transaction.onabort = () => reject(store.objectStore.transaction.error);
  });
}
export async function queueStats(){
  const connection=await db();const total=await result(connection.transaction('stats').objectStore('stats').get('total'));
  return {bytes:total?.bytes||0,count:await pendingCount()};
}
export async function enqueue(recordId:string,chunk:AudioChunk){
  saving++; try {

  const connection=await db(), limit=await queueCapacity(), started=performance.now();
  await new Promise<void>((resolve,reject)=>{
    const tx=connection.transaction(['chunks','manifests','stats'],'readwrite'),chunks=tx.objectStore('chunks'),manifests=tx.objectStore('manifests'),stats=tx.objectStore('stats');
    const key=`${recordId}:${chunk.sourceId}:${chunk.epoch}:${chunk.sequence}`,manifestKey=`${recordId}:${chunk.sourceId}`;
    const previous=chunks.get(key),total=stats.get('total'),manifest=manifests.get(manifestKey);let ready=0,failure:Error|undefined;
    const save=()=>{
      if(++ready!==3)return;
      const bytes=chunk.sampleCount*2,old=previous.result as Pending|undefined;
      if(old && (old.chunk.digest!==chunk.digest || old.chunk.sampleOffset!==chunk.sampleOffset || old.chunk.sampleCount!==chunk.sampleCount))failure=new Error('本地音频标识冲突，原片段已保留。');
      else if(!old && (total.result?.bytes||0)+bytes>limit)failure=new Error('本机录音缓存空间不足，采集已暂停。已保存音频会自动补传，请恢复记录服务或释放磁盘空间后重试。');
      if(failure){capacity=undefined;tx.abort();return;}
      chunks.put({key,recordId,chunk,bytes,createdAt:old?.createdAt||Date.now()});
      stats.put({key:'total',bytes:(total.result?.bytes||0)-(old?.bytes||0)+bytes});
      manifests.put({key:manifestKey,recordId,sourceId:chunk.sourceId,epoch:chunk.epoch,lastSequence:Math.max(chunk.sequence,manifest.result?.epoch===chunk.epoch?manifest.result.lastSequence:-1),sampleEnd:Math.max(chunk.sampleOffset+chunk.sampleCount,manifest.result?.epoch===chunk.epoch?manifest.result.sampleEnd||0:0)});
    };
    previous.onsuccess=total.onsuccess=manifest.onsuccess=save;
    tx.oncomplete=()=>{queueChanged();resolve();};tx.onabort=()=>reject(failure||storageError(tx.error,'音频未能保存到浏览器。'));
  });
  wakeDrain?.();
  if(traceEnabled()){const depth=await queueStats();trace('audio.queue',{bytes:depth.bytes,count:depth.count});}
  trace('audio.local-save',{recordId,sourceId:chunk.sourceId,sequence:chunk.sequence,bytes:chunk.sampleCount*2,durationMs:performance.now()-started});

  } finally { saving--; }
}
export async function persistNativeChunk(recordId:string,chunk:AudioChunk){
  if(!localBackend)return enqueue(recordId,chunk);
  const prefix = [recordId, chunk.sourceId, chunk.epoch];
  const lane = (await db()).transaction('chunks').objectStore('chunks').index('lane');
  if (await result(lane.getKey(IDBKeyRange.bound(prefix, [...prefix, []]))) !== undefined) return enqueue(recordId,chunk);
  try{await uploadAudio(`/records/${recordId}/audio`,chunk,AbortSignal.timeout(2000));}catch{return enqueue(recordId,chunk);}
  // Rust retains its durable head until both the API receipt and this stop cursor persist.
  const connection=await db();
  await new Promise<void>((resolve,reject)=>{
    const tx=connection.transaction('manifests','readwrite'),store=tx.objectStore('manifests'),key=`${recordId}:${chunk.sourceId}`,previous=store.get(key);
    previous.onsuccess=()=>{const old=previous.result;store.put({key,recordId,sourceId:chunk.sourceId,epoch:chunk.epoch,lastSequence:Math.max(chunk.sequence,old?.epoch===chunk.epoch?old.lastSequence:-1),sampleEnd:Math.max(chunk.sampleOffset+chunk.sampleCount,old?.epoch===chunk.epoch?old.sampleEnd||0:0)});};
    tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
}
function parallelism(){try{return sessionStorage.getItem('meeting-queue-serial')==='1'?1:2;}catch{return 2;}}
const lane=(entry:Pending)=>`${entry.recordId}:${entry.chunk.sourceId}:${entry.chunk.epoch}`;
async function heads(blocked:Set<string>,limit:number):Promise<Pending[]>{
  if(limit<=0||!permittedRecords.size)return [];
  const connection=await db();
  const store=connection.transaction('chunks').objectStore('chunks'),entries:Pending[]=[];
  const pending=new Set<string>();
  await new Promise<void>((resolve,reject)=>{
    const discovery=store.index('lane').openKeyCursor();
    discovery.onsuccess=()=>{
      const cursor=discovery.result;
      if(!cursor){resolve();return;}
      const [id]=cursor.key as [string,string,string,number];
      if(permittedRecords.has(id))pending.add(id);
      cursor.continue([id,[]]);
    };
    discovery.onerror=()=>reject(discovery.error);
  });
  const records=[...permittedRecords].filter(id=>pending.has(id)).values();
  const candidates=connection.transaction('chunks').objectStore('chunks');
  await new Promise<void>((resolve,reject)=>{
    function readRecord(){
      const {value:id,done}=records.next();
      if(done){resolve();return;}
      const request=candidates.index('lane').openKeyCursor(IDBKeyRange.bound([id],[id,[]]));
      request.onsuccess=()=>{
        const cursor=request.result;
        if(!cursor){readRecord();return;}
        const [recordId,sourceId,epoch]=cursor.key as [string,string,string,number];
        const next=()=>cursor.continue([recordId,sourceId,epoch,Number.MAX_SAFE_INTEGER]);
        if(blocked.has(`${recordId}:${sourceId}:${epoch}`)){next();return;}
        const load=candidates.get(cursor.primaryKey);
        load.onsuccess=()=>{
          if(load.result)entries.push(load.result as Pending);
          if(entries.length>=limit)resolve();else next();
        };
        load.onerror=()=>reject(load.error);
      };
      request.onerror=()=>reject(request.error);
    }
    readRecord();
  });
  return entries;
}
async function remove(entry:Pending){
  const connection=await db();await new Promise<void>((resolve,reject)=>{
    const tx=connection.transaction(['chunks','stats'],'readwrite'),chunks=tx.objectStore('chunks'),stats=tx.objectStore('stats');
    const current=chunks.get(entry.key),total=stats.get('total');let ready=0;
    const erase=()=>{if(++ready!==2)return;if(current.result){chunks.delete(entry.key);stats.put({key:'total',bytes:Math.max(0,(total.result?.bytes||0)-current.result.bytes)});}};
    current.onsuccess=total.onsuccess=erase;tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
}
export function drainQueue(onChange?:()=>void, recordId?:string): Promise<void>{
  // Share upload work, but report lane backoff to its owner. Storage errors
  // still reject the shared drain for every caller.
  function reportFailure() {
    for (const retry of retryLanes.values()) {
      if (recordId === undefined || retry.recordId === recordId) throw retry.error;
    }
  }
  // Finishing capture must join the current upload, then check for its flushed tail.
  if(draining){checkTail=true;wakeDrain?.();return draining.then(reportFailure);}
  if(!canUpload())return Promise.resolve();uploading=true;
  draining=(async()=>{
    try { do { checkTail=false; await run(); } while(checkTail && canUpload()); }
    finally { uploading=false;draining=undefined;wakeDrain=undefined; }
  })();
  return draining.then(reportFailure);
  async function run(){
    const blocked=new Set<string>(),active=new Map<string,Promise<void>>();let failure:unknown,completed=0;
    try {
    while(canUpload()){
      const notification=new Promise<void>(resolve=>{wakeDrain=resolve;});
      const generation=completed;
      const excluded = new Set([...blocked,...active.keys()]);
        for (const [key, retry] of retryLanes) if (Date.now() < retry.nextAt) excluded.add(key);
        const entries=await heads(excluded,parallelism()-active.size);
      // ACKs can finish while IndexedDB is selecting heads. Re-read instead of
      // waiting on another source with an otherwise unused upload slot.
      if(completed!==generation)continue;
      for(const entry of entries){
        if(active.size>=parallelism()||!canUpload())break;
        if(!permittedRecords.has(entry.recordId))continue;
        const key=lane(entry);
        const request=(async()=>{
          const started=performance.now();
          trace('audio.queue-age',{recordId:entry.recordId,sourceId:entry.chunk.sourceId,queueMs:Date.now()-entry.createdAt,durationMs:Date.now()-entry.createdAt});
          try{
            await uploadAudio(`/records/${entry.recordId}/audio`,entry.chunk);
            await remove(entry);retryLanes.delete(key);trace('audio.ack',{recordId:entry.recordId,sourceId:entry.chunk.sourceId,sequence:entry.chunk.sequence,bytes:entry.bytes,durationMs:performance.now()-started});onChange?.();
          }catch(error){
            if(error instanceof ApiError&&error.status===410){await remove(entry);retryLanes.delete(key);onChange?.();}
            else {
              blocked.add(key);
              if (!(error instanceof ApiError && error.status===404)) {
                const attempts = (retryLanes.get(key)?.attempts ?? 0) + 1;
                const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5) * (.8 + Math.random() * .4));
                retryLanes.set(key, { recordId: entry.recordId, attempts, nextAt: Date.now() + delay, error });
              }
            }
          }
        })().catch(error=>{blocked.add(key);failure ||= error;}).finally(()=>{active.delete(key);completed++;});
        active.set(key,request);
      }
      if(!active.size)break;
      await Promise.race([...active.values(),notification]);
    }
    } finally {
      // Network, storage and account changes must never detach an in-flight ACK.
      await Promise.allSettled(active.values());
    }
    if(failure)throw failure;
  }
}

export async function clearRecordAudio(recordId:string){
  for (const [key, retry] of retryLanes) if (retry.recordId===recordId) retryLanes.delete(key);
  const connection=await db();
  // Cursor reads one payload at a time; aggregate byte accounting stays in the same transaction.
  await new Promise<void>((resolve,reject)=>{
    const tx=connection.transaction(['chunks','manifests','stats'],'readwrite'),stats=tx.objectStore('stats');let removed=0;
    const cursor=tx.objectStore('chunks').index('recordId').openCursor(recordId);
    cursor.onsuccess=()=>{if(cursor.result){removed+=cursor.result.value.bytes;cursor.result.delete();cursor.result.continue();}else{const total=stats.get('total');total.onsuccess=()=>stats.put({key:'total',bytes:Math.max(0,(total.result?.bytes||0)-removed)});}};
    const manifests=tx.objectStore('manifests').index('recordId').openCursor(recordId);
    manifests.onsuccess=()=>{if(manifests.result){manifests.result.delete();manifests.result.continue();}};
    tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
}
export async function downloadPendingAudio(recordId:string){
  const connection=await db();
  let count=0;
  const parts: BlobPart[]=[JSON.stringify({format:'meeting-audio-backup/v1',recordId,manifests:await localManifests(recordId)}).slice(0,-1)+',"chunks":['];
  await new Promise<void>((resolve,reject)=>{
    const tx=connection.transaction('chunks'),request=tx.objectStore('chunks').index('recordId').openCursor(recordId);
    request.onsuccess=()=>{const cursor=request.result;if(!cursor)return;const chunk=cursor.value.chunk;parts.push(count++?',':'',JSON.stringify({...chunk,pcm:pcmBase64(chunk.pcm)}));cursor.continue();};
    tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
  if(!count)return false;
  parts.push(']}');
  const blob=new Blob(parts,{type:'application/json'});
  const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`pending-audio-${recordId}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  return true;
}

export async function makeChunk(sourceId: string, epoch: string, sequence: number, sampleOffset: number, buffer: ArrayBuffer, sessionId: string): Promise<AudioChunk> {
  const started=performance.now();
  const bytes = new Uint8Array(buffer); const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  trace('audio.encoded',{sourceId,sequence,bytes:bytes.length,durationMs:performance.now()-started});
  return { sessionId, sourceId, epoch, sequence, sampleOffset, sampleCount: bytes.length / 2, sampleRate: 16000,
    digest: Array.from(hash, b => b.toString(16).padStart(2, '0')).join(''), pcm: bytes };
}

export async function updateQueueState() {
  const connection = await db(), transaction = connection.transaction(['chunks','stats']);
  const [count, total] = await Promise.all([result(transaction.objectStore('chunks').count()), result(transaction.objectStore('stats').get('total'))]);
  return { pendingBytes: total?.bytes || 0, pendingCount: count, queueBusy: saving > 0 || (uploading && count > 0) };
}
