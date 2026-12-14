import { hasPendingPhoneAudio } from './mobile';
import { databaseOpener, storageError } from '../local-database.ts';
import { derivePurposeKey, seal, sealBinary, unseal, unsealBinary, type BinaryEnvelope, type EncryptedOperation, type Envelope, type Vault } from './vault';
import { MOBILE_PCM_BYTES, unpackLocalMobilePcm, wavHeader, WAV_PCM_LIMIT, type PackedLocalMobilePcm } from './mobile-pcm';
import type { NativeCheckpoint } from './native-recording-checkpoint';

export type MobileRecording = {
  id: string;
  title: string;
  at: number;
  seconds: number;
  marks: number[]; directReady?: true;
};

const metadataCache = new Map<string, MobileRecording[]>();

export function clearMobileLibraryCache(vaultId?: string) {
  if (vaultId) metadataCache.delete(vaultId);
  else metadataCache.clear();
}

function request<T>(value: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

const database = databaseOpener(() => {
  const db = indexedDB.open('lingji-mobile-library', 1);
  db.onupgradeneeded = () => {
    db.result.createObjectStore('recordings');
    db.result.createObjectStore('audio');
  };
  return db;
});

// A WebView can lose localStorage before it reaches disk. Keep only the
// original handle and delivery route in a strict transaction before asking
// native to record. Never store a second unencrypted copy of marks or PCM.
type ManualHandle = Pick<NativeCheckpoint, 'id' | 'at' | 'delivery'>;
type StoredManual = ManualHandle & { completedSamples?: number };

export async function manualRecordingHandle(vaultId: string) {
  const db = await database();
  const handle = await request<StoredManual | undefined>(db.transaction('audio').objectStore('audio').get(['manual', vaultId]));
  if (!handle) return null;
  const offset = handle.completedSamples ?? 0;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(handle.id) ||
      (handle.completedSamples !== undefined && (!Number.isSafeInteger(offset) || offset <= 0 || offset * 2 > WAV_PCM_LIMIT)) ||
      !Number.isSafeInteger(handle.at) || handle.at < 0 || handle.at > 8.64e15 ||
      (handle.delivery !== undefined && !['local', 'legacy', 'live', 'held', 'held-legacy'].includes(handle.delivery))) {
    throw new Error('本机录音恢复信息异常，请保留应用数据');
  }
  return { id: handle.id, at: handle.at, delivery: handle.delivery, sequence: Math.ceil(offset * 2 / MOBILE_PCM_BYTES), offset, marks: [] };
}

export async function updateManualHandle(vaultId: string, handle: ManualHandle, remove = false) {
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('audio', 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError(tx.error, '请先恢复并保存上次录音'));
    const store = tx.objectStore('audio');
    const index = ['manual', vaultId];
    const prior = store.get(index);
    prior.onsuccess = () => {
      if (prior.result && prior.result.id !== handle.id) {
        if (!remove) tx.abort();
        return;
      }
      if (remove) store.delete(index);
      else if (!prior.result) store.put({ id: handle.id, at: handle.at, delivery: handle.delivery }, index);
    };
  });
}

// A completed recording outlives both cleanup handles. WebKit can
// restore an older progress key after the strict handle was removed.
// This authenticated length is only a hint until verifyMobilePrefix passes.
export async function completedManualSamples(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string) {
  const db = await database();
  const envelope = await request<EncryptedOperation | undefined>(
    db.transaction('recordings').objectStore('recordings').get([vault.id, id]));
  if (!envelope) return 0;
  try {
    const bytes = await unseal(root, vault, 'phone-recording/1', id, envelope);
    try {
      const entry = JSON.parse(new TextDecoder().decode(bytes));
      const samples = entry.nativeSamples;
      if (samples === undefined) return 0;
      if (entry.id !== id || !Number.isSafeInteger(samples) || samples <= 0 || samples * 2 > WAV_PCM_LIMIT ||
          entry.seconds !== Math.floor(samples * 2 / MOBILE_PCM_BYTES)) throw new Error();
      return samples as number;
    } finally { bytes.fill(0); }
  } catch { throw new Error('无法验证资料库密钥或录音信息，请保留本机数据并重新解锁'); }
}

