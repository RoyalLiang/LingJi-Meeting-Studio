import {audioChunkIndex} from './audio-index.mjs';
import { truncateText } from './text.mjs';
import { liveBaseline, liveInput, minutesContext, mergeLiveMinutes, chronologicalSegments } from './live-minutes.mjs';
import {queueLearningReview, publicLearning} from './learning.mjs';
import { validateMinutesStructure } from './minutes-structure.mjs';
import { automaticRecordTitle } from './record-title.mjs';
import { createHash, randomUUID } from 'node:crypto';

export class DomainError extends Error {
  constructor(code, status = 409) { super(code); this.code = code; this.status = status; }
}
export const requireThat = (condition, code, status) => { if (!condition) throw new DomainError(code, status); };
export const digest = data => createHash('sha256').update(data).digest('hex');
export const keyOf = chunk => `${chunk.sessionId}:${chunk.sourceId}:${chunk.epoch}:${chunk.sequence}`;
export const templates = ['meeting', 'interview', 'lecture'];
export function emit(record, type, payload = {}) {
  record.cursor = String(BigInt(record.cursor) + 1n);
  record.updatedAt = new Date().toISOString();
  record.events.push({ cursor: record.cursor, type, payload, at: record.updatedAt });
  record.events = record.events.slice(-1000);
}
export function createRecord(owner, input = {}) {
  requireThat(input.language === undefined || (typeof input.language === 'string' && /^(?:auto|[a-z]{2,3}(?:-[A-Za-z]{2,8})?)$/u.test(input.language)), 'invalid_recognition_language', 400);
  const days = Number(input.retentionDays ?? 30);
  requireThat([1, 7, 30, 90].includes(days), 'invalid_retention', 400);
  const now = new Date().toISOString();
  const title=String(input.title || '').trim();
  const record = { id: randomUUID(), owner, kind: 'record', workspaceId: input.workspaceId || null, title: truncateText(title, 160) || '未命名会议', titleEdited:Boolean(title), ...(input.learningEnabled ? {learning:{enabled:true,status:'waiting'}} : {}),
    language: input.language || 'auto', createdAt: now, updatedAt: now, cursor: '0', events: [], generation: 1,
    capture: 'idle', transcription: 'idle', sessions: [], sources: [], chunks: [], segments: [], transcriptRevision: 0,
    notes: '', notesRevision: 0, minutes: null, liveMinutes: null, realtimeAudioConsent: input.realtimeAudioConsent === true, autoMinutes: { enabled: input.autoMinutes === true, intervalSeconds: 90 }, minutesRevision: 0, minutesHistory: [], jobs: [], shares: [],
    retentionDays: days, retainAudio: input.retainAudio !== false, deleteAt: new Date(Date.now() + days * 86400000).toISOString(),
    usage: { samples: 0, sampleRate: 16000, llmTokens: 0 }, deleted: false };
  emit(record, 'record.created'); return record;
}
export function addSource(record, input) {
  requireThat(!record.deleted, 'record_deleted', 410);
  requireThat(record.capture !== 'completed', 'record_completed');
  requireThat(record.capture !== 'sealed', 'record_draining');
  requireThat(record.capture !== 'paused' || record.sources.every(s => s.watermark === s.lastSequence), 'pause_audio_pending');
  requireThat(!record.audioCleanup, 'audio_cleanup_in_progress'); record.audioPurged = false;
  requireThat(['microphone', 'display', 'import'].includes(input.kind), 'invalid_source', 400);
  requireThat(record.sources.length < 100, 'source_limit', 429);
  record.sessions ||= [];
  let session = record.sessions.at(-1);
  if (!session || session.status !== 'recording') {
    const timelineOffsetMs = recordingDurationMs(record);
    session = { id: randomUUID(), status: 'recording', timelineOffsetMs, startedAt: new Date().toISOString() }; record.sessions.push(session);
  }
  const source = { id: randomUUID(), sessionId: session.id, timelineOffsetMs: Math.max(session.timelineOffsetMs || 0, recordingDurationMs(record)), epoch: randomUUID(), kind: input.kind, label: truncateText(String(input.label || input.kind), 80),
    lastSequence: null, watermark: -1, stopped: false };
  record.sources.push(source); record.capture = 'recording'; record.transcription = 'queued';
  emit(record, 'source.started', { sourceId: source.id }); return source;
}
export function acknowledge(record, chunk, index = audioChunkIndex(record)) {
  requireThat(!record.deleted, 'record_deleted', 410);
  const source = record.sources.find(s => s.id === chunk.sourceId && s.epoch === chunk.epoch);
  requireThat(source, 'unknown_source', 400);
  requireThat(source.sessionId === chunk.sessionId, 'audio_session_mismatch', 400);
  requireThat(Number.isSafeInteger(chunk.sequence) && chunk.sequence >= 0 && chunk.sequence < 1000000, 'invalid_sequence', 400);
  requireThat(Number.isSafeInteger(chunk.sampleOffset) && chunk.sampleOffset >= 0 && Number.isSafeInteger(chunk.sampleCount)
    && chunk.sampleCount > 0 && chunk.sampleCount <= 16000 * 15 && chunk.sampleRate === 16000, 'invalid_audio_timing', 400);
  const key = keyOf(chunk), existing = index.get(source, chunk.sequence);
  if (existing) {
    requireThat(existing.digest === chunk.digest && existing.sampleOffset === chunk.sampleOffset && existing.sampleCount === chunk.sampleCount, 'audio_identity_conflict');
    return receipt(record, source, index);
  }
  requireThat(source.lastSequence === null || chunk.sequence <= source.lastSequence, 'outside_sealed_manifest');
  requireThat(!record.audioCleanup, 'audio_cleanup_in_progress');
  requireThat(!source.stopped || source.lastSequence !== null, 'source_stopped');
  requireThat(index.count < 200000, 'record_chunk_limit', 429);
  const left = index.get(source, chunk.sequence - 1);
  const right = index.get(source, chunk.sequence + 1);
  requireThat((chunk.sequence !== 0 || chunk.sampleOffset === 0) && (!left || left.sampleOffset + left.sampleCount === chunk.sampleOffset)
    && (!right || chunk.sampleOffset + chunk.sampleCount === right.sampleOffset), 'audio_timeline_conflict');
  const accepted = { ...chunk, key, state: 'pending', attempts: 0, acceptedAt: Date.now() };
  record.chunks.push(accepted); index.append(accepted);
  record.usage.samples += chunk.sampleCount;
  const ranges = index.ranges(source);
  if (ranges[0]?.[0] === 0) source.watermark = ranges[0][1];
  if(!record.sources.some(s=>s.asr?.state==='failed'))record.transcription = 'queued'; emit(record, 'audio.durable', { sourceId: source.id, watermark: source.watermark });
  return receipt(record, source, index);
}
export function receipt(record, source, index = audioChunkIndex(record)) {
  const ranges = index.ranges(source), highest = source.lastSequence ?? ranges.at(-1)?.[1] ?? -1;
  const missing = []; let next = source.watermark + 1;
  for (const [start, end] of ranges) {
    if (end < next) continue;
    for (; next < start && next <= highest; next++) missing.push(next);
    next = Math.max(next, end + 1);
  }
  for (; next <= highest; next++) missing.push(next);
  return { durable: true, sourceId: source.id, epoch: source.epoch, watermark: source.watermark, missing, cursor: record.cursor };
}

