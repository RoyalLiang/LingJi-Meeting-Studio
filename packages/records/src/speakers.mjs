import { createHash, randomUUID } from 'node:crypto';

export const speakerHash = (recordId, identity) => createHash('sha256').update(`meeting-speaker:v1:${recordId}:${identity}`).digest('hex');
import { emit, finalize, requireThat } from './record.mjs';

// Replayed snapshots may contain thousands of turns. Index only within this
// transaction and keep long intervals separate to bound bucket fan-out.
function turnIndex(segments, sourceId) {
  const buckets = new Map(), long = new Set();
  const visit = (segment, use) => {
    const start = Math.floor(segment.startMs / 5000), end = Math.floor(segment.endMs / 5000);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end - start > 12) return false;
    for (let i = start; i <= end; i++) use(i);
    return true;
  };
  function add(segment) {
    if (!visit(segment, i => {
      if (!buckets.has(i)) buckets.set(i, new Set());
      buckets.get(i).add(segment);
    })) long.add(segment);
  }
  for (const segment of segments) if (segment.sourceId === sourceId) add(segment);
  return {
    add,
    remove(segment) {
      if (!visit(segment, i => buckets.get(i)?.delete(segment))) long.delete(segment);
    },
    candidates(turn) {
      const result = new Set(long);
      if (!visit(turn, i => { for (const segment of buckets.get(i) || []) result.add(segment); })) return segments;
      return result;
    },
  };
}

// IDs are acoustic identities within one vendor connection, never audio chunk numbers.
export function commitSpeakerTurns(record, sourceId, fence, turns, generation) {
  requireThat(!record.deleted && record.generation === generation, 'stale_generation', 410);
  const source = record.sources.find(s=>s.id===sourceId);
  if (source?.asr?.fence !== fence) return false;
  record.speakers ||= [];
  for(const speaker of record.speakers) speaker.hash ||= speakerHash(record.id,speaker.id);
  source.asr.speakerMap ||= {};
  let changed=false;
  const offset=source.timelineOffsetMs || 0;
  const chunks = record.chunks.filter(c => c.sourceId === sourceId).sort((a,b) => a.sampleOffset - b.sampleOffset);
  const audioEnd = offset + chunks.reduce((end,c) => Math.max(end, (c.sampleOffset+c.sampleCount)/16), 0);
  const index = turns.length >= 16 ? turnIndex(record.segments, sourceId) : null;
  const claimed = new Set();
  for (const incoming of turns) {
    const turn={...incoming,startMs:incoming.startMs+offset,endMs:incoming.endMs+offset};
    if (!turn.text?.trim() || !Number.isFinite(turn.startMs) || !Number.isFinite(turn.endMs) || turn.startMs<offset || turn.endMs<=turn.startMs || turn.endMs>audioEnd+250) continue;
    const overlap=s=>Math.max(0,Math.min(s.endMs,turn.endMs)-Math.max(s.startMs,turn.startMs));
    const providerId=turn.speakerId != null && /^\d{1,3}$/.test(String(turn.speakerId)) ? String(turn.speakerId) : null;
    const mapped = providerId === null ? null : source.asr.speakerMap[providerId];
    const previous = [];
    for (const segment of index?.candidates(turn) || record.segments) {
      if (segment.sourceId !== sourceId || overlap(segment) < Math.min(segment.endMs-segment.startMs,turn.endMs-turn.startMs)*0.7) continue;
      const anchor = segment.speakerAnchorId || segment.speakerId;
      // Distinct simultaneous voices in the same stream cannot anchor to one
      // another. After a reconnect, retain ambiguous identities unchanged.
      if (turn.overlap && !anchor && claimed.has(segment)) continue;
      if (providerId !== null && anchor && (turn.overlap || segment.overlappingSpeech)) {
        if (mapped ? mapped !== anchor : Object.values(source.asr.speakerMap).includes(anchor)) continue;
      }
      previous.push(segment);
      if (previous.length > 1) break;
    }
    if(previous.length>1){source.asr.identityWarning='ambiguous_replay';continue;}
    const old=previous[0];
    if (old?.overlappingSpeech) turn.overlap = true;
    if (turn.overlap && old) claimed.add(old);
    // A silent source can claim a stream first. Allocate identities only when the first real turn arrives.
    if (providerId!==null && !record.speakers.length && !record.segments.some(segment=>segment.speakerId || segment.speakerAnchorId || segment.speaker)) {
      record.speakerOriginSourceId=sourceId;
      for(const input of record.sources) if(input.asr) input.asr.mayAllocate=input.id===sourceId;
    }
    let identity=mapped;
    // Replaying the same audio interval anchors IDs after a reconnect. Text similarity is not identity evidence.
    const anchorIdentity=old?.speakerAnchorId || old?.speakerId;
    if (!identity && providerId!==null && anchorIdentity && !Object.values(source.asr.speakerMap).includes(anchorIdentity)) identity=anchorIdentity;
    if (!identity && providerId!==null && source.asr.mayAllocate && record.speakers.length<10) {
      identity=speakerHash(record.id,randomUUID()); record.speakers.push({id:identity,hash:identity,label:`说话人 ${record.speakers.length+1}`});
    }
    if (identity && providerId!==null) source.asr.speakerMap[providerId]=identity;
    const registered=record.speakers.find(s=>s.id===identity);
    const person=!turn.overlap && registered?.person;
    const speaker=person?.label || registered?.label || old?.speaker || '';
    const identityHash=registered?.hash || old?.speakerHash || null;
    identity ||= old?.speakerId || null;
    if (old?.edited) { if(old.speakerId) old.speakerHash ||= record.speakers.find(s=>s.id===old.speakerId)?.hash;continue; }

    if (old) {
      const currentPerson = old.speakerConfirmed ? old.personId : undefined;
      if (old.text===turn.text.trim() && old.speaker===speaker && old.speakerHash===identityHash && currentPerson===person?.id && old.startMs===turn.startMs && old.endMs===turn.endMs && Boolean(old.overlappingSpeech)===Boolean(turn.overlap)) continue;
      index?.remove(old);
      if (turn.overlap) old.overlappingSpeech = true;
      Object.assign(old,{text:turn.text.trim(),speaker,speakerId:identity,speakerHash:identityHash,...(person?{personId:person.id,speakerConfirmed:true}:{}),startMs:turn.startMs,endMs:turn.endMs,revision:old.revision+1,translation:null});
      if (!person && currentPerson) { delete old.personId; delete old.speakerConfirmed; }
      for(const field of ['translationLanguage','translationLease','translationAttempts','translationRetryAt','translationError'])delete old[field];
      index?.add(old);
    } else {
      const sample = (turn.startMs - offset) * 16;
      let low = 0, high = chunks.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (chunks[mid].sampleOffset <= sample) low = mid + 1;
        else high = mid;
      }
      const chunk = chunks[low - 1];
      const chunkKey = chunk && chunk.sampleOffset + chunk.sampleCount > sample ? chunk.key : undefined;
      record.segments.push({id:randomUUID(),revision:1,sourceId,chunkKey,...(turn.overlap?{overlappingSpeech:true}:{}),startMs:turn.startMs,endMs:turn.endMs,text:turn.text.trim(),speaker,speakerId:identity,speakerHash:identityHash,...(person?{personId:person.id,speakerConfirmed:true}:{}),translation:null,edited:false});
      if (turn.overlap) claimed.add(record.segments.at(-1));
      index?.add(record.segments.at(-1));
    }
    changed=true;
  }
  if (changed) { record.transcription='processing'; record.transcriptRevision++; emit(record,'transcript.committed',{sourceId,transcriptRevision:record.transcriptRevision}); }
  return changed;
}

