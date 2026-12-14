import { api, ApiError, uploadAudio } from '../api';
import { makeChunk } from '../audio/queue';
import type { RecordDetail, Source } from '../model';
import { acknowledgeLiveAudio, pendingSealIntents, pullLiveAudio, saveSealIntent, type LiveFrame } from './mobile';
import { unpackMobilePcm, WAV_PCM_LIMIT } from './mobile-pcm';
import { encodeBytes, type Vault } from './vault';

export async function claimRecording(vault: Vault, id: string, signal: AbortSignal, mode: 'claim' | 'inspect' | 'prepare' | 'finish' | 'release' = 'claim') {
  const finish = mode === 'finish', inspect = mode === 'inspect';
  const started = Date.now();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(vault.id + ':' + id));
  const { state, prepared, released } = await api<{ state: 'owned' | 'busy' | 'complete'; prepared?: boolean; released?: boolean }>('/private-sync/import-claim', 'POST',
    { vault: vault.id, item: encodeBytes(new Uint8Array(digest)), finish, inspect, ...(mode === 'prepare' && {prepare:true}), ...(mode === 'release' && {release:true}) }, signal);
  if (!['owned','busy','complete'].includes(state)) throw new Error('无法确认录音接收设备');
  // A suspended browser may deliver an old 'owned' response after another
  // desktop acquired the lease. Never use it to enqueue or seal audio.
  const received = Date.now();
  if (!finish && state === 'owned' && (received < started || received - started >= 120_000)) {
    throw new Error('接收确认超时，请重新同步录音');
  }
  if (mode === 'release' && state === 'owned' && !released) throw new Error('请升级同步服务以释放接收任务');
  if (mode === 'prepare' && state === 'owned' && prepared !== true) {
    throw new Error('请先升级同步服务，录音将保留在本机');
  }
  return state;
}

// Old whole-file imports can outlive one lease. Check at the durable queue
// boundary, including the first chunk after the tab resumes from sleep.
export function importGuard(vault: Vault, id: string, signal: AbortSignal, acquiredAt: number) {
  return async (beforeSeal = false) => {
    signal.throwIfAborted();
    const now = Date.now();
    if (!beforeSeal && now >= acquiredAt && now - acquiredAt < 120_000) return;
    const state = await claimRecording(vault, id, signal, beforeSeal ? 'prepare' : 'claim');
    if (state !== 'owned') throw new Error('录音已由其他设备接收');
    acquiredAt = now;
  };
}

async function confirmSeal(vault: Vault, id: string, signal: AbortSignal) {
  if (await claimRecording(vault, id, signal, 'finish') !== 'owned') throw new Error('录音接收归属已变更');
  await saveSealIntent(vault, id);
}

const sealing = new Set<string>();

// A crash can precede the prepare request itself. The normal receiver requires
// an existing durable prefix, current ownership and a reservation before sealing.
export async function recoverMobileSeals(vault: Vault, signal: AbortSignal, retryAfter = new Map<string, number>()) {
  const intents = await pendingSealIntents(vault);
  // Keep the retry delay local to this unlocked session. A busy desktop or
  // incomplete prefix must not throttle recovery of other recordings.
  const now = Date.now(), delay = 300_000;
  for (const [id, until] of retryAfter) {
    if (until <= now || until > now + delay) retryAfter.delete(id);
  }
  if (!intents.length) return;
  const receive = createMobileAudioReceiver(vault, signal, true, true);
  let firstFailure: unknown;
  for (const {id, sequence} of intents) {
    signal.throwIfAborted();
    if (retryAfter.has(id) || sealing.has(vault.id + ':' + id)) continue;
    try {
      const state = await claimRecording(vault, id, signal, 'inspect');
      if (state === 'complete') {
        await saveSealIntent(vault, id);
        continue;
      }
      const result = await receive({id, title:'手机录音', kind:'finish', sequence});
      if (result === null) retryAfter.set(id, Date.now() + delay);
      if (result === 'deleted') {
        await claimRecording(vault, id, signal, 'release');
        await saveSealIntent(vault, id);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ApiError && (error.status === 401 || error.status === 429 || error.status >= 500)) throw error;
      firstFailure ??= error;
    }
  }
  if (firstFailure) throw firstFailure;
}

export function createMobileAudioReceiver(vault: Vault, signal: AbortSignal, claims = false, recovering = false) {
  const leases = new Map<string, { state: string; since: number; until: number }>();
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
      if (claims && await claimRecording(vault, frame.id, opSignal, 'inspect') === 'complete') return 'deleted' as const;
      incomplete.set(frame.id, { next, until: Date.now() + 5000 });
      if (incomplete.size > 64) incomplete.delete(incomplete.keys().next().value!);
      return null;
    };
    async function acquire() {
      let lease = leases.get(frame.id);
      const since = Date.now();
      if (!lease || since < lease.since || lease.until <= since) {
        const state = await claimRecording(vault, frame.id, opSignal);
        lease = { state, since, until: since + (state === 'busy' ? 15000 : 120000) };
        if (Date.now() < since || Date.now() >= lease.until) return 'busy';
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
        // Only a persisted final intent proves that this device once had the
        // whole prefix. A suffix arriving out of order must still wait for it.
        if (recovering) return 'deleted';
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
      if (claims && durable && done) await confirmSeal(vault, frame.id, opSignal);
      return durable ? { next: source.watermark + 1, done } : null;
    }
    if (frame.sequence > source.watermark + 1 || (frame.kind === 'finish' && frame.sequence !== source.watermark + 1)) return null;
    if (frame.kind === 'pcm' && frame.sequence <= source.watermark) {
      return { next: source.watermark + 1, done: false };
    }
    if (frame.kind === 'finish') {
      const key = vault.id + ':' + frame.id;
      if (sealing.has(key)) return null;
      sealing.add(key);
      try {
        if (claims) {
          await saveSealIntent(vault, frame.id, frame.sequence);
          const state = await claimRecording(vault, frame.id, opSignal, 'prepare');
          if (state !== 'owned') {
            leases.delete(frame.id);
            records.delete(frame.id);
            await saveSealIntent(vault, frame.id);
            return state === 'complete' ? 'deleted' : null;
          }
        }
        await api('/records/' + record.id + '/seal', 'POST', {
          sources: [{ sourceId: source.id, sessionId: source.sessionId, epoch: source.epoch, lastSequence: frame.sequence - 1 }],
        }, opSignal);
        if (claims) await confirmSeal(vault, frame.id, opSignal);
        return { next: frame.sequence, done: true, stored: true };
      } finally {
        // The seal may have committed even if its HTTP response was lost.
        records.delete(frame.id);
        sealing.delete(key);
      }
    }
    const pcm = await unpackMobilePcm(frame.pcm);
    try {
      if (frame.offset * 2 + pcm.byteLength > WAV_PCM_LIMIT) throw new Error('录音超过支持的时长');
      const chunk = await makeChunk(source.id, source.epoch, frame.sequence, frame.offset, pcm.buffer, source.sessionId);
      // The local record request or decoding can span a whole suspend/resume.
      if (claims) {
        const state = await acquire();
        if (state !== 'owned') {
          records.delete(frame.id);
          return state === 'complete' ? 'deleted' : null;
        }
      }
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