function validateSourceStop(record, source, entry) {
  requireThat(entry && entry.sourceId === source.id && entry.epoch === source.epoch && Number.isSafeInteger(entry.lastSequence) && entry.lastSequence >= -1 && entry.lastSequence < 1000000, 'invalid_manifest', 400);
  if (source.captureTransport === 'native-file-v1' || entry.sessionId !== undefined) requireThat(entry.sessionId === source.sessionId, 'audio_session_mismatch', 400);
  requireThat(source.lastSequence === null || source.lastSequence === entry.lastSequence, 'manifest_immutable');
  requireThat(!record.chunks.some(chunk => chunk.sourceId === source.id && chunk.sequence > entry.lastSequence), 'manifest_precedes_received_audio');
}
export function stopSource(record, input) {
  requireThat(!record.deleted, 'record_deleted', 410);
  const source = record.sources.find(source => source.id === input?.sourceId && source.epoch === input?.epoch);
  requireThat(source, 'unknown_source', 400);
  requireThat(input.sessionId === source.sessionId, 'audio_session_mismatch', 400);
  validateSourceStop(record, source, input);
  if (source.stopped) return false;
  source.lastSequence = input.lastSequence; source.stopped = true;
  for (const chunk of record.chunks) if (chunk.sourceId === source.id && chunk.batchWaiting) { delete chunk.retryAt; delete chunk.batchWaiting; }
  for (const session of record.sessions || []) if (session.status === 'recording' && record.sources.filter(source => source.sessionId === session.id).every(source => source.stopped)) session.status = 'sealed';
  emit(record, 'source.stopped', { sourceId: source.id, sessionId: source.sessionId });
  if (record.capture === 'recording' && record.sources.every(source => source.stopped)) { record.capture = 'paused'; emit(record, 'capture.paused'); }
  return true;
}
function stopSources(record, manifest) {
  requireThat(!record.deleted, 'record_deleted', 410);
  requireThat(Array.isArray(manifest) && manifest.length === record.sources.length && manifest.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry)), 'incomplete_manifest', 400);
  const ids = new Set(manifest.map(entry => entry.sourceId));
  requireThat(ids.size === manifest.length, 'duplicate_manifest_source', 400);
  for (const source of record.sources) validateSourceStop(record, source, manifest.find(entry => entry.sourceId === source.id));
  for (const source of record.sources) {
    source.lastSequence = manifest.find(m => m.sourceId === source.id).lastSequence; source.stopped = true;
  }
  // A pause/stop flushes waiting ASR batches, but preserves real failure backoff.
  for (const chunk of record.chunks) if (chunk.batchWaiting) { delete chunk.retryAt; delete chunk.batchWaiting; }
  for (const session of record.sessions || []) if (session.status === 'recording') session.status = 'sealed';
}
export function pause(record, manifest) {
  requireThat(record.capture !== 'completed', 'record_completed');
  requireThat(record.capture === 'recording' || record.capture === 'paused', 'capture_not_recording');
  stopSources(record, manifest);
  if (record.capture === 'paused') return;
  record.capture = 'paused'; emit(record, 'capture.paused');
}
export function seal(record, manifest) {
  stopSources(record, manifest);
  if (record.capture === 'completed') return;
  record.capture = 'sealed'; emit(record, 'capture.sealed'); finalize(record);
}
export function transcriptSnapshotMatches(record, snapshot) {
  const revisions = new Map(record.segments.map(segment => [segment.id, segment.revision]));
  return snapshot.every(segment => revisions.has(segment.id) && revisions.get(segment.id) === segment.revision);
}