export function finishSpeakerSource(record, sourceId, fence, generation) {
  requireThat(!record.deleted && record.generation===generation,'stale_generation',410);
  const source=record.sources.find(s=>s.id===sourceId);
  if (source?.asr?.fence!==fence || !source.asr.ended || source.watermark!==source.lastSequence) return false;
  for (const chunk of record.chunks.filter(c=>c.sourceId===sourceId)) { chunk.state='done'; delete chunk.lease; delete chunk.error; }
  source.asr.state='completed';source.asr.preview=null; delete source.asr.lease;
  record.transcription='processing'; emit(record,'transcription.source_completed',{sourceId}); finalize(record); return true;
}

export function updateTranscriptPreview(record,sourceId,fence,preview,runtime,generation){
  if(record.deleted || record.generation!==generation)return false;
  const source=record.sources.find(s=>s.id===sourceId);
  if(source?.asr?.fence!==fence || source.asr.state!=='running')return false;
  const text=typeof preview?.text==='string' ? preview.text.slice(0,8000) : '';
  const firstAccepted=Math.min(...record.chunks.filter(c=>c.sourceId===sourceId).map(c=>c.acceptedAt));
  const firstUiReadyMs=source.asr.runtime?.firstUiReadyMs ?? (text && Number.isFinite(firstAccepted) ? Date.now()-firstAccepted : undefined);
  const nextRuntime={...runtime,...(firstUiReadyMs!=null ? {firstUiReadyMs} : {})};
  if((source.asr.preview?.text||'')===text && JSON.stringify(source.asr.runtime)===JSON.stringify(nextRuntime))return false;
  source.asr.preview=text ? {text,startMs:(source.timelineOffsetMs||0)+(preview.startMs||0),updatedAt:Date.now()} : null;
  source.asr.runtime=nextRuntime;
  emit(record,'transcript.preview',{sourceId});return true;
}

export const cleanVoiceClip=segment=>segment.sourceId!=='text-import'&&!segment.overlappingSpeech&&segment.endMs-segment.startMs>=2000&&segment.endMs-segment.startMs<=30000;
export const speakerCluster=segment=>segment.speakerAnchorId||segment.speakerId||segment.speakerHash;
export const matchableSpeakerCluster = segment => !segment.edited && !segment.speakerConfirmed && cleanVoiceClip(segment) && speakerCluster(segment);