export async function hasMobilePrefix(vaultId: string, id: string, count: number) {
  if (!count) return true;
  const db = await database();
  const range = IDBKeyRange.bound([vaultId, id, 0], [vaultId, id, count], false, true);
  return (await request(db.transaction('audio').objectStore('audio').count(range))) === count;
}

// Only a resumed recording pays this cost. A row count cannot distinguish
// an intact prefix from corrupted ciphertext. Bound decrypted data to one
// page, and keep the native recovery handle on cancellation or storage errors.
export async function verifyMobilePrefix(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string,
  count: number, samples: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(samples) || samples < 0 || samples * 2 > WAV_PCM_LIMIT ||
      count !== Math.ceil(samples * 2 / MOBILE_PCM_BYTES)) return false;
  const db = await database();
  const metadata = await request<EncryptedOperation | undefined>(
    db.transaction('recordings').objectStore('recordings').get([vault.id, id]));
  if (!metadata) return !count;
  // Do not overwrite existing frames under a different vault key.
  try {
    const bytes = await unseal(root, vault, 'phone-recording/1', id, metadata);
    bytes.fill(0);
  } catch { throw new Error('无法验证资料库密钥或录音信息，请保留本机数据并重新解锁'); }
  if (!count) return true;
  if (!await hasMobilePrefix(vault.id, id, count)) return false;
  const key = await derivePurposeKey(root, vault, 'phone-pcm/2');
  for (let first = 0; first < count; first += 16) {
    signal?.throwIfAborted();
    const end = Math.min(first + 16, count);
    const range = IDBKeyRange.bound([vault.id, id, first], [vault.id, id, end], false, true);
    const frames = await request<BinaryEnvelope[]>(db.transaction('audio').objectStore('audio').getAll(range, end - first));
    if (frames.length !== end - first) return false;
    const valid = await Promise.all(frames.map(async (envelope, i) => {
      const sequence = first + i;
      try {
        const packet = await unsealBinary(root, vault, 'phone-pcm/2', id + ':' + sequence, envelope, key);
        try {
          const expected = Math.min(MOBILE_PCM_BYTES, samples * 2 - sequence * MOBILE_PCM_BYTES);
          if (packet.length < 4 || packet[0] > 2 || new DataView(packet.buffer, packet.byteOffset).getUint16(1) !== expected) return false;
          const pcm = await unpackLocalMobilePcm({ codec: packet[0] === 2 ? 'delta-gzip' : packet[0] ? 'gzip' : 'pcm',
            length: expected, bytes: packet.subarray(3) });
          pcm.fill(0);
          return true;
        } finally { packet.fill(0); }
      } catch { return false; }
    }));
    signal?.throwIfAborted();
    if (!valid.every(Boolean)) return false;
  }
  return true;
}

export async function appendRecordingFrames(vault: Vault, root: Uint8Array<ArrayBuffer>, entry: MobileRecording, sequence: number,
    frames: PackedLocalMobilePcm[], offset?: number, key?: CryptoKey) {
  const id = entry.id;
  const chunks = await Promise.all(frames.map(async (pcm, i) => {
    const bytes = new Uint8Array(3 + pcm.bytes.length);
    bytes[0] = pcm.codec === 'delta-gzip' ? 2 : pcm.codec === 'gzip' ? 1 : 0;
    new DataView(bytes.buffer).setUint16(1, pcm.length);
    bytes.set(pcm.bytes, 3);
    try { return await sealBinary(root, vault, 'phone-pcm/2', id + ':' + (sequence + i), bytes, key); }
    finally { bytes.fill(0); }
  }));
  // The encrypted sample offsets are only hints. Old recordings still scan sequentially.
  const anchor = offset === undefined ? -1 : frames.findIndex((_, i) => (sequence + i) % 32 === 0);
  const position = anchor < 0 ? 0 : offset! * 2 + frames.slice(0, anchor).reduce((sum, pcm) => sum + pcm.length, 0);
  const seek = anchor > -1 && position ? await sealBinary(root, vault, 'phone-seek/1', id + ':' + (sequence + anchor),
    new TextEncoder().encode(String(position))) : undefined;
  const metadata = !frames.length || frames.some((_, i) => (sequence + i) % 16 === 0)
    ? await seal(root, vault, 'phone-recording/1', id, new TextEncoder().encode(JSON.stringify({
      ...entry, nativeSamples: frames.length ? undefined : offset,
    }))) : null;
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['recordings', 'audio'], 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError(tx.error, '手机回听未保存'));
    if (metadata) tx.objectStore('recordings').put({ id, ...metadata }, [vault.id, id]);
    const audio = tx.objectStore('audio');
    // The final metadata and its release receipt must survive (or roll
    // back) together. An older handle never carries a completed length.
    if (!frames.length && offset !== undefined) {
      const index = ['manual', vault.id];
      const lookup = audio.get(index);
      lookup.onsuccess = () => {
        const handle: StoredManual | undefined = lookup.result;
        if (handle?.id !== id || (handle.completedSamples !== undefined && handle.completedSamples !== offset)) {
          tx.abort();
          return;
        }
        audio.put({ ...handle, completedSamples: offset }, index);
      };
    }
    chunks.forEach((chunk, i) => audio.put(chunk, [vault.id, id, sequence + i]));
    if (seek) audio.put(seek, ['seek', vault.id, id, sequence + anchor]);
  });
  if (metadata) clearMobileLibraryCache(vault.id);
}