export function preserveMinutesProgress(record, job) {
  const partial=job.partialMinutes,baseline=liveBaseline(record);
  if(!['sealed','completed'].includes(record.capture) || job.scope!=='live' || !partial || record.deleted || record.minutes?.edited || job.generation!==record.generation || job.notesRevision!==record.notesRevision || job.baseMinutesRevision!==record.minutesRevision
    || (job.liveBaseHash && job.liveBaseHash!==digest(JSON.stringify(record.liveMinutes || null)))
    || ((record.liveMinutes || record.minutes) && !(baseline && job.liveIncremental))
    || !partial.evidenceSnapshot || !transcriptSnapshotMatches(record,partial.evidenceSnapshot))return;
  const parts=(baseline?.evidenceSnapshot.length || 0)+(job.progress?.completed || 1);
  validateMinutes(partial,partial.evidenceSnapshot,undefined,{aggregate:true,aggregateParts:Math.max(1,parts),maxSections:Math.min(25650,(baseline?.sections.length || 0)+20*(job.manifest?.windows.length || 1)+1)});
  // A citation can span unfinished windows; this partial must not become an incremental coverage baseline.
  record.liveMinutes={...structuredClone(partial),notesRevision:job.notesRevision,template:undefined};
  if(job.mode==='model')autoNameRecord(record,partial.title);
  emit(record,'minutes.live',{transcriptRevision:job.transcriptRevision});
}
export function finalize(record) {
  if (record.capture !== 'sealed') return;
  const complete = record.sources.every(s => s.watermark === s.lastSequence)
    && record.chunks.every(c => c.state === 'done');
  if (complete) { for (const session of record.sessions || []) { session.status = 'completed'; session.endedAt ||= new Date().toISOString(); } record.capture = 'completed'; record.transcription = 'ready'; record.voiceMatch={status:'queued',revision:record.transcriptRevision,expiresAt:Date.now()+180000}; autoNameRecord(record); emit(record, 'record.finalized', { transcriptRevision: record.transcriptRevision }); if(queueLearningReview(record))emit(record,'learning.queued'); }
}
export function autoNameRecord(record,preferredTitle) {
  const title=automaticRecordTitle(record,preferredTitle);
  if(!title || title===record.title)return false;
  record.title=title;record.autoTitle=title;emit(record,'record.named');return true;
}
export function commitTranscript(record, chunkKey, text, generation, translation = null) {
  requireThat(!record.deleted && record.generation === generation, 'stale_generation', 410);
  const chunk = record.chunks.find(c => c.key === chunkKey);
  requireThat(chunk, 'chunk_not_found', 404);
  if (chunk.state === 'done') return;
  const timelineOffsetMs = record.sources.find(s => s.id === chunk.sourceId)?.timelineOffsetMs || 0;
  if (text.trim()) record.segments.push({ id: randomUUID(), revision: 1, sourceId: chunk.sourceId, chunkKey,
    startMs: timelineOffsetMs + chunk.sampleOffset / 16, endMs: timelineOffsetMs + (chunk.sampleOffset + chunk.sampleCount) / 16,
    text: text.trim(), speaker: '', translation, edited: false });
  chunk.state = 'done'; delete chunk.error; delete chunk.lease;
  if (text.trim()) record.transcriptRevision++; record.transcription = 'processing';
  emit(record, 'transcript.committed', { transcriptRevision: record.transcriptRevision }); finalize(record);
}
export function commitTranscriptBatch(record, keys, text, generation, model, metadata = {}) {
  requireThat(!record.deleted && record.generation === generation, 'stale_generation', 410);
  requireThat(keys.length > 0 && new Set(keys).size === keys.length, 'invalid_audio_batch', 409);
  const index = new Map(record.chunks.map(chunk => [chunk.key, chunk]));
  const chunks = keys.map(key => index.get(key));
  requireThat(chunks.every(Boolean) && chunks.every((c,i) => c.state !== 'done' && !c.expired && c.sourceId === chunks[0].sourceId && c.epoch === chunks[0].epoch && (!i || (c.sequence === chunks[i-1].sequence+1 && c.sampleOffset === chunks[i-1].sampleOffset+chunks[i-1].sampleCount))), 'invalid_audio_batch', 409);
  const source=record.sources.find(s=>s.id===chunks[0].sourceId && s.epoch===chunks[0].epoch);
  requireThat(source && chunks.at(-1).sequence <= source.watermark && typeof text === 'string' && text.length <= 8000, 'invalid_audio_batch', 409);
  const previousSegments = record.segments.length;
  const baseMs = (source.timelineOffsetMs || 0) + chunks[0].sampleOffset / 16;
  const durationMs = (chunks.at(-1).sampleOffset + chunks.at(-1).sampleCount - chunks[0].sampleOffset) / 16;
  const turns = metadata.turns === undefined ? [{ text, startMs: 0, endMs: durationMs, language: metadata.language }] : metadata.turns;
  requireThat(Array.isArray(turns) && turns.length <= 64 && (text.trim() ? turns.length > 0 : true) && turns.every(turn => turn && typeof turn.text === 'string' && turn.text.length <= 8000 && Number.isFinite(turn.startMs) && Number.isFinite(turn.endMs) && turn.startMs >= 0 && turn.endMs > turn.startMs && turn.endMs <= durationMs && (!turn.speakerId || record.speakers?.some(speaker => speaker.id === turn.speakerId))) && turns.reduce((size, turn) => size + turn.text.length, 0) <= 8000, 'invalid_audio_batch', 409);
  for (const turn of turns) {
    if (!turn.text.trim()) continue;
    const language = turn.language || metadata.language, speaker = record.speakers?.find(speaker => speaker.id === turn.speakerId);
    const person = !turn.overlap && speaker?.person;
    const evidence = chunks.filter(chunk => chunk.sampleOffset / 16 < chunks[0].sampleOffset / 16 + turn.endMs && (chunk.sampleOffset + chunk.sampleCount) / 16 > chunks[0].sampleOffset / 16 + turn.startMs).map(chunk => chunk.key);
    record.segments.push({ id: randomUUID(), revision: 1, sourceId: source.id, chunkKey: evidence[0], chunkKeys: evidence, startMs: baseMs + turn.startMs, endMs: baseMs + turn.endMs, text: turn.text.trim(), speaker: person?.label || speaker?.label || '', ...(speaker ? { speakerId: speaker.id, speakerHash: speaker.hash } : {}), ...(person ? { personId: person.id, speakerConfirmed: true } : {}), ...(turn.overlap ? { overlappingSpeech: true } : {}), translation: null, edited: false, transcriptProvider: metadata.provider || 'doubao-audio-only', modelVersion: model, ...(['zh','en','ja','ko','yue'].includes(language) ? { languageDetection: { language, scope: 'audio-batch', provider: metadata.provider, modelVersion: model, revision: 1 } } : {}) });
  }
  for (const chunk of chunks) { chunk.state='done'; delete chunk.error; delete chunk.lease; delete chunk.batchWaiting; delete chunk.retryAt; }
  if (record.segments.length > previousSegments) record.transcriptRevision+=chunks.length;record.transcription='processing';
  emit(record,'transcript.committed',{transcriptRevision:record.transcriptRevision});finalize(record);
}
export function editSegment(record, id, input) {
  editSegments(record, [{...input, id}]);
}
export function editSegments(record, updates) {
  const before = record.transcriptRevision;
  const labelsOnly = updates.every(input => record.segments.find(segment => segment.id === input.id)?.text === input.text?.trim());
  const revisions = new Map();
  for (const input of updates) {
    applySegmentEdit(record, input.id, input);
    const segment = record.segments.find(segment => segment.id === input.id);
    revisions.set(input.id, {before: input.revision, segment});
  }
  if (!labelsOnly) return;
  // Spoken words did not change: advance current citations without regenerating human or model text.
  const advance = value => {
    if (!value || typeof value !== 'object') return;
    const change = revisions.get(value.segmentId || (typeof value.text === 'string' && typeof value.sourceId === 'string' ? value.id : undefined));
    if (change && value.revision === change.before) {
      value.revision = change.segment.revision;
      if ('speaker' in value) value.speaker = change.segment.speaker;
    }
    for (const child of Object.values(value)) advance(child);
  };
  if (record.minutes?.transcriptRevision === before) {
    const previous = record.minutes;
    const notesRevision = previous.notesRevision ?? record.jobs.findLast(job => job.status === 'completed' && job.scope !== 'live' && job.transcriptRevision === before && job.baseMinutesRevision + 1 === previous.revision)?.notesRevision ?? 0;
    const attributionBaseRevision = previous.attributionBaseRevision ?? previous.revision;
    const versions = [...(record.minutesHistory || []), previous];
    const original = versions.find(minutes => minutes.revision === attributionBaseRevision);
    // Keep reviewed knowledge's content version while bounding label-only snapshots.
    record.minutesHistory = original ? [original, ...versions.filter(minutes => minutes !== original).slice(-9)] : versions.slice(-10);
    record.minutesRevision++;
    record.minutes = {...structuredClone(previous), revision: record.minutesRevision, notesRevision, attributionBaseRevision};
    advance(record.minutes);
    record.minutes.transcriptRevision = record.transcriptRevision;
    emit(record, 'minutes.committed', {revision: record.minutesRevision});
  }
  if (record.liveMinutes?.transcriptRevision === before) {
    advance(record.liveMinutes);
    record.liveMinutes.transcriptRevision = record.transcriptRevision;
  }
}
function applySegmentEdit(record, id, input) {
  const segment = record.segments.find(s => s.id === id);
  requireThat(segment, 'segment_not_found', 404);
  requireThat(segment.revision === input.revision, 'segment_revision_conflict');
  requireThat(typeof input.text === 'string' && input.text.trim() && input.text.length <= 8000, 'invalid_segment_text', 400);
  const { versions, ...previous } = segment;
  segment.versions = [...(versions || []), previous].slice(-20);
  segment.recognitionText ??= segment.text;
  segment.text = input.text.trim(); segment.speaker = truncateText(String(input.speaker ?? segment.speaker), 80);
  if (input.speaker != null) {
    // Keep the acoustic replay anchor separate from a human attribution correction.
    if (segment.speakerId) segment.speakerAnchorId ||= segment.speakerId;
    const known = record.speakers?.find(s => s.label === segment.speaker);
    if (known) { segment.speakerId = known.id; segment.speakerHash = known.hash || digest(`meeting-speaker:v1:${record.id}:${known.id}`); }
    else if (!segment.speaker) { segment.speakerId = null; segment.speakerHash = null; }
  }
  if (previous.text !== segment.text) for (const field of ['translation', 'translationLanguage']) delete segment[field];
  for (const field of ['translationLease', 'translationFence', 'translationAttempts', 'translationRetryAt', 'translationError']) delete segment[field];
  segment.revision++; segment.edited = true; record.transcriptRevision++;
  emit(record, 'transcript.edited', { segmentId: id, transcriptRevision: record.transcriptRevision });
}
export function requestMinutes(record, input = {}) {
  const scope = input.scope || 'final';
  requireThat(['live', 'final'].includes(scope), 'invalid_minutes_scope', 400);
  requireThat(scope === 'live' || record.capture === 'completed', 'record_not_finalized');
  requireThat(record.segments.length > 0, 'empty_transcript');
  const template = input.template || 'meeting'; requireThat(templates.includes(template), 'unknown_template', 400);
  let selected = scope === 'live' ? liveInput(record, template) : chronologicalSegments(record.segments);
  const baseline = scope === 'live' ? liveBaseline(record) : null;
  const covered = new Set((baseline?.template === template ? baseline.evidenceSnapshot : []).map(s=>`${s.id}:${s.revision}`));
  const liveContext = minutesContext(baseline?.template === template ? baseline : null,selected.map(s=>({...s,contextOnly:covered.has(`${s.id}:${s.revision}`)})));
  if(liveContext?.items?.length){
    const refs=new Set(liveContext.items.flatMap(item=>item.evidence.map(ref=>`${ref.segmentId}:${ref.revision}`)));
    const selectedIds=new Set(selected.map(s=>s.id));
    selected=chronologicalSegments([...selected,...record.segments.filter(s=>!selectedIds.has(s.id)&&refs.has(`${s.id}:${s.revision}`))]);
  }
  const snapshotOffset = record.segments.indexOf(selected[0]);
  const snapshot = selected.map(({versions, ...s}) => ({ ...s, ...(scope === 'live' ? {contextOnly:covered.has(`${s.id}:${s.revision}`)} : {}) }));
  const liveBaseHash = scope === 'live' ? digest(JSON.stringify(record.liveMinutes || null)) : undefined;
  const liveIncremental = Boolean(liveBaseline(record)?.template === template);
  const visualRevision = record.visualRevision;
  const manifestHash = digest(JSON.stringify({snapshot, liveBaseHash, liveContext, visualRevision}));
  requireThat(input.modelRouting === undefined || (typeof input.modelRouting === 'string' && input.modelRouting.length <= 20000), 'invalid_model_roles', 400);
  const key = `${record.id}:${record.transcriptRevision}:${manifestHash}:${template}:v8:${record.notesRevision}:${input.modelVersion || 'default'}:${input.mode || 'model'}:${scope}` + (input.modelRouting ? `:roles:${digest(input.modelRouting)}` : '');
  requireThat(input.retry === undefined || typeof input.retry === 'boolean', 'invalid_minutes_retry', 400);
  requireThat(!input.retry || input.automatic !== true, 'invalid_minutes_retry', 400);
  if (input.retry) for (const job of record.jobs) if (['queued', 'running'].includes(job.status)) {
    job.status = 'cancelled'; job.fence = null; job.snapshot = []; delete job.preview; delete job.partialMinutes;
  }
  const existing = !input.retry && record.jobs.find(j => j.key === key && !['failed', 'stale', 'cancelled'].includes(j.status));
  if (existing) return existing;
  for(const job of record.jobs)if(['queued','running'].includes(job.status) && job.scope==='live' && scope==='live' && job.status==='queued'){job.status='cancelled';job.fence=null;job.snapshot=[];delete job.preview; delete job.partialMinutes;}
  requireThat(record.jobs.filter(j => ['queued', 'running'].includes(j.status)).length < 3, 'job_limit', 429);
  const receiptJobs = new Set(record.events.filter(event => event.type === 'minutes.usage').map(event => event.payload?.jobId));
  const lateReceiptCutoff = Date.now() - 24 * 60 * 60 * 1000;
  let terminalCount = 0, cacheBytes = 0;
  const retained = [], cachedKeys = new Set();
  for (const previous of [...record.jobs].reverse()) {
    if (!['completed','failed','stale','cancelled'].includes(previous.status)) {
      retained.push(previous);
      continue;
    }
    // Preserve dated billing evidence and allow late provider usage on interrupted calls.
    const keepReceipts = previous.usageCalls && (receiptJobs.has(previous.id) ||
      Math.max(Date.parse(previous.createdAt) || 0, previous.lease || 0) >= lateReceiptCutoff);
    if (++terminalCount > 64 && !keepReceipts) continue;
    retained.push(previous);
    previous.snapshot = [];
    for (const field of ['manifest','preview','partialMinutes','liveContext','notes']) delete previous[field];
    if (!previous.windowCache?.length) continue;
    previous.windowCache = previous.windowCache.filter(entry => {
      const cacheKey = entry.policy + ':' + entry.key;
      if (cachedKeys.has(cacheKey) || cacheBytes >= 4 * 1024 * 1024) return false;
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (cacheBytes + bytes > 4 * 1024 * 1024) return false;
      cachedKeys.add(cacheKey);
      cacheBytes += bytes;
      return true;
    });
    if (!previous.windowCache.length) delete previous.windowCache;
  }
  record.jobs = retained.reverse();
  const job = { id: randomUUID(), key, status: 'queued', transcriptRevision: record.transcriptRevision, notesRevision: record.notesRevision,
    baseMinutesRevision: record.minutesRevision, generation: record.generation, template, scope, automatic: input.automatic === true, ...(visualRevision ? {visualRevision} : {}), mode: input.mode || 'model', modelVersion: input.modelVersion || 'default', modelRouting: input.modelRouting ?? '', snapshot, snapshotOffset, liveBaseHash, liveContext, liveIncremental, notes: record.notes, manifestHash,
    createdAt: new Date().toISOString(), attempts: 0 };
  record.jobs.push(job); emit(record, 'minutes.queued', { jobId: job.id }); return job;
}
export function validateMinutes(result, snapshot, context, {newEvidenceOnly=false,aggregate=false,aggregateParts=1,maxSections}={}) {
  requireThat(result&&typeof result==='object'&&!Array.isArray(result),'invalid_minutes',422);
  if(result.corrections!==undefined){
    requireThat(Array.isArray(result.corrections)&&result.corrections.length<=40,'invalid_minutes_corrections',422);
    const targets=new Set();
    for(const correction of result.corrections){
      requireThat(correction&&typeof correction.targetId==='string'&&!targets.has(correction.targetId)&&['pending','corrected','withdrawn'].includes(correction.status)&&typeof correction.text==='string'&&correction.text.trim()&&correction.text.length<=2000&&Array.isArray(correction.evidence)&&correction.evidence.length>0&&correction.evidence.length<=20&&correction.evidence.every(ref=>ref&&snapshot.some(s=>s.id===ref.segmentId&&s.revision===ref.revision)),'invalid_minutes_corrections',422);
      requireThat(context?.items?.some(item=>item.id===correction.targetId),'invalid_minutes_correction_target',422);
      targets.add(correction.targetId);
      requireThat(correction.evidence.some(ref=>snapshot.some(s=>s.id===ref.segmentId&&s.revision===ref.revision&&s.contextOnly!==true)),'minutes_correction_without_new_evidence',422);
    }
  }
  requireThat((!aggregate||!newEvidenceOnly)&&Number.isInteger(aggregateParts)&&aggregateParts>0&&(aggregate||aggregateParts===1),'invalid_minutes_validation_mode',422);
  const sources=new Map(snapshot.map(segment=>[`${segment.id}:${segment.revision}`,segment]));
  const cited=ref=>ref&&typeof ref.segmentId==='string'&&Number.isInteger(ref.revision)&&sources.has(`${ref.segmentId}:${ref.revision}`);
  const count=aggregate?Math.max(aggregateParts,sources.size):1, evidenceLimit=aggregate?Math.max(500,sources.size):500;
  requireThat(maxSections===undefined||(Number.isSafeInteger(maxSections)&&maxSections>0&&maxSections<=25650),'invalid_minutes_validation_mode',422);
  validateMinutesStructure(result || {}, snapshot, requireThat,{aggregate,aggregateParts});
  requireThat(result && typeof result.title === 'string' && result.title.trim() && result.title.length <= 300 && Array.isArray(result.sections) && result.sections.length <= (maxSections ?? 20*count), 'invalid_minutes_schema', 422);
  requireThat(result.sections.length > 0, 'empty_minutes', 422);
  for (const section of result.sections) {
    requireThat(typeof section.heading === 'string' && section.heading.length <= 200 && Array.isArray(section.items) && section.items.length <= 100, 'invalid_minutes_section', 422);
    for (const item of section.items) {
      requireThat(typeof item.text === 'string' && item.text.trim() && item.text.length < 8000 && Array.isArray(item.evidence) && item.evidence.length > 0, 'missing_evidence', 422);
      for (const ref of item.evidence) requireThat(cited(ref), 'unknown_evidence', 422);
    }
  }
  if (result.topics !== undefined) {
    requireThat(Array.isArray(result.topics) && result.topics.length <= 30*count, 'invalid_minutes_topics', 422);
    for (const topic of result.topics) requireThat(typeof topic.title === 'string' && topic.title.trim() && topic.title.length <= 200 && typeof topic.summary === 'string' && topic.summary.length <= 4000 && Array.isArray(topic.evidence) && topic.evidence.length > 0 && topic.evidence.length <= evidenceLimit && topic.evidence.every(ref => cited(ref)), 'invalid_minutes_topics', 422);
  }
  requireThat(!result.actions || (Array.isArray(result.actions) && result.actions.length <= 100*count && result.actions.every(a => typeof a.text === 'string' && a.text.trim() && a.text.length <= 8000 && (a.owner == null || (typeof a.owner === 'string' && a.owner.length <= 100)) && (a.due == null || (typeof a.due === 'string' && a.due.length <= 100))
    && Array.isArray(a.evidence) && a.evidence.length && a.evidence.every(ref => cited(ref)))), 'invalid_actions', 422);

  const validEvidence = evidence => Array.isArray(evidence) && evidence.length > 0 && evidence.length <= evidenceLimit && evidence.every(ref => ref && cited(ref));
  if (result.decisions !== undefined) requireThat(Array.isArray(result.decisions) && result.decisions.length <= 100*count && result.decisions.every(item => item && typeof item.text === 'string' && item.text.trim() && item.text.length <= 8000 && validEvidence(item.evidence)), 'invalid_minutes_decisions', 422);
  if (result.speakerSummaries !== undefined) {
    requireThat(Array.isArray(result.speakerSummaries) && result.speakerSummaries.length <= 20*count, 'invalid_speaker_summaries', 422);
    const identities = new Set();
    for (const summary of result.speakerSummaries) {
      requireThat(summary && typeof summary === 'object', 'invalid_speaker_summaries', 422);
      const key = summary.speakerId || `label:${summary.speaker}`;
      requireThat((summary.speakerId == null || typeof summary.speakerId === 'string') && typeof summary.speaker === 'string' && summary.speaker.trim() && summary.speaker.length <= 80 && typeof summary.summary === 'string' && summary.summary.trim() && summary.summary.length <= 8000 && !identities.has(key) && validEvidence(summary.evidence), 'invalid_speaker_summaries', 422);
      requireThat(summary.evidence.every(ref => (sources.get(`${ref.segmentId}:${ref.revision}`)?.speaker === summary.speaker && (summary.speakerId ? sources.get(`${ref.segmentId}:${ref.revision}`).speakerId === summary.speakerId : !sources.get(`${ref.segmentId}:${ref.revision}`).speakerId))), 'speaker_evidence_mismatch', 422);
      identities.add(key);
    }
  }
  if(newEvidenceOnly){
    const fresh=new Set(snapshot.filter(segment=>segment.contextOnly!==true).map(segment=>`${segment.id}:${segment.revision}`));
    const facts=[...result.sections.flatMap(section=>section.items),...(result.actions || []),...(result.decisions || []),...(result.currentDiscussion || []),...(result.highlights || []),...(result.visuals || []).flatMap(visual=>visual.entries)];
    requireThat(facts.every(item=>item.id===undefined&&item.correctionOf===undefined&&item.stateThroughMs===undefined&&item.relatedTo===undefined),'invalid_minutes_item_identity',422);
    const items=[...facts,...(result.terms || []),...(result.topics || []),...(result.speakerSummaries || []),...(result.tables || []).flatMap(table=>table.rows)];
    if(snapshot.some(segment=>segment.contextOnly===true))requireThat(items.every(item=>item.evidence.some(ref=>fresh.has(`${ref.segmentId}:${ref.revision}`))),'minutes_without_new_evidence',422);
  }
  return result;
}
export function commitMinutes(record, jobId, result, fence) {
  const job = record.jobs.find(j => j.id === jobId);
  requireThat(job && !record.deleted && job.generation === record.generation && job.fence === fence, 'stale_job', 410);
  const windows=job.manifest?.windows.length||1;
  validateMinutes(result, job.snapshot, job.liveContext,{newEvidenceOnly:true,maxSections:windows>1?50*(windows+1):undefined});
  const usageRecorded=result.usageRecorded;result={...result};delete result.usageRecorded;
  job.runtime = result.runtime || job.runtime;
  const transcriptChanged = job.scope === 'live' ? (job.liveIncremental && !liveBaseline(record)) || !transcriptSnapshotMatches(record,job.snapshot) : job.transcriptRevision !== record.transcriptRevision;
  if ((job.scope === 'live' && record.liveMinutes?.transcriptRevision > job.transcriptRevision) || (job.scope === 'live' && job.liveBaseHash && job.liveBaseHash !== digest(JSON.stringify(record.liveMinutes || null))) || transcriptChanged || job.notesRevision !== record.notesRevision || job.baseMinutesRevision !== record.minutesRevision) {
    job.status = 'stale'; delete job.preview; delete job.partialMinutes; job.snapshot = []; emit(record, 'minutes.stale', { jobId }); return;
  }
  if (job.scope === 'live') {
    const baseline = liveBaseline(record);
    const merged = mergeLiveMinutes(baseline?.template === job.template ? baseline : null, result, job.snapshot);
    validateMinutes(merged, merged.evidenceSnapshot,undefined,{aggregate:true,maxSections:Math.min(25650,(baseline?.sections.length||0)+result.sections.length+1)});
    record.liveMinutes = { ...merged, ...(job.visualRevision ? {visualRevision:job.visualRevision} : {}), ...(result.screenshotInput ? {screenshotInput:result.screenshotInput} : {}), notesRevision: job.notesRevision, template: job.template, transcriptRevision: job.transcriptRevision, generatedAt: new Date().toISOString() };
    job.status = 'completed'; job.snapshot = []; delete job.preview; delete job.partialMinutes;
    if(!usageRecorded)record.usage.llmTokens += Number.isSafeInteger(result.usageTokens) && result.usageTokens >= 0 ? result.usageTokens : 0;
    if(job.mode==='model')autoNameRecord(record,record.liveMinutes.title);
    emit(record, 'minutes.live', { transcriptRevision: job.transcriptRevision }); return;
  }
  if (record.minutes) record.minutesHistory = [...(record.minutesHistory || []), record.minutes].slice(-10);
  record.minutesRevision++;
  record.minutes = { ...result, ...(job.visualRevision ? {visualRevision:job.visualRevision} : {}), actions: result.actions || [], revision: record.minutesRevision, transcriptRevision: job.transcriptRevision, notesRevision: job.notesRevision, manifestHash: job.manifestHash,
    evidenceSnapshot: job.snapshot, edited: false, generatedAt: new Date().toISOString() };
  delete record.minutes.attributionBaseRevision;
  if(job.mode==='model')autoNameRecord(record,result.title);
  job.status = 'completed'; job.snapshot = []; delete job.preview; delete job.partialMinutes; if(!usageRecorded)record.usage.llmTokens += Number.isSafeInteger(result.usageTokens) && result.usageTokens >= 0 ? result.usageTokens : 0;
  emit(record, 'minutes.committed', { revision: record.minutesRevision });
}
// Meeting time follows the shared source timeline; parallel track usage is separate.
export function recordingDurationMs(record) {
  const offsets = new Map(record.sources.map(source => [source.id, source.timelineOffsetMs || 0]));
  let duration = 0;
  for (const chunk of record.chunks) {
    if (offsets.has(chunk.sourceId)) { const end=offsets.get(chunk.sourceId)+(chunk.sampleOffset+chunk.sampleCount)/16; if(Number.isFinite(end)&&end>=0)duration=Math.max(duration,end); }
  }
  return duration;
}
export const publicTranscription = record => record.sources.some(source => source.asr?.state === 'failed') && ['queued', 'processing'].includes(record.transcription) ? 'blocked' : record.transcription;

