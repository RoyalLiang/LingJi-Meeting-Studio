import { api, ApiError, uploadAudio } from '../api';
import { makeChunk } from '../audio/queue';
import type { RecordDetail, Source } from '../model';
import { acknowledgeLiveAudio, pullLiveAudio, type LiveFrame } from './mobile';
import { unpackMobilePcm, WAV_PCM_LIMIT } from './mobile-pcm';
import { encodeBytes, type Vault } from './vault';

export async function claimRecording(vault: Vault, id: string, signal: AbortSignal, finish = false, inspect = false) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(vault.id + ':' + id));
  const { state } = await api<{ state: 'owned' | 'busy' | 'complete' }>('/private-sync/import-claim', 'POST',
    { vault: vault.id, item: encodeBytes(new Uint8Array(digest)), finish, inspect }, signal);
  if (!['owned','busy','complete'].includes(state)) throw new Error('无法确认录音接收设备');
  return state;
}

// Old whole-file imports can outlive one lease. Check at the durable queue
// boundary, including the first chunk after the tab resumes from sleep.
export function importGuard(vault: Vault, id: string, signal: AbortSignal, acquiredAt: number) {
  return async (beforeSeal = false) => {
    signal.throwIfAborted();
    const now = Date.now();
    if (!beforeSeal && now >= acquiredAt && now - acquiredAt < 120_000) return;
    const state = await claimRecording(vault, id, signal);
    if (state !== 'owned') throw new Error('录音已由其他设备接收');
    acquiredAt = now;
  };
}

