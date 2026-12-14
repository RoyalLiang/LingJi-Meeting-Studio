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
export function phoneWriter(vault: Vault, legacy: boolean, hold: boolean, ios: boolean) {
  let localKey: CryptoKey | undefined, liveKey: CryptoKey | undefined;
  let nextTrial = 0;
  return async (root: Uint8Array<ArrayBuffer>, entry: MobileRecording, sequence: number, offset: number, frames: Uint8Array<ArrayBuffer>[]) => {
    if (!frames.length || frames.length > 8) throw new Error('录音批次无效');
    localKey ??= await derivePurposeKey(root, vault, 'phone-pcm/2');
    liveKey ??= await derivePurposeKey(root, vault, legacy ? 'mobile-live-audio/1' : 'mobile-live-audio/2');
    const wire: PackedMobilePcm[] = [], local: PackedLocalMobilePcm[] = [];
    try {
      for (const bytes of frames) {
        // Identical neighbouring samples (notably digital silence) can share
        // compression work within one batch. Encryption stays per frame.
        const previous = wire.length - 1;
        if (sameSamples(frames[previous], bytes)) {
          wire.push(wire[previous]);
          local.push(local[previous]);
          continue;
        }
        const pcm = await packMobilePcm(bytes);
        const index = sequence + wire.length;
        wire.push(pcm);
        let saved: PackedLocalMobilePcm = pcm;
        if (!ios && index >= nextTrial && pcm.bytes.length >= 256) {
          saved = await packLocalMobilePcm(bytes, pcm).catch(() => pcm);
          if (saved === pcm) nextTrial = index + 16;
        }
        local.push(saved);
      }
      await appendRecordingFrames(vault, root, entry, sequence, local, offset, localKey);
      await queueLiveFrames(vault, root, entry.id, entry.title, wire.map((pcm, i) => {
        const start = offset;
        offset += pcm.length / 2;
        // The legacy envelope takes raw PCM. Avoid inflating a packet we
        // just compressed for local playback while the original still exists.
        const payload: PackedMobilePcm = legacy ? {codec:'pcm', length:pcm.length, bytes:frames[i]} : pcm;
        return { kind: 'pcm', sequence: sequence + i, offset: start, pcm:payload, recordedAt: sequence + i === 0 ? entry.at : undefined };
      }), legacy, hold, liveKey);
    } finally {
      for (const [i, pcm] of wire.entries()) {
        if (i && pcm === wire[i - 1]) continue;
        if (pcm.bytes !== frames[i]) pcm.bytes.fill(0);
        if (local[i]?.bytes !== pcm.bytes) local[i]?.bytes.fill(0);
      }
    }
  };
}