export const publicSources = sources => sources.map(({asr,...source})=>({...source,...(asr ? {asr:{state:asr.state,error:asr.error,retryable:asr.retryable,retryAt:asr.retryAt,transportCode:asr.transportCode,identityWarning:asr.identityWarning,previewError:asr.previewError,preview:asr.preview,translation:asr.translation ? {text:asr.translation.text,sourceText:asr.translation.sourceText,target:asr.translation.target,startMs:asr.translation.startMs,updatedAt:asr.translation.updatedAt,error:asr.translation.error,errorText:asr.translation.errorText} : undefined,runtime:asr.runtime}} : {})}));

export function audioSummary(record) {
  const index=audioChunkIndex(record);
  return {durationMs:recordingDurationMs(record),pendingChunks:record.chunks.filter(chunk=>chunk.state!=='done').length,audio:record.sources.map(source=>receipt(record,source,index))};
}

export const privateJobFields = ['snapshot','notes','fence','windowCache','manifest','usageCalls','liveBaseHash','liveContext','liveIncremental'];
export const publicJobs = jobs => jobs.map(job => Object.fromEntries(Object.entries(job).filter(([key]) => !privateJobFields.includes(key))));

export function publicRecord(record) {
  const { owner, events, chunks, shares, jobs, minutesHistory, learning, waveforms, workAt, audioBackup, ...rest } = record;
  const errorCodes = [...new Set([...record.sources.filter(source => source.asr?.state === 'failed').map(source => source.asr.error), ...chunks.filter(chunk => chunk.state !== 'done').map(chunk => chunk.error)].filter(Boolean))].sort();
  const transcriptionIssue = errorCodes.length ? {code: errorCodes[0], identity: digest(JSON.stringify([record.generation, record.transcriptionRetryVersion || 0, errorCodes]))} : undefined;
  return { ...rest, ...(audioBackup?{audioBackup:{status:audioBackup.status,error:audioBackup.error||undefined,savedAt:audioBackup.savedAt}}:{}), ...(transcriptionIssue ? {transcriptionIssue} : {}), durationMs: recordingDurationMs(record),
    transcription: publicTranscription(record), ...(learning ? {learning:publicLearning(record)} : {}), segments: record.segments.map(({translationFence,translationLease,translationPending,...segment})=>segment), sources: publicSources(record.sources), audio: record.sources.map(s => receipt(record, s)),
    pendingChunks: chunks.filter(c => c.state !== 'done').length,
    minuteVersions: [...(minutesHistory || []), ...(record.minutes ? [record.minutes] : [])].map(m => ({ revision: m.revision, transcriptRevision: m.transcriptRevision, edited: m.edited })),
    jobs: publicJobs(jobs) };
}

// Temporary audio is still needed after ASR when direct-audio minutes are pending.
export function needsMinutesAudio(record) {
  return Boolean(record.realtimeAudioConsent && (record.jobs.some(job => job.mode === 'model' && ['queued', 'running'].includes(job.status)) || (record.autoMinutes?.enabled && !record.minutes?.edited && record.minutes?.transcriptRevision !== record.transcriptRevision)));
}


// A failed or still-processing chunk must remain available for retry until retention expires.
export function audioPurgeReady(record) {
  return !record.audioPurged && (!record.audioBackup||['saved','skipped'].includes(record.audioBackup.status)) && !record.retainAudio && record.capture === 'completed'
    && !(record.voiceMatch?.expiresAt>Date.now()&&['queued','running'].includes(record.voiceMatch.status))
    && record.chunks.every(chunk => chunk.state === 'done') && !needsMinutesAudio(record);
}