export function createMobileAudioReceiver(vault: Vault, signal: AbortSignal, claims = false) {
  const leases = new Map<string, { state: string; until: number }>();
  const records = new Map<string, RecordDetail>();
  const incomplete = new Map<string, { next: number; until: number }>();
  return async (frame: LiveFrame, callSignal?: AbortSignal): Promise<{ next: number; done: boolean; stored?: true } | 'deleted' | null> => {
    const opSignal = callSignal ?? signal;
    opSignal.throwIfAborted();
    if (frame.kind === 'received') return null;
    const gap = incomplete.get(frame.id);
    if (gap && frame.sequence > gap.next && gap.until > Date.now()) return null;
    // A page may contain many frames past the same hole. Inspect once, but
    // always let a missing frame or an earlier retransmission through.
    const waitForPrefix = async (next: number) => {
      if (claims && await claimRecording(vault, frame.id, opSignal, false, true) === 'complete') return 'deleted' as const;
      incomplete.set(frame.id, { next, until: Date.now() + 5000 });
      if (incomplete.size > 64) incomplete.delete(incomplete.keys().next().value!);
      return null;
    };
    async function acquire() {
      let lease = leases.get(frame.id);
      if (!lease || lease.until <= Date.now()) {
        const state = await claimRecording(vault, frame.id, opSignal);
        lease = { state, until: Date.now() + (state === 'busy' ? 15000 : 120000) };
        leases.set(frame.id, lease);
        if (leases.size > 64) leases.delete(leases.keys().next().value!);
      }
      return lease.state;
    }
    let record = records.get(frame.id);
    const cachedSource = record?.sources.find(source => source.kind === 'import');
    if (claims && cachedSource && frame.sequence > cachedSource.watermark + 1) {
      // Another receiver may have filled the gap. Refresh the local watermark
      // before considering a lease extension, even with a cached recording.
      records.delete(frame.id);
      record = undefined;
    }
    const ensurePrefix = !record && frame.sequence !== 0;
    if (claims && !ensurePrefix) {
      const state = await acquire();
      if (state !== 'owned') return state === 'complete' ? 'deleted' : null;
    }
    if (!record) {
      try {
        record = await api<RecordDetail>('/private-sync/recording', 'POST', {
          vault: vault.id, id: frame.id, title: frame.title, live: true, existingOnly: frame.sequence !== 0,
          recordedAt: frame.kind === 'pcm' && frame.sequence === 0 ? frame.recordedAt : undefined,
        }, opSignal);
      } catch (failure) {
        if (!(failure instanceof ApiError) || failure.code !== 'sync_recording_prefix_unavailable') throw failure;
        return waitForPrefix(0);
      }
      if (claims && ensurePrefix && !record.deleted) {
        const source = record.sources.find((entry: Source) => entry.kind === 'import');
        if (!source || frame.sequence > source.watermark + 1) {
          return waitForPrefix(source ? source.watermark + 1 : 0);
        }
        if (frame.kind === 'finish' && frame.sequence !== source.watermark + 1) return null;
        const state = await acquire();
        if (state !== 'owned') return state === 'complete' ? 'deleted' : null;
      }
      incomplete.delete(frame.id);
      if (!record.deleted) {
        records.set(frame.id, record);
        if (records.size > 8) records.delete(records.keys().next().value!);
      }
    }
    if (record.deleted) return 'deleted';
    const source = record.sources.find((entry: Source) => entry.kind === 'import');
    if (!source) throw new Error('手机录音音源不可用');
    if (record.capture === 'sealed' || record.capture === 'completed') {
      const done = frame.kind === 'finish';
      if (done) records.delete(frame.id);
      const durable = done
        ? source.lastSequence === frame.sequence - 1 && source.watermark === source.lastSequence
        : source.watermark >= frame.sequence;
      if (claims && durable && done) await claimRecording(vault, frame.id, opSignal, true);
      return durable ? { next: source.watermark + 1, done } : null;
    }
    if (frame.sequence > source.watermark + 1 || (frame.kind === 'finish' && frame.sequence !== source.watermark + 1)) return null;
    if (frame.kind === 'pcm' && frame.sequence <= source.watermark) {
      return { next: source.watermark + 1, done: false };
    }
    if (frame.kind === 'finish') {
      if (claims) {
        const state = await claimRecording(vault, frame.id, opSignal);
        if (state !== 'owned') {
          leases.delete(frame.id);
          records.delete(frame.id);
          return state === 'complete' ? 'deleted' : null;
        }
      }
      await api('/records/' + record.id + '/seal', 'POST', {
        sources: [{ sourceId: source.id, sessionId: source.sessionId, epoch: source.epoch, lastSequence: frame.sequence - 1 }],
      }, opSignal);
      records.delete(frame.id);
      if (claims) await claimRecording(vault, frame.id, opSignal, true);
      record.capture = 'sealed';
      source.lastSequence = frame.sequence - 1;
      return { next: frame.sequence, done: true, stored: true };
    }
    const pcm = await unpackMobilePcm(frame.pcm);
    try {
      if (frame.offset * 2 + pcm.byteLength > WAV_PCM_LIMIT) throw new Error('录音超过支持的时长');
      const chunk = await makeChunk(source.id, source.epoch, frame.sequence, frame.offset, pcm.buffer, source.sessionId);
      const receipt = await uploadAudio<{ durable: boolean; watermark: number }>(`/records/${record.id}/audio`, chunk, opSignal);
      if (!receipt.durable || receipt.watermark < frame.sequence) throw new Error('桌面录音持久化回执无效');
      source.watermark = receipt.watermark;
      return { next: receipt.watermark + 1, done: false, stored: true };
    } finally {
      pcm.fill(0);
    }
  };
}

export async function receiveLiveAudio(
  vault: Vault, root: Uint8Array<ArrayBuffer>, signal: AbortSignal, changed: () => void, v2 = false, receive = createMobileAudioReceiver(vault, signal), claimAware = false
) {
  return pullLiveAudio(vault, root, 'desktop', signal, async frame => {
    const receipt = await receive(frame);
    if (receipt === 'deleted') return true;
    if (!receipt) return false;
    if (receipt.done) {
      changed();
      if (v2) await acknowledgeLiveAudio(vault, root, frame.id, frame.title, true);
    }
    if (frame.kind === 'pcm' && frame.sequence === 0) {
      changed();
      await acknowledgeLiveAudio(vault, root, frame.id, frame.title);
    }
    return true;
  }, v2, claimAware);
}
