import { groundSpeakerSummaries, orderMinutesTimelines } from '../../../packages/records/src/minutes-quality.mjs';
import { requireThat, validateMinutes } from '../../../packages/records/src/record.mjs';
import { normalizeMinutesOutput } from './minutes-prompts.mjs';

export const MAX_AUDIO_SAMPLES = 16000 * 300;

export function referencedChunks(record, refs, limitError = 'audio_minutes_window_limit') {
  const sources = new Map(record.sources.map(source => [source.id, source]));
  const ranges = new Map();
  for (const ref of refs) {
    requireThat(ref.endMs - ref.startMs <= MAX_AUDIO_SAMPLES / 16, limitError, 422);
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

// Validate against the full frozen snapshot even when synthesis used compact excerpts.
export function validateAudioMinutes(result, job) {
  const validationSnapshot = job.validationSnapshot || job.snapshot || [];
  normalizeMinutesOutput(result);
  groundSpeakerSummaries(result,validationSnapshot);
  orderMinutesTimelines(result,validationSnapshot);
  validateMinutes(result,validationSnapshot,job.liveContext,{newEvidenceOnly:true});
}