export async function appendMobileRecording(vault: Vault, root: Uint8Array<ArrayBuffer>, entry: MobileRecording, sequence: number, pcm: PackedLocalMobilePcm) {
  await appendRecordingFrames(vault, root, entry, sequence, [pcm]);
}

export async function finishMobileRecording(vault: Vault, root: Uint8Array<ArrayBuffer>, entry: MobileRecording, nativeSamples?: number) {
  if (nativeSamples !== undefined && (!Number.isSafeInteger(nativeSamples) || nativeSamples <= 0 || nativeSamples * 2 > WAV_PCM_LIMIT ||
      entry.seconds !== Math.floor(nativeSamples * 2 / MOBILE_PCM_BYTES))) {
    throw new Error('录音保存长度无效，原始文件已保留');
  }
  await appendRecordingFrames(vault, root, entry, 0, [], nativeSamples);
}

export async function deleteMobileRecording(vault: Vault, id: string, hide = true) {
  if ((await manualRecordingHandle(vault.id))?.id === id) throw new Error('请先恢复并保存这段录音');
  if (await hasPendingPhoneAudio(vault, id)) throw new Error('录音尚未发送，请先完成同步或在会议详情中发送到电脑');
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['recordings', 'audio'], 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError(tx.error, '无法删除本机录音'));
    tx.objectStore('recordings').delete([vault.id, id]);
    const audio = tx.objectStore('audio');
    audio.delete(IDBKeyRange.bound([vault.id, id], [vault.id, id, []]));
    audio.delete(IDBKeyRange.bound(['seek', vault.id, id], ['seek', vault.id, id, []]));
    if (hide) audio.put(true, ['hidden', vault.id, id]);
  });
  const cached = metadataCache.get(vault.id);
  if (cached) metadataCache.set(vault.id, cached.filter(item => item.id !== id));
}

export async function hiddenMobileRecordings(vault: Vault) {
  const db = await database();
  const keys = await request(db.transaction('audio').objectStore('audio').getAllKeys(
    IDBKeyRange.bound(['hidden', vault.id], ['hidden', vault.id, []])
  ));
  return new Set(keys.map(key => (key as string[])[2]));
}

export async function mobileRecordings(vault: Vault, root: Uint8Array<ArrayBuffer>) {
  const cached = metadataCache.get(vault.id);
  if (cached) return cached;
  const db = await database();
  const range = IDBKeyRange.bound([vault.id], [vault.id, []]);
  const entries = await request<EncryptedOperation[]>(db.transaction('recordings').objectStore('recordings').getAll(range));
  const list = (await Promise.all(entries.map(async entry => {
    const bytes = await unseal(root, vault, 'phone-recording/1', entry.id, entry);
    try { return JSON.parse(new TextDecoder().decode(bytes)) as MobileRecording; }
    finally { bytes.fill(0); }
  }))).sort((a, b) => b.at - a.at);
  metadataCache.set(vault.id, list);
  return list;
}

export type PlaybackWindow = { blob: Blob; start: number; end: number; more: boolean };
export type ReadPlayback = (id: string, signal: AbortSignal, seconds: number, offsets: number[]) => Promise<PlaybackWindow | null>;

