import { waveHeader } from './audio-wav.mjs';
import {minutesReasoningEffort} from './minutes-reasoning.mjs';
import { withMinutesVocabulary } from './minutes-vocabulary.mjs';
import { groundSpeakerSummaries, orderMinutesTimelines } from '../../../packages/records/src/minutes-quality.mjs';
import { minutesTimeoutMs } from './minutes-deadline.mjs';
import { normalizeConfig, configured } from './config.mjs';
import { completeModelJson } from './llm.mjs';
import { minutesInstructions, minutesSchema, normalizeMinutesOutput } from './minutes-prompts.mjs';
import { requireThat, validateMinutes } from '../../../packages/records/src/record.mjs';

const MAX_SAMPLES = 16000 * 300;
export const doubaoAudioConfigured = config => Boolean(config.LLM_PROTOCOL === 'responses' && config.LLM_API_URL && config.LLM_MODEL && configured(config.LLM_API_KEY));
export function pcmWave(bytes) {
  return Buffer.concat([waveHeader(bytes.length), bytes]);
}

function referencedChunks(record, refs) {
  const sources = new Map(record.sources.map(source => [source.id, source]));
  const ranges = new Map();
  for (const ref of refs) {
    requireThat(ref.endMs - ref.startMs <= MAX_SAMPLES / 16, 'audio_minutes_window_limit', 422);
    if (!ranges.has(ref.sourceId)) ranges.set(ref.sourceId, []);
    ranges.get(ref.sourceId).push([ref.startMs, ref.endMs]);
  }
  for (const intervals of ranges.values()) {
    intervals.sort((a, b) => a[0] - b[0]);
    let end = -Infinity;
    for (const range of intervals) range[1] = end = Math.max(end, range[1]);
  }
  return record.chunks.filter(chunk => {
    const source = sources.get(chunk.sourceId), intervals = ranges.get(chunk.sourceId);
    if (chunk.expired || !source || chunk.epoch !== source.epoch || chunk.sequence > source.watermark || !intervals) return false;
    const start = (source.timelineOffsetMs || 0) + chunk.sampleOffset / 16;
    const end = start + chunk.sampleCount / 16;
    let left = 0, right = intervals.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (intervals[mid][0] < end) left = mid + 1;
      else right = mid;
    }
    return left > 0 && intervals[left - 1][1] > start;
  });
}

// Keep short pauses, split long unselected gaps into timestamped clips.
async function audioClips(repo, record, chunks, signal) {
  const groups = new Map();
  for (const chunk of chunks) {
    const key = JSON.stringify([chunk.sourceId, chunk.epoch]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(chunk);
  }
  const clips = [], spans = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.sampleOffset - b.sampleOffset);
    let end = -Infinity;
    for (const chunk of group) {
      if (chunk.sampleOffset - end > 16000) spans.push([]);
      spans.at(-1).push(chunk);
      end = Math.max(end, chunk.sampleOffset + chunk.sampleCount);
    }
  }
  requireThat(spans.length <= 128, 'audio_minutes_window_limit', 422);
  let samples = 0;
  for (const group of spans) {
    const base = record.sources.find(source => source.id === group[0].sourceId)?.timelineOffsetMs || 0;
    const sourceTime = chunk => base + chunk.sampleOffset / 16;
    const start = group[0].sampleOffset, end = group.reduce((maximum, chunk) => Math.max(maximum, chunk.sampleOffset + chunk.sampleCount), start);
    samples += end - start;
    requireThat(end > start && samples <= MAX_SAMPLES, 'audio_minutes_window_limit', 422);
    const wave = Buffer.alloc(44 + (end - start) * 2);
    const bytes = wave.subarray(44);
    waveHeader(bytes.length).copy(wave);
    const mapping = [];
    for (let at = 0; at < group.length; at += 4) {
      signal?.throwIfAborted();
      const batch = group.slice(at, at + 4);
      const parts = await Promise.all(batch.map(chunk => repo.readAudio(chunk.object)));
      for (const [index, chunk] of batch.entries()) {
        const pcm = parts[index];
        requireThat(pcm.length === chunk.sampleCount * 2, 'audio_minutes_invalid_pcm', 422);
        pcm.copy(bytes, (chunk.sampleOffset - start) * 2);
        mapping.push({ chunkKey: chunk.key, sourceId: chunk.sourceId, epoch: chunk.epoch, sequence: chunk.sequence, startMs: sourceTime(chunk), endMs: sourceTime(chunk) + chunk.sampleCount / 16 });
      }
    }
    const clipId = `audio-${clips.length + 1}`;
    clips.push({ clipId, sourceId: group[0].sourceId, epoch: group[0].epoch, startMs: sourceTime(group[0]), endMs: sourceTime(group[0]) + (end - start) / 16, chunks: mapping, audio: { type: 'input_audio', audio_url: `data:audio/wav;base64,${wave.toString('base64')}` } });
  }
  return clips;
}

