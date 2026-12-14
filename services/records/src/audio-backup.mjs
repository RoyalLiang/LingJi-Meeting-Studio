import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip,createGunzip,gzip} from 'node:zlib';
import {promisify} from 'node:util';
import {mkdir,open,readFile,writeFile,rename,unlink,readdir,lstat,realpath,rmdir} from 'node:fs/promises';
import {isAbsolute,join,basename,resolve,sep} from 'node:path';
import {digest,requireThat,emit} from '../../../packages/records/src/record.mjs';
import {flushAudioObject} from './audio-storage-sync.mjs';
import {waveHeader} from './audio-wav.mjs';
import {authorizeSandboxDirectory} from './macos-sandbox.mjs';

const settingsId=owner=>`audio-backup:${digest(owner)}`;
const baseDirectory=(directory,owner)=>join(directory,'聆记音频备份',digest(owner).slice(0,12));
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const missing=error=>error.code==='ENOENT';
const remove=async path=>{try{await unlink(path);}catch(error){if(!missing(error))throw error;}};
const fileHash=async path=>{const hash=createHash('sha256');for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest('hex');};
const backupFolder=record=>{
  const title=Array.from(String(record.title).normalize('NFKC').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')).slice(0,60).join('').replace(/[. ]+$/g,'')||'会议';
  return `${record.createdAt.slice(0,10)}_${title}_${record.id.slice(0,8)}`;
};
const regularDirectory=async path=>{const info=await lstat(path);requireThat(info.isDirectory()&&!info.isSymbolicLink(),'invalid_audio_backup_directory',400);};
const gzipSample=promisify(gzip);
async function writeAudioFile(repo,chunks,path,bytes,compress,level=1,singlePass=false){
  const header=waveHeader(bytes);
  async function readChunk(chunk) {
    const pcm=await repo.readAudio(chunk.object);
    requireThat(pcm.length===chunk.sampleCount*2,'audio_object_corrupt',500);
    return pcm;
  }
  // Reuse the bounded sample rather than fetching every source object
  // again when the recording is mostly noise. Old jobs keep their codec.
  const prefix=[header];
  let first=0, sampleBytes=0;
  if(singlePass && compress){
    while(first<chunks.length && sampleBytes+chunks[first].sampleCount*2<=256000 && sampleBytes<128000 && first<64){
      const pcm=await readChunk(chunks[first++]);
      prefix.push(pcm);sampleBytes+=pcm.length;
    }
    if(sampleBytes){
      const plain=Buffer.concat(prefix),packed=await gzipSample(plain,{level});
      compress=packed.length<plain.length;
      if(first===chunks.length){
        requireThat(sampleBytes===bytes,'audio_object_corrupt',500);
        const output=compress?packed:plain;
        await writeFile(path,output,{flag:'wx',mode:0o600,flush:true});
        const decodedSha256=digest(plain);
        return {compress,integrity:{decodedSha256,decodedSize:plain.length,sha256:compress?digest(packed):decodedSha256}};
      }
    }
  }
  const rawHash=createHash('sha256');
  async function* samples(){
    for(const bytes of prefix){rawHash.update(bytes);yield bytes;}
    for(let i=first;i<chunks.length;i++){
      const pcm=await readChunk(chunks[i]);rawHash.update(pcm);yield pcm;
    }
  }
  const encodedHash=createHash('sha256');
  async function* trackEncoded(source){for await(const chunk of source){encodedHash.update(chunk);yield chunk;}}
  await pipeline(Readable.from(samples()),...(compress?[createGzip({level}),trackEncoded]:[]),createWriteStream(path,{flags:'wx',mode:0o600}));
  const handle=await open(path,'r+');try{await handle.sync();}finally{await handle.close();}
  const decodedSha256=rawHash.digest('hex'),decodedSize=bytes+44;
  return {compress,integrity:{decodedSha256,decodedSize,sha256:compress?encodedHash.digest('hex'):decodedSha256}};
}

// Read back the installed copy once, checking both the gzip representation and
// the decoded wave against the hashes computed during the write.
async function verifyAudioFile(path,{decodedSize,decodedSha256,sha256},compressed){
  if(compressed){
    const hash=createHash('sha256'),encodedHash=createHash('sha256');let size=0;
    async function* encoded(source){for await(const chunk of source){encodedHash.update(chunk);yield chunk;}}
    await pipeline(createReadStream(path),encoded,createGunzip(),async source=>{for await(const chunk of source){size+=chunk.length;requireThat(size<=decodedSize,'audio_object_corrupt',500);hash.update(chunk);}});
    requireThat(size===decodedSize&&hash.digest('hex')===decodedSha256,'audio_object_corrupt',500);
    requireThat(encodedHash.digest('hex')===sha256,'audio_backup_file_changed',409);
  } else requireThat(await fileHash(path)===sha256,'audio_backup_file_changed',409);
}
async function ownedBase(repo,directory,owner,marker){
  await authorizeSandboxDirectory(repo,directory);
  const base=baseDirectory(directory,owner);await regularDirectory(directory);await regularDirectory(join(directory,'聆记音频备份'));await regularDirectory(base);
  requireThat((await json(join(base,'.lingji-owner.json'))).marker===marker,'audio_backup_path_conflict',409);return base;
}
export async function audioBackupSettings(repo,owner){
  const value=await repo.get(settingsId(owner));return {enabled:Boolean(value?.enabled),directory:value?.directory||'',retentionDays:value?.retentionDays||0,...(value?.lastError?{error:value.lastError}:{})};
}
export async function saveAudioBackupSettings(repo,owner,input){
  requireThat(typeof input?.enabled==='boolean'&&[0,7,30,90,180].includes(input.retentionDays),'invalid_audio_backup_settings',400);
  const id=settingsId(owner),previous=await repo.get(id),marker=previous?.marker||randomUUID();let directory=previous?.directory||'';
  if(input.enabled){
    requireThat(typeof input.directory==='string'&&input.directory.length<=4096&&isAbsolute(input.directory),'invalid_audio_backup_directory',400);
    await authorizeSandboxDirectory(repo,input.directory);
    directory=await realpath(input.directory);await regularDirectory(directory);
    requireThat(directory!==resolve(repo.root)&&!directory.startsWith(resolve(repo.root)+sep),'invalid_audio_backup_directory',400);
    const base=baseDirectory(directory,owner);await mkdir(base,{recursive:true,mode:0o700});await regularDirectory(join(directory,'聆记音频备份'));await regularDirectory(base);
    const ownerFile=join(base,'.lingji-owner.json');
    try{await writeFile(ownerFile,JSON.stringify({marker}),{flag:'wx',mode:0o600,flush:true});}catch(error){if(error.code!=='EEXIST')throw error;}
    await ownedBase(repo,directory,owner,marker);
    const probe=join(base,`.write-check-${randomUUID()}`),handle=await open(probe,'wx',0o600);await handle.close();await unlink(probe);
  }
  const value={id,kind:'audio-backup-settings',owner,marker,directory,enabled:input.enabled,retentionDays:input.retentionDays};
  if(previous)await repo.change(id,current=>Object.assign(current,value,{lastError:null}));else await repo.insert(value);
  return audioBackupSettings(repo,owner);
}
export async function prepareAudioBackup(repo,record){
  const setting=await repo.get(settingsId(record.owner));if(!setting?.enabled)return;
  record.audioBackup={status:'pending',directory:setting.directory,marker:setting.marker,folder:backupFolder(record),compression:'gzip',compressionLevel:3,singlePass:true};
}
export const audioBackupReady=record=>['sealed','completed'].includes(record.capture)&&record.sources.every(source=>Number.isInteger(source.lastSequence)&&source.lastSequence>=-1&&record.chunks.filter(chunk=>chunk.sourceId===source.id).length===source.lastSequence+1);
export const audioBackupPending=record=>record?.audioBackup&&!['saved','skipped'].includes(record.audioBackup.status);
export const audioBackupNeedsWork=record=>audioBackupPending(record)||record?.audioBackup?.status==='saved'&&Boolean(record.audioBackup.renameTo||record.audioBackup.folder!==backupFolder(record));
async function renameAudioBackup(repo,record,now){
  const backup=record.audioBackup,attempt=randomUUID();let targetName;
  await repo.change(record.id,current=>{
    const value=current.audioBackup;
    if(current.deleted||value?.status!=='saved'||value.folder!==backup.folder||value.retryAt>now||value.leaseUntil>now||!audioBackupNeedsWork(current))return;
    targetName=value.renameTo||backupFolder(current);
    Object.assign(value,{attempt,renameTo:targetName,leaseUntil:now+600000});
  },{returnRecord:false});
  if(!targetName)return;
  try{
    requireThat(basename(backup.folder)===backup.folder&&basename(targetName)===targetName,'audio_backup_path_conflict',409);
    const base=await ownedBase(repo,backup.directory,record.owner,backup.marker),oldPath=join(base,backup.folder),target=join(base,targetName);
    const owned=async path=>{await regularDirectory(path);const marker=await json(join(path,'.lingji-owner.json'));requireThat(marker.marker===backup.marker&&marker.recordId===record.id,'audio_backup_path_conflict',409);};
    let oldExists=true;try{await owned(oldPath);}catch(error){if(!missing(error))throw error;oldExists=false;}
    if(oldExists){
      let targetExists=true;try{await lstat(target);}catch(error){if(!missing(error))throw error;targetExists=false;}
      requireThat(!targetExists,'audio_backup_path_conflict',409);
      const access=(await repo.getRecordAccess([record.id]))[0];requireThat(access&&!access.deleted&&Date.parse(access.deleteAt)>now,'record_not_found',404);
      await rename(oldPath,target);
      if (process.platform !== 'win32') await flushAudioObject(target,base);
    }else await owned(target); // Recover a rename completed before its database acknowledgement.
    await repo.change(record.id,current=>{if(!current.deleted&&current.audioBackup?.attempt===attempt){Object.assign(current.audioBackup,{folder:targetName,error:null,leaseUntil:0,retryAt:0});delete current.audioBackup.renameTo;emit(current,'audio.backup.renamed');}},{returnRecord:false});
    const setting=await repo.get(settingsId(record.owner));if(setting?.lastErrorRecord===record.id)await repo.change(setting.id,current=>{delete current.lastError;delete current.lastErrorRecord;});
  }catch{
    await repo.change(record.id,current=>{if(!current.deleted&&current.audioBackup?.attempt===attempt)Object.assign(current.audioBackup,{error:'audio_backup_rename_failed',retryAt:now+60000,leaseUntil:0});},{returnRecord:false});
    const setting=await repo.get(settingsId(record.owner));if(setting)await repo.change(setting.id,current=>Object.assign(current,{lastError:'audio_backup_rename_failed',lastErrorRecord:record.id}));
  }
  return true;
}
export async function backupAudioRecord(repo,record,now=Date.now()){
  if(!audioBackupNeedsWork(record)||!audioBackupReady(record))return;
  const backup=record.audioBackup;if(backup.retryAt>now||backup.leaseUntil>now)return;
  if(backup.status==='saved')return renameAudioBackup(repo,record,now);
  const attempt=randomUUID();let claimed=false;
  await repo.change(record.id,current=>{if(!current.deleted&&audioBackupPending(current)&&!(current.audioBackup.retryAt>now||current.audioBackup.leaseUntil>now)){Object.assign(current.audioBackup,{status:'writing',attempt,leaseUntil:now+600000});claimed=true;}},{returnRecord:false});
  if(!claimed)return;
  const active=async()=>{const access=(await repo.getRecordAccess([record.id]))[0];requireThat(access&&!access.deleted&&access.owner===record.owner&&Date.parse(access.deleteAt)>Date.now(),'record_not_found',404);};
  const temporary=[];
  try{
    const base=await ownedBase(repo,backup.directory,record.owner,backup.marker),folder=join(base,backup.folder);await mkdir(folder,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});await regularDirectory(folder);
    const ownerFile=join(folder,'.lingji-owner.json');try{await writeFile(ownerFile,JSON.stringify({marker:backup.marker,recordId:record.id}),{flag:'wx',mode:0o600,flush:true});}catch(error){if(error.code!=='EEXIST')throw error;}
    const owner=await json(ownerFile);requireThat(owner.marker===backup.marker&&owner.recordId===record.id,'audio_backup_path_conflict',409);
    const files=[];
    for(const source of record.sources){
      const chunks=record.chunks.filter(chunk=>chunk.sourceId===source.id).sort((a,b)=>a.sequence-b.sequence);if(!chunks.length)continue;requireThat(chunks.every((chunk,index)=>!chunk.expired&&chunk.sequence===index),'audio_object_corrupt',500);
      await active();const bytes=chunks.reduce((sum,chunk)=>sum+chunk.sampleCount*2,0);requireThat(bytes<=0xffffffff-36,'audio_backup_too_large',413);
      let compressed=backup.compression==='gzip'&&bytes>=1024;const temp=join(folder,`.lingji-part-${attempt}-${source.id}`);temporary.push(temp);
      let result=await writeAudioFile(repo,chunks,temp,bytes,compressed,backup.compressionLevel===3?3:1,backup.singlePass===true);
      if(!backup.singlePass&&compressed&&(await lstat(temp)).size>=result.integrity.decodedSize){await remove(temp);result=await writeAudioFile(repo,chunks,temp,bytes,false);}
      compressed=result.compress;
      const {integrity}=result;
      const name=`${source.kind}-${source.id}.wav${compressed?'.gz':''}`,target=join(folder,name),{sha256}=integrity;
      await active();
      let exists=false;try{const info=await lstat(target);exists=true;requireThat(info.isFile()&&!info.isSymbolicLink(),'audio_backup_file_changed',409);}catch(error){if(!missing(error))throw error;}if(!exists)await rename(temp,target);
      await remove(temp);
      const info=await lstat(target);
      requireThat(info.isFile()&&!info.isSymbolicLink(),'audio_backup_file_changed',409);
      await verifyAudioFile(target,integrity,compressed);
      const after=await lstat(target);
      requireThat(after.isFile()&&after.ino===info.ino&&after.dev===info.dev&&after.ctimeMs===info.ctimeMs&&after.size===info.size,'audio_backup_file_changed',409);
      files.push({name,size:info.size,mtimeMs:info.mtimeMs,sha256,...integrity,encoding:compressed?'gzip':'wav',sourceId:source.id,sampleRate:16000,timelineOffsetMs:source.timelineOffsetMs||0});
    }
    await active();const manifest=join(folder,'.lingji-backup.json'),temp=join(folder,`.lingji-part-${attempt}-manifest`);temporary.push(temp);
    await writeFile(temp,JSON.stringify({format:'lingji-audio-backup/v2',marker:backup.marker,recordId:record.id,savedAt:now,files}),{flag:'wx',mode:0o600,flush:true});
    await rename(temp,manifest);
    await flushAudioObject(manifest,folder);
    if (process.platform !== 'win32') await flushAudioObject(manifest,base);
    await repo.change(record.id,current=>{if(current.audioBackup?.attempt===attempt){Object.assign(current.audioBackup,{status:files.length?'saved':'skipped',savedAt:now,error:null,leaseUntil:0,retryAt:0});emit(current,'audio.backup.saved');}},{returnRecord:false});
    const setting=await repo.get(settingsId(record.owner));if(setting?.lastErrorRecord===record.id)await repo.change(setting.id,current=>{delete current.lastError;delete current.lastErrorRecord;});
  }catch{
    await repo.change(record.id,current=>{if(!current.deleted&&current.audioBackup?.attempt===attempt&&current.audioBackup.status!=='saved'){Object.assign(current.audioBackup,{status:'failed',error:'audio_backup_failed',retryAt:now+60000,leaseUntil:0});emit(current,'audio.backup.failed');}},{returnRecord:false});
    const setting=await repo.get(settingsId(record.owner));if(setting)await repo.change(setting.id,current=>Object.assign(current,{lastError:'audio_backup_failed',lastErrorRecord:record.id}));
  }finally{await Promise.allSettled(temporary.map(remove));}
  return true;
}