export async function mobilePlaybackWindow(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string,
  signal: AbortSignal | undefined, seconds: number, offsets: number[], maxBytes = 60 * 32_000): Promise<PlaybackWindow | null> {
  signal?.throwIfAborted();
  const db = await database();
  const operation = await request<Envelope | BinaryEnvelope | undefined>(db.transaction('audio').objectStore('audio').get([vault.id, id]));
  signal?.throwIfAborted();
  if (operation) {
    const bytes = await unsealBinary(root, vault, 'phone-wav/1', id, operation);
    try {
      signal?.throwIfAborted();
      return { blob: new Blob([bytes], { type: 'audio/wav' }), start: 0, end: Infinity, more: false };
    } finally { bytes.fill(0); }
  }
  const pieces: Blob[] = [];
  const wanted = Math.max(0, Math.round(seconds * 16000)) * 2;
  if (!offsets.length) offsets.push(0);
  let sequence = offsets.length - 1;
  while (sequence > 0 && (offsets[sequence] === undefined || offsets[sequence] > wanted)) sequence--;
  const anchor = Math.floor(wanted / (32 * 32_000)) * 32;
  if (anchor > sequence) {
    const sealed = await request<BinaryEnvelope | undefined>(db.transaction('audio').objectStore('audio').get(['seek', vault.id, id, anchor]));
    if (sealed) {
      try {
        const bytes = await unsealBinary(root, vault, 'phone-seek/1', id + ':' + anchor, sealed);
        const at = Number(new TextDecoder().decode(bytes));
        if (Number.isSafeInteger(at) && at > 0 && at <= wanted && at <= WAV_PCM_LIMIT && !(at % 2)) {
          sequence = anchor;
          offsets[sequence] = at;
        }
      } catch { /* A damaged seek index must not prevent authenticated sequential playback. */ }
    }
  }
  let start = offsets[sequence], size = 0;
  const result = (more: boolean) => pieces.length ? {
    blob: new Blob([wavHeader(size), ...pieces], { type: 'audio/wav' }),
    start: start / 32_000, end: (start + size) / 32_000, more,
  } : null;
  const pcmKey = await derivePurposeKey(root, vault, 'phone-pcm/2');
  for (;;) {
    signal?.throwIfAborted();
    const snapshot = db.transaction('audio').objectStore('audio');
    const range = IDBKeyRange.bound([vault.id, id, sequence], [vault.id, id, []]);
    const [keys, chunks] = await Promise.all([request(snapshot.getAllKeys(range, 16)), request<BinaryEnvelope[]>(snapshot.getAll(range, 16))]);
    signal?.throwIfAborted();
    if (!chunks.length) break;
    for (let index = 0; index < chunks.length; index++) {
      if (size >= maxBytes) return result(true);
      if ((keys[index] as [string, string, number])[2] !== sequence) throw new Error('手机录音片段不连续');
      const packet = await unsealBinary(root, vault, 'phone-pcm/2', id + ':' + sequence, chunks[index], pcmKey);
      try {
        signal?.throwIfAborted();
        if (packet.length < 4 || packet[0] > 2) throw new Error('手机录音片段无效');
        const length = new DataView(packet.buffer, packet.byteOffset).getUint16(1);
        if (!length || length % 2 || length > 32_000 || offsets[sequence] + length > WAV_PCM_LIMIT) throw new Error('手机录音片段长度无效');
        const at = offsets[sequence];
        offsets[++sequence] = at + length;
        if (at + length <= wanted) continue;
        if (!pieces.length) start = at;
        const pcm = await unpackLocalMobilePcm({ codec: packet[0] === 2 ? 'delta-gzip' : packet[0] ? 'gzip' : 'pcm', length, bytes: packet.subarray(3) });
        try {
          signal?.throwIfAborted();
          size += pcm.length;
          if (size > WAV_PCM_LIMIT) throw new Error('录音超过 WAV 格式容量');
          pieces.push(new Blob([pcm]));
        } finally { pcm.fill(0); }
      } finally { packet.fill(0); }
    }
  }
  return result(false);
}


// Whole-file callers use the same decoder as interactive, windowed playback.
export async function mobilePlayback(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string, signal?: AbortSignal) {
  return (await mobilePlaybackWindow(vault, root, id, signal, 0, [], Infinity))?.blob ?? null;
}