export async function generateDoubaoAudioMinutes(repo, recordId, job, input, options = {}) {
  const config = normalizeConfig(input);
  if (job.modelVersion && job.modelVersion !== 'default') config.LLM_MODEL = job.modelVersion.replace(/^doubao-audio(?:-only)?:/, '');
  requireThat(doubaoAudioConfigured(config), 'doubao_audio_not_configured', 503);
  const record = await repo.get(recordId);
  requireThat(record && !record.deleted && record.generation === job.generation, 'stale_job', 410);
  requireThat(record.realtimeAudioConsent, 'realtime_audio_consent_required', 403);
  const refs = job.snapshot || [];
  const chunks = job.stage === 'synthesis' ? [] : referencedChunks(record, refs);
  requireThat(job.stage === 'synthesis' || chunks.length > 0, 'audio_minutes_audio_unavailable', 409);
  const clips = await audioClips(repo, record, chunks, options.signal);
  const data = await withMinutesVocabulary({ transcript: refs, audio: clips.map(({ audio: _audio, ...mapping }) => mapping), notes: job.notes, context: job.liveContext, summaries: job.summaries, scope: job.scope, template: job.template, stage: job.stage, omittedEvidence:job.omittedEvidence },job);
  const result = await completeModelJson([
    { role: 'system', content: minutesInstructions(job,true) },
    { role: 'user', content: [...clips.flatMap(clip => [{ type: 'input_text', text: `音频 ${clip.clipId}，对应时间及来源见下方 audio 映射。` }, clip.audio]), { type: 'input_text', text: JSON.stringify(data) }] },
  ], config, { ...options, jsonSchema:minutesSchema, reasoningEffort:minutesReasoningEffort(job,config), timeoutMs: minutesTimeoutMs(job) });
  const validationSnapshot=job.validationSnapshot || refs;
  normalizeMinutesOutput(result);
  groundSpeakerSummaries(result,validationSnapshot);
  orderMinutesTimelines(result,validationSnapshot);
  validateMinutes(result,validationSnapshot,job.liveContext,{newEvidenceOnly:true});
  result.audioEvidence = clips.flatMap(clip => clip.chunks.map(chunk => ({ clipId: clip.clipId, ...chunk })));
  result.runtime = { ...result.runtime, inputMode: config.MINUTES_MODE, model: config.LLM_MODEL };
  return result;
}

export async function testDoubaoAudio(input) {
  const config = normalizeConfig(input);
  requireThat(doubaoAudioConfigured(config), 'doubao_audio_not_configured', 503);
  return completeModelJson([{ role: 'user', content: [
    { type: 'input_audio', audio_url: `data:audio/wav;base64,${pcmWave(Buffer.alloc(16000)).toString('base64')}` },
    { type: 'input_text', text: '这是合成静音连接测试。仅输出 JSON {"ok":true}，不要编造会议内容。' },
  ] }], config);
}
