import { appendRecordingFrames, type MobileRecording } from './mobile-library';
import { queueLiveFrames } from './mobile';
import { packLocalMobilePcm, packMobilePcm, type PackedLocalMobilePcm, type PackedMobilePcm } from './mobile-pcm';
import { derivePurposeKey, type Vault } from './vault';

function sameSamples(previous: Uint8Array | undefined, current: Uint8Array) {
  if (!previous || previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) if (previous[i] !== current[i]) return false;
  return true;
}

// One writer per capture. No root material or keys are shared across vault sessions.
export function phoneWriter(vault: Vault, legacy: boolean, hold: boolean, ios: boolean, localOnly = false) {
  let localKey: CryptoKey | undefined, liveKey: CryptoKey | undefined;
  return async (root: Uint8Array<ArrayBuffer>, entry: MobileRecording, sequence: number, offset: number, frames: Uint8Array<ArrayBuffer>[]) => {
    if (!frames.length || frames.length > 8) throw new Error('录音批次无效');
    localKey ??= await derivePurposeKey(root, vault, 'phone-pcm/2');
    if (!localOnly) liveKey ??= await derivePurposeKey(root, vault, legacy ? 'mobile-live-audio/1' : 'mobile-live-audio/2');
    const wire: PackedMobilePcm[] = [], local: PackedLocalMobilePcm[] = [];
    try {
      // Only one bounded batch (at most eight seconds) is in flight. Wait
      // for every packer on failure so cleanup never races outstanding reads.
      const deltaOnly = !ios && (legacy || localOnly);
      const packed = await Promise.allSettled(frames.map(async (bytes, i) => {
        if (sameSamples(frames[i - 1], bytes)) return;
        const pcm: PackedMobilePcm = deltaOnly ? { codec: 'pcm', length: bytes.length, bytes } : await packMobilePcm(bytes);
        wire[i] = pcm;
        local[i] = deltaOnly ? await packLocalMobilePcm(bytes, pcm).catch(() => pcm) : pcm;
      }));
      for (const [i, result] of packed.entries()) {
        if (result.status === 'rejected') throw result.reason;
        // Consecutive identical frames share compression, never a nonce.
        if (!wire[i]) {
          wire[i] = wire[i - 1];
          local[i] = local[i - 1];
        }
      }
      const localReady = appendRecordingFrames(vault, root, entry, sequence, local, offset, localKey);
      if (localOnly) { await localReady; return; }
      const liveReady = queueLiveFrames(vault, root, entry.id, entry.title, wire.map((pcm, i) => {
        const start = offset;
        offset += pcm.length / 2;
        // The legacy envelope takes raw PCM. Avoid inflating a packet we
        // just compressed for local playback while the original still exists.
        const payload: PackedMobilePcm = legacy ? {codec:'pcm', length:pcm.length, bytes:frames[i]} : pcm;
        return { kind: 'pcm', sequence: sequence + i, offset: start, pcm:payload, recordedAt: sequence + i === 0 ? entry.at : undefined };
      }), legacy, hold, liveKey, localReady);
      // Both errors are observed immediately. Do not release the root or
      // wipe the packed buffers while either side is still encrypting.
      const [playback, live] = await Promise.allSettled([localReady, liveReady]);
      if (playback.status === 'rejected') throw playback.reason;
      if (live.status === 'rejected') throw live.reason;
    } finally {
      for (const [i, pcm] of wire.entries()) {
        if (!pcm || pcm === wire[i - 1]) continue;
        if (pcm.bytes !== frames[i]) pcm.bytes.fill(0);
        if (local[i]?.bytes !== pcm.bytes) local[i]?.bytes.fill(0);
      }
    }
  };
}