const cleanedAt=new WeakMap();
export async function cleanupAudioBackups(repo,now=Date.now()){
  if(now-(cleanedAt.get(repo)||0)<3600000)return;cleanedAt.set(repo,now);
  for(const setting of await repo.list('audio-backup-settings')){
    if(!setting.enabled)continue;
    try{
      const base=await ownedBase(repo,setting.directory,setting.owner,setting.marker);let reconciled=0;
      for(const entry of await readdir(base,{withFileTypes:true})){
        if(!entry.isDirectory()||entry.isSymbolicLink())continue;
        const folder=join(base,entry.name);
      const parts=(await readdir(folder,{withFileTypes:true})).filter(part=>part.isFile() && /^\.lingji-part-[a-f0-9-]{36}-(?:[a-f0-9-]{36}|manifest)$/.test(part.name));
      if(parts.length){
        let owner;try{owner=await json(join(folder,'.lingji-owner.json'));}catch{continue;}
        if(owner.marker!==setting.marker || typeof owner.recordId!=='string')continue;
        const record=await repo.get(owner.recordId),backup=record?.audioBackup;
        if(record?.owner===setting.owner && backup?.marker===setting.marker && backup.folder===entry.name){
          for(const part of parts){
            if(backup.status==='writing' && part.name.startsWith('.lingji-part-'+backup.attempt+'-'))continue;
            const path=join(folder,part.name),info=await lstat(path);
            if(info.isFile() && info.mtimeMs<now-86400000)await remove(path);
          }
        }
      }
      let manifest;try{manifest=await json(join(folder,'.lingji-backup.json'));}catch{continue;}
        if(!['lingji-audio-backup/v1','lingji-audio-backup/v2'].includes(manifest.format)||manifest.marker!==setting.marker||!Number.isFinite(manifest.savedAt)||!Array.isArray(manifest.files))continue;
        if(reconciled<32&&typeof manifest.recordId==='string'){const [access]=await repo.getRecordAccess([manifest.recordId]);if(access?.owner===setting.owner&&!access.deleted&&Date.parse(access.deleteAt)>now){const record=await repo.get(manifest.recordId);if(record?.audioBackup?.status==='saved'&&record.audioBackup.folder===entry.name&&audioBackupNeedsWork(record)){reconciled++;await backupAudioRecord(repo,record,now);continue;}}}
        if(!setting.retentionDays||manifest.savedAt>now-setting.retentionDays*86400000)continue;
        let complete=true;
        for(const file of manifest.files){
          if(typeof file.name!=='string'||basename(file.name)!==file.name||!/^.+\.wav(?:\.gz)?$/.test(file.name)){complete=false;continue;}
          const path=join(folder,file.name);let info;try{info=await lstat(path);}catch(error){if(missing(error))continue;throw error;}
          if(!info.isFile()||info.isSymbolicLink()||info.size!==file.size||info.mtimeMs!==file.mtimeMs||typeof file.sha256!=='string'||await fileHash(path)!==file.sha256){complete=false;continue;}
          await unlink(path);
        }
        if(complete&&(await readdir(folder)).every(name=>['.lingji-backup.json','.lingji-owner.json'].includes(name))){await remove(join(folder,'.lingji-backup.json'));await remove(join(folder,'.lingji-owner.json'));await rmdir(folder);}
      }
    }catch{/* An unavailable backup drive must not interrupt recording or ASR. */}
  }
}
