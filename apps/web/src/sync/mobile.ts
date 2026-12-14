import { databaseOpener, storageError } from '../local-database.ts';
import { api, ApiError } from '../api';
import { decodeBytes, derivePurposeKey, encodeBytes, seal, unsealWithKey, type EncryptedOperation, type Vault } from './vault';
import { MOBILE_PCM_BYTES, unpackMobilePcm, WAV_PCM_LIMIT, type PackedMobilePcm } from './mobile-pcm';

const PART = 100 * 1024;
export const MOBILE_AUDIO_LIMIT = 12 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MOBILE_AUDIO_LIMIT / PART);
const purpose = 'mobile-audio/1';
const endpoint = '/private-sync/audio';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Recording = { id: string; title: string; mime: string; total: number; sparse?: true };
type AudioPart = Recording & { index: number; data: string };
type Outbox = { id: string; operations: EncryptedOperation[]; next: number };
type Delta = { cursor: number; more: boolean; trimmed?: boolean; sparse?: true; acknowledged?: number; operations: (EncryptedOperation & { seq: number })[] };
const pendingDesktopReceipts = new Map<string, symbol>();
export const LIVE_AUDIO_FLUSH_THRESHOLD = 8;
const LIVE_V2_UPLOAD_LIMIT = 32;
const LIVE_UPLOAD_BYTES = 512 * 1024;
const liveV2UploadLimits = new WeakMap<Vault, number>();

function request<T>(operation: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}
const database = databaseOpener(() => {
  const open = indexedDB.open('lingji-mobile-audio', 2);
  open.onupgradeneeded = () => {
    for (const name of ['outbox', 'inbox', 'parts', 'cursor', 'live-outbox', 'live-cursor']) {
      if (!open.result.objectStoreNames.contains(name)) open.result.createObjectStore(name);
    }
  };
  return open;
});
async function change(stores: string[], run: (tx: IDBTransaction) => void) {
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError(tx.error, '录音无法保存在本机'));
    run(tx);
  });
}
// A direct invitation can disappear on restart, unlike a cloud inbox. Keep
// only the recording id and exclusive end sequence until the cloud confirms.
export async function saveSealIntent(vault: Vault, id: string, sequence?: number) {
  const key = [vault.id, 'seal-intent', id];
  await change(['live-cursor'], tx => {
    const store = tx.objectStore('live-cursor');
    if (sequence === undefined) store.delete(key);
    else store.put({ id, sequence }, key);
  });
}

export async function pendingSealIntents(vault: Vault) {
  const db = await database();
  const range = IDBKeyRange.bound([vault.id, 'seal-intent', ''], [vault.id, 'seal-intent', '\uffff']);
  const entries = await request<{id:string; sequence:number}[]>(db.transaction('live-cursor').objectStore('live-cursor').getAll(range));
  return entries.filter(entry => uuid.test(entry?.id) && Number.isSafeInteger(entry.sequence) && entry.sequence > 0 && entry.sequence <= 1000000);
}

const group = (vault: Vault, id: string) => [vault.id, id];
const groups = (vault: Vault) => IDBKeyRange.bound([vault.id, ''], [vault.id, '\uffff']);
const parts = (vault: Vault, id: string) => IDBKeyRange.bound([vault.id, id, 0], [vault.id, id, MAX_PARTS]);
const mimePattern = /^(?:audio|video)\/(?:webm|mp4|ogg|wav|x-wav)(?:;.*)?$/i;

async function decode(operation: EncryptedOperation, vault: Vault, key: CryptoKey): Promise<AudioPart> {
  const plain = await unsealWithKey(key, vault, purpose, operation.id, operation);
  let value;
  try { value = JSON.parse(decoder.decode(plain)); }
  finally { plain.fill(0); }
  if (!uuid.test(value?.id) || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 160 ||
      typeof value.mime !== 'string' || value.mime.length > 100 || !mimePattern.test(value.mime) ||
      !Number.isSafeInteger(value.total) || value.total < 1 || value.total > MAX_PARTS ||
      !Number.isSafeInteger(value.index) || value.index < 0 || value.index >= value.total ||
      typeof value.data !== 'string' || value.data.length > Math.ceil(PART * 4 / 3)) {
    throw new Error('收到无效的手机录音片段');
  }
  return value;
}

export async function queueMobileRecording(vault: Vault, root: Uint8Array<ArrayBuffer>, blob: Blob, title: string, id: string = crypto.randomUUID()) {
  if (!blob.size || blob.size > MOBILE_AUDIO_LIMIT || !mimePattern.test(blob.type)) throw new Error('录音格式或大小不支持');
  const recording = { id, title: title.trim().slice(0, 160) || '手机录音', mime: blob.type, total: Math.ceil(blob.size / PART) };
  const operations: EncryptedOperation[] = [];
  const key = await derivePurposeKey(root, vault, purpose);
  for (let index = 0; index < recording.total; index++) {
    const bytes = new Uint8Array(await blob.slice(index * PART, (index + 1) * PART).arrayBuffer());
    const id = crypto.randomUUID();
    const plain = encoder.encode(JSON.stringify({ ...recording, index, data: encodeBytes(bytes) }));
    try { operations.push({ id, ...await seal(root, vault, purpose, id, plain, key) }); }
    finally { bytes.fill(0); plain.fill(0); }
  }
  await change(['outbox'], tx => tx.objectStore('outbox').add({ id: recording.id, operations, next: 0 } satisfies Outbox, group(vault, recording.id)));
}

export async function pushMobileRecordings(vault: Vault, signal: AbortSignal) {
  const db = await database();
  const outbox = await request<Outbox[]>(db.transaction('outbox').objectStore('outbox').getAll(groups(vault), 1));
  const recording = outbox[0];
  if (!recording) return { sent: false, pending: 0 };
  const key = group(vault, recording.id);
  const progressKey = [...key, 'outbox-progress'];
  const stored = await request<number | undefined>(db.transaction('cursor').objectStore('cursor').get(progressKey));
  let next = Math.max(recording.next, stored ?? 0);
  for (let batch = 0; batch < 12 && next < recording.operations.length; batch++) {
    signal.throwIfAborted();
    const operations = recording.operations.slice(next, next + 2);
    const { acknowledgements } = await api<{ acknowledgements: { id: string; seq: number }[] }>(endpoint, 'POST', { vault: vault.id, operations }, signal);
    if (acknowledgements.length !== operations.length || acknowledgements.some((ack, index) => ack.id !== operations[index].id || !Number.isSafeInteger(ack.seq) || ack.seq <= 0)) {
      throw new Error('录音同步确认无效');
    }
    next += operations.length;
    const received = next;
    await change(['outbox', 'cursor'], tx => {
      const store = tx.objectStore('outbox'), progress = tx.objectStore('cursor');
      const queued = store.getKey(key);
      queued.onsuccess = () => {
        if (queued.result === undefined) return;
        if (next === recording.operations.length) {
          store.delete(key);
          progress.delete(progressKey);
        } else {
          const prior = progress.get(progressKey);
          prior.onsuccess = () => {
            if ((prior.result ?? 0) < next) progress.put(next, progressKey);
          };
        }
      };
    });
  }
  return { sent: next === recording.operations.length, pending: await request(db.transaction('outbox').objectStore('outbox').count(groups(vault))) };
}

async function acknowledgeRemoteAudio(path: string, vault: Vault, cursor: number, acknowledged: number | undefined, signal: AbortSignal) {
  // Older servers delete immediately, so only acknowledge when deferred reclamation is advertised.
  if (acknowledged === undefined || !Number.isSafeInteger(acknowledged) || acknowledged < 0 || cursor <= acknowledged) return;
  await api(`${path}?vault=${encodeURIComponent(vault.id)}&before=${cursor}`, 'DELETE', undefined, signal);
}

export async function receiveMobileRecordings(vault: Vault, root: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
  const db = await database();
  let key: CryptoKey | undefined;
  for (let page = 0; page < 8; page++) {
    const after = await request<number | undefined>(db.transaction('cursor').objectStore('cursor').get(vault.id)) ?? 0;
    const batch = await api<Delta>(endpoint + '?sparse=1&vault=' + vault.id + '&after=' + after, 'GET', undefined, signal);
    let cursor = after;
    const verified: { operation: EncryptedOperation; part: AudioPart }[] = [];
    for (let i = 0; i < batch.operations.length; i++) {
      const { seq, ...operation } = batch.operations[i];
      const allowedJump = i === 0 && batch.trimmed && seq > cursor;
      if (!Number.isSafeInteger(seq) || (!allowedJump && seq !== cursor + 1) || !uuid.test(operation.id)) throw new Error('录音同步游标不连续');
      cursor = seq;
      key ??= await derivePurposeKey(root, vault, purpose);
      verified.push({ operation, part: await decode(operation, vault, key) });
    }
    if (!batch.operations.length && batch.trimmed && batch.cursor > cursor) cursor = batch.cursor;
    if (cursor !== batch.cursor || (cursor === after && batch.more)) throw new Error('录音同步游标无效');
    if (verified.length || cursor > after) await change(['cursor', 'inbox', 'parts'], tx => {
      const cursors = tx.objectStore('cursor');
      const saved = cursors.get(vault.id);
      saved.onsuccess = () => {
        if ((saved.result ?? 0) >= cursor) return;
        const inbox = tx.objectStore('inbox'), pieces = tx.objectStore('parts');
        for (const { operation, part: { id, title, mime, total, index } } of verified) {
          pieces.put(operation, [...group(vault, id), index]);
          if (index === total - 1) {
            const available = pieces.count(parts(vault, id));
            available.onsuccess = () => {
              if (available.result === total) inbox.put({ id, title, mime, total, ...(batch.sparse ? { sparse: true as const } : {}) } satisfies Recording, group(vault, id));
            };
          }
        }
        cursors.put(cursor, vault.id);
      };
    });
    if (!batch.more) {
      const snapshot = db.transaction(['cursor', 'parts'], 'readonly');
      const [saved, remaining] = await Promise.all([
        request<number | undefined>(snapshot.objectStore('cursor').get(vault.id)),
        request(snapshot.objectStore('parts').count(IDBKeyRange.bound([vault.id], [vault.id, []]))),
      ]);
      if (remaining === 0) await acknowledgeRemoteAudio(endpoint, vault, Math.min(saved ?? 0, cursor), batch.acknowledged, signal);
      break;
    }
  }
}

// An import held by another desktop must not pin the queue or cause a full
// file decrypt on every poll. The cursor is a hint only, never an ACK.
const deferredImport = new WeakMap<Vault, string>();
export async function nextMobileRecording(vault: Vault, root: Uint8Array<ArrayBuffer>,
  claim?: (id: string) => Promise<'owned' | 'busy' | 'complete'>) {
  const db = await database();
  const after = claim && deferredImport.get(vault);
  const range = after ? IDBKeyRange.bound(group(vault, after), [vault.id, []], true) : groups(vault);
  const page = await request<Recording[]>(db.transaction('inbox').objectStore('inbox').getAll(range, claim ? 5 : 1));
  let recording: Recording | undefined;
  let state: 'owned' | 'busy' | 'complete' = 'owned';
  for (const candidate of page.slice(0, 4)) {
    state = claim ? await claim(candidate.id) : 'owned';
    if (state !== 'busy') { recording = candidate; break; }
  }
  if (!recording && page.length > 4) deferredImport.set(vault, page[3].id);
  else deferredImport.delete(vault);
  if (!recording) return null;
  const operations = await request<EncryptedOperation[]>(db.transaction('parts').objectStore('parts').getAll(parts(vault, recording.id), MAX_PARTS));
  if (operations.length !== recording.total) throw new Error('手机录音片段不完整');
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const key = await derivePurposeKey(root, vault, purpose);
  for (const operation of operations) {
    const part = await decode(operation, vault, key);
    if (part.id !== recording.id || part.index !== chunks.length || part.total !== recording.total || part.mime !== recording.mime) {
      throw new Error('手机录音片段校验失败');
    }
    chunks.push(decodeBytes(part.data));
  }
  const extension = recording.mime.includes('mp4') ? 'm4a' : recording.mime.includes('wav') ? 'wav' : recording.mime.includes('ogg') ? 'ogg' : 'webm';
  const file = new File(chunks, recording.id + '.' + extension, { type: recording.mime });
  if (file.size > MOBILE_AUDIO_LIMIT) throw new Error('手机录音超过大小上限');
  return { ...recording, claim: state, file, confirmedOps: recording.sparse ? operations.map(operation => operation.id) : [] };
}

async function acknowledgeOperations(path: string, vault: Vault, ids: string[], signal?: AbortSignal) {
  for (let start = 0; start < ids.length; start += 64) {
    await api(path + '?vault=' + encodeURIComponent(vault.id) + '&ops=' + ids.slice(start, start + 64).join(','), 'DELETE', undefined, signal);
  }
}

export async function acknowledgeMobileRecording(vault: Vault, id: string, confirmedOps: string[] = [], signal?: AbortSignal) {
  await acknowledgeOperations(endpoint, vault, confirmedOps, signal);
  await change(['inbox', 'parts'], tx => {
    tx.objectStore('inbox').delete(group(vault, id));
    tx.objectStore('parts').delete(parts(vault, id));
  });
}

const livePurpose = 'mobile-live-audio/1';
const liveEndpoint = '/private-sync/live-audio';
const liveV2Purpose = 'mobile-live-audio/2';
const liveV2Endpoint = '/private-sync/live-audio-v2';
const receiptEndpoint = '/private-sync/live-receipts';
const liveGapRetry = new WeakMap<Vault, Map<string, number>>();
export type MobileFrame =
  | { kind: 'pcm'; sequence: number; offset: number; pcm: PackedMobilePcm; recordedAt?: number }
  | { kind: 'finish'; sequence: number };
export type LiveFrame = { id: string; title: string } & (MobileFrame | { kind: 'received'; complete?: true });

type LegacyPcmFrame = { id: string; title: string; kind: 'pcm'; sequence: number; offset: number; data: string; recordedAt?: number };
async function sealFrame(vault: Vault, root: Uint8Array<ArrayBuffer>, frame: LiveFrame | LegacyPcmFrame, key?: CryptoKey) {
  const id = crypto.randomUUID();
  const bytes = encoder.encode(JSON.stringify(frame));
  try { return { id, ...await seal(root, vault, livePurpose, id, bytes, key) }; }
  finally { bytes.fill(0); }
}

export async function queueLiveAudio(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string, title: string, frame: MobileFrame, legacy = false, hold = false) {
  return queueLiveFrames(vault, root, id, title, [frame], legacy, hold);
}

const phoneFinish = (vault: Vault, lane: string, id: string) => [vault.id, 'phone-finish', lane, id];

export async function queueLiveFrames(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string, title: string,
  frames: MobileFrame[], legacy: boolean, hold: boolean, key?: CryptoKey, localReady?: Promise<void>) {
  const protocol = legacy ? 'phone' : 'phone-v2';
  const lane = (hold ? 'held-' : '') + protocol;
  const operations = await Promise.all(frames.map(frame => encodeLiveFrame(vault, root, id, title, frame, legacy, key)));
  // Prepare envelopes alongside local encryption. Never expose an outbox
  // frame until the local playback transaction has durably committed.
  if (localReady) await localReady;
  await change(['live-outbox', 'live-cursor'], tx => {
    const store = tx.objectStore('live-outbox');
    // Once finish is durable, native cleanup can still be interrupted. Keep
    // the end sequence across route changes and ACKs, never a second payload.
    const receipts = tx.objectStore('live-cursor');
    const marker = phoneFinish(vault, protocol, id);
    const last = receipts.get(marker);
    const append = () => {
      frames.forEach((frame, i) => {
        const index = [vault.id, lane, id, frame.sequence];
        const prior = store.getKey(index);
        prior.onsuccess = () => {
          if (prior.result !== undefined) return;
          store.add(operations[i], index);
          if (frame.kind === 'finish') receipts.add(frame.sequence, marker);
        };
      });
    };
    last.onsuccess = () => {
      const end = last.result;
      if (end === undefined) { append(); return; }
      if (!Number.isSafeInteger(end) || frames.some(frame =>
        frame.kind === 'finish' ? frame.sequence !== end : frame.sequence >= end)) {
        tx.abort();
        return;
      }
      // An interrupted direct queue can still be repaired while its final
      // packet is held. Once handed off, a retry must not recreate that lane.
      if (hold && frames.some(frame => frame.kind === 'pcm')) {
        const pending = store.getKey([vault.id, lane, id, end]);
        pending.onsuccess = () => { if (pending.result !== undefined) append(); };
      }
    };
  });
}

async function encodeLiveFrame(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string, title: string, frame: MobileFrame, legacy: boolean, key?: CryptoKey) {
  if (legacy) {
    let operation;
    if (frame.kind === 'pcm') {
      const bytes = await unpackMobilePcm(frame.pcm);
      try {
        operation = await sealFrame(vault, root, {
          id, title, kind: 'pcm', sequence: frame.sequence, offset: frame.offset, data: encodeBytes(bytes), recordedAt: frame.recordedAt,
        }, key);
      } finally { if (bytes !== frame.pcm.bytes) bytes.fill(0); }
    } else operation = await sealFrame(vault, root, { ...frame, id, title }, key);
    return operation;
  }
  const metadata = frame.kind === 'pcm'
    ? { id, title, kind: frame.kind, sequence: frame.sequence, offset: frame.offset, codec: frame.pcm.codec, length: frame.pcm.length, recordedAt: frame.recordedAt }
    : { ...frame, id, title };
  const header = encoder.encode(JSON.stringify(metadata) + '\n');
  const bytes = new Uint8Array(header.length + (frame.kind === 'pcm' ? frame.pcm.bytes.length : 0));
  bytes.set(header);
  if (frame.kind === 'pcm') bytes.set(frame.pcm.bytes, header.length);
  const operationId = crypto.randomUUID();
  let operation: EncryptedOperation;
  try { operation = { id: operationId, ...await seal(root, vault, liveV2Purpose, operationId, bytes, key) }; }
  finally { bytes.fill(0); }
  return operation;
}

async function hasPhoneAudio(vault: Vault, id: string, lanes: string[]) {
  const db = await database();
  const store = db.transaction('live-outbox').objectStore('live-outbox');
  const keys = await Promise.all(lanes.map(lane =>
    request(store.getKey(IDBKeyRange.bound([vault.id, lane, id], [vault.id, lane, id, []])))));
  return keys.some(key => key !== undefined);
}

export function hasHeldAudio(vault: Vault, id: string) {
  return hasPhoneAudio(vault, id, ['held-phone', 'held-phone-v2']);
}

export function hasPendingPhoneAudio(vault: Vault, id: string) {
  return hasPhoneAudio(vault, id, ['held-phone', 'held-phone-v2', 'phone', 'phone-v2']);
}

// Jump to the next recording, even for hour-long queues. A missing library
// row is not proof of delivery, so this inventory is strictly read-only.
export async function unmatchedPhoneAudio(vault: Vault, saved: ReadonlySet<string>) {
  const db = await database();
  const store = db.transaction('live-outbox').objectStore('live-outbox');
  const ids = new Set<string>();
  await Promise.all(['held-phone', 'held-phone-v2', 'phone', 'phone-v2'].map(lane => new Promise<void>((resolve, reject) => {
    const prefix = [vault.id, lane];
    const scan = store.openKeyCursor(IDBKeyRange.bound(prefix, [...prefix, []]));
    scan.onerror = () => reject(scan.error);
    scan.onsuccess = () => {
      const row = scan.result;
      if (!row) return resolve();
      const [, , id, sequence] = row.key as IDBValidKey[];
      if (typeof id !== 'string' || typeof sequence !== 'number') { row.continue(); return; }
      if (!saved.has(id)) ids.add(id);
      row.continue([...prefix, id, []]);
    };
  })));
  return ids.size;
}

export async function heldAudio(vault: Vault, id: string, sequence: number, v2?: boolean) {
  const store = (await database()).transaction('live-outbox').objectStore('live-outbox');
  const [current, legacy] = await Promise.all([
    v2 === false ? undefined : request<EncryptedOperation | undefined>(store.get([vault.id, 'held-phone-v2', id, sequence])),
    v2 === true ? undefined : request<EncryptedOperation | undefined>(store.get([vault.id, 'held-phone', id, sequence])),
  ]);
  return current ? { operation: current, v2: true } : legacy ? { operation: legacy, v2: false } : undefined;
}

export async function releaseHeldAudio(vault: Vault, id: string,
  action: { fallback: true; v2: boolean; root?: Uint8Array<ArrayBuffer>; signal?: AbortSignal }
    | { fallback: false; v2: boolean; sequence: number; operationId: string; operation?: EncryptedOperation }) {
  const same = (a: EncryptedOperation, b: EncryptedOperation) =>
    uuid.test(a?.id) && a.id === b.id && typeof a.nonce === 'string' && a.nonce === b.nonce &&
      typeof a.body === 'string' && a.body === b.body;
  const lane = action.v2 ? 'phone-v2' : 'phone';
  const start = [vault.id, 'held-' + lane, id];
  const range = IDBKeyRange.bound(start, [...start, []]);
  let finish: { sequence: number; operation: EncryptedOperation } | undefined;
  if (action.fallback && action.root) {
    // Older installations have no end marker. Authenticate their last
    // packet before switching routes, then recheck it in the transaction.
    action.signal?.throwIfAborted();
    const db = await database();
    const last = await request(db.transaction('live-outbox').objectStore('live-outbox').openCursor(range, 'prev'));
    if (!last) return false;
    const frame = await openLiveAudio(vault, action.root, last.value, action.v2);
    if (frame.kind === 'pcm') frame.pcm.bytes.fill(0);
    if (frame.kind !== 'finish' || frame.id !== id || frame.sequence !== (last.key as IDBValidKey[])[3]) {
      throw new Error('直传录音未完整保存，已保留手机上的片段');
    }
    finish = { sequence: frame.sequence, operation: last.value };
    action.signal?.throwIfAborted();
  }
  let conflict = false;
  await change(['live-outbox', 'live-cursor'], tx => {
    const store = tx.objectStore('live-outbox');
    if (!action.fallback) {
      // A late final receipt cannot release a replacement or another protocol.
      const last = store.openCursor(range, 'prev');
      last.onsuccess = () => {
        const row = last.result;
        if (!row || (row.key as IDBValidKey[])[3] !== action.sequence || row.value.id !== action.operationId ||
            (action.operation && !same(row.value, action.operation))) {
          tx.abort();
          return;
        }
        // A validated receipt can also close a pre-marker direct queue.
        tx.objectStore('live-cursor').put(action.sequence, phoneFinish(vault, lane, id));
        store.delete(range);
      };
      return;
    }
    let expected = 0;
    const cloud = [vault.id, lane, id];
    const prior = store.getKey(IDBKeyRange.bound(cloud, [...cloud, []]));
    const scan = store.openCursor(range);
    scan.onsuccess = () => {
      if (action.signal?.aborted) { tx.abort(); return; }
      const row = scan.result;
      if (!row) {
        if (finish) {
          if (expected !== finish.sequence + 1) { tx.abort(); return; }
          tx.objectStore('live-cursor').put(finish.sequence, phoneFinish(vault, lane, id));
        }
        return;
      }
      const sequence = (row.key as IDBValidKey[])[3];
      if (finish && (sequence !== expected++ || (sequence === finish.sequence && !same(row.value, finish.operation)))) {
        tx.abort();
        return;
      }
      const target = [...cloud, sequence];
      const packet = row.value;
      if (prior.result === undefined) {
        store.add(packet, target);
        row.delete();
        row.continue();
        return;
      }
      const existing = store.get(target);
      existing.onsuccess = () => {
        if (existing.result === undefined) store.add(packet, target);
        else if (!same(existing.result, packet)) {
          conflict = true;
          tx.abort();
          return;
        }
        row.delete();
        row.continue();
      };
    };
  }).catch(error => {
    if (conflict) throw new Error('加密同步队列中已有不同的录音片段，两份录音均已保留');
    throw error;
  });
  return true;
}

type UploadPage = { sender: string; first: number; keys: IDBValidKey[]; operations: EncryptedOperation[] };
const uploadCursor = (vault: Vault) => [vault.id, 'ordered-upload-v1'];

// Keep one immutable page until its acknowledgement and queue deletion
// commit together. Other tabs and restarted sessions see the same counters.
async function stageUpload(vault: Vault, range: IDBKeyRange, limit: number) {
  let page: UploadPage | undefined;
  await change(['live-outbox', 'live-cursor'], tx => {
    const cursor = tx.objectStore('live-cursor');
    const previous = cursor.get(uploadCursor(vault));
    previous.onsuccess = () => {
      const prior: UploadPage | undefined = previous.result;
      if (prior?.operations.length) { page = prior; return; }
      const queue = tx.objectStore('live-outbox');
      const keys = queue.getAllKeys(range, limit);
      const rows = queue.getAll(range, limit);
      rows.onsuccess = () => {
        if (!rows.result.length) return;
        const sender = prior?.sender ?? crypto.randomUUID(), first = prior?.first ?? 1;
        const count = uploadCount(vault, rows.result, {sender, first});
        if (!count) return tx.abort();
        page = {sender, first, keys: keys.result.slice(0, count), operations: rows.result.slice(0, count)};
        cursor.put(page, uploadCursor(vault));
      };
    };
  });
  return page;
}

function uploadCount(vault: Vault, operations: EncryptedOperation[], order?: Pick<UploadPage, 'sender' | 'first'>) {
  // UUID and base64url fields are ASCII. Include all framing and commas.
  let bytes = JSON.stringify(uploadBody(vault, [], order)).length;
  let count = 0;
  for (const operation of operations) {
    bytes += JSON.stringify(operation).length + Number(count > 0);
    if (bytes > LIVE_UPLOAD_BYTES) break;
    count++;
  }
  return count;
}

function uploadBody(vault: Vault, operations: EncryptedOperation[], order?: Pick<UploadPage, 'sender' | 'first'>) {
  return order ? { vault: vault.id, upload: { sender: order.sender, first: order.first, operations } }
    : { vault: vault.id, operations };
}

function advanceUpload(tx: IDBTransaction, vault: Vault, page: UploadPage, count: number) {
  const cursor = tx.objectStore('live-cursor');
  const read = cursor.get(uploadCursor(vault));
  read.onsuccess = () => {
    const current: UploadPage | undefined = read.result;
    // A delayed response from another tab may acknowledge a smaller or
    // larger prefix. Never move backwards or truncate a subsequent page.
    if (!current || current.sender !== page.sender || current.first < page.first) return;
    const overlap = page.first + count - current.first;
    if (overlap <= 0) return;
    if (overlap > current.operations.length ||
        current.operations.slice(0, overlap).some((op, i) => op.id !== page.operations[current.first - page.first + i].id)) {
      tx.abort();
      return;
    }
    cursor.put({ sender: current.sender, first: current.first + overlap, keys: current.keys.slice(overlap),
      operations: current.operations.slice(overlap) }, uploadCursor(vault));
  };
}

async function pushLive(path: string, vault: Vault, operations: EncryptedOperation[], signal: AbortSignal, page?: UploadPage) {
  const { acknowledgements } = await api<{ acknowledgements: { id: string; seq: number }[] }>(
    path, 'POST', uploadBody(vault, operations, page), signal
  );
  if (acknowledgements.length !== operations.length || acknowledgements.some((ack, i) =>
    ack.id !== operations[i].id || !Number.isSafeInteger(ack.seq) || ack.seq <= 0
  )) throw new Error('实时录音同步回执无效');
}

export function liveV2FlushThreshold(vault: Vault) {
  return Math.min(LIVE_AUDIO_FLUSH_THRESHOLD, liveV2UploadLimits.get(vault) ?? LIVE_V2_UPLOAD_LIMIT);
}

export async function pushLiveAudio(vault: Vault, receiver: 'phone' | 'phone-v2' | 'desktop', signal: AbortSignal, force = false, ordered = false) {
  const pendingReceipt = receiver === 'desktop' ? pendingDesktopReceipts.get(vault.id) : undefined;
  if (receiver === 'desktop' && !force && !pendingReceipt) return [];
  const db = await database();
  const range = IDBKeyRange.bound([vault.id, receiver], [vault.id, receiver, []]);
  const limit = receiver === 'phone-v2' ? liveV2UploadLimits.get(vault) ?? LIVE_V2_UPLOAD_LIMIT : LIVE_AUDIO_FLUSH_THRESHOLD;
  let page: UploadPage | undefined;
  if (receiver === 'phone-v2') {
    // Resume an interrupted numbered page even before capability refresh.
    const current = db.transaction('live-cursor').objectStore('live-cursor');
    const saved = await request<UploadPage | undefined>(current.get(uploadCursor(vault)));
    if (saved?.operations.length) page = saved;
    else if (ordered || saved) {
      if (!await request(db.transaction('live-outbox').objectStore('live-outbox').getKey(range))) return [];
      page = await stageUpload(vault, range, limit);
      if (!page) return [];
    }
  }
  const store = page ? undefined : db.transaction('live-outbox').objectStore('live-outbox');
  const [keys, operations] = page ? [page.keys, page.operations] : await Promise.all([
    request(store!.getAllKeys(range, limit)),
    request<EncryptedOperation[]>(store!.getAll(range, limit)),
  ]);
  const count = page ? Math.min(limit, operations.length) : receiver === 'phone-v2' ? uploadCount(vault, operations) : operations.length;
  if (operations.length && !count) throw new Error('实时录音分片超过同步上限');
  const sent = keys.slice(0, count);
  if (count) {
    try {
      await pushLive(receiver === 'desktop' ? receiptEndpoint : receiver === 'phone-v2' ? liveV2Endpoint : liveEndpoint, vault, operations.slice(0, count), signal, page);
    } catch (error) {
      if (receiver === 'phone-v2' && count > 1 && !signal.aborted && error instanceof ApiError &&
        ([413, 502, 504].includes(error.status) || (error.cause as Error | undefined)?.name === 'TimeoutError')) {
        const current = liveV2UploadLimits.get(vault) ?? LIVE_V2_UPLOAD_LIMIT;
        liveV2UploadLimits.set(vault, Math.min(current, Math.floor(count / 2)));
      }
      throw error;
    }
    if (receiver === 'phone-v2' && count === limit && limit < LIVE_V2_UPLOAD_LIMIT && liveV2UploadLimits.get(vault) === limit) {
      liveV2UploadLimits.set(vault, limit + 1);
    }
    await change(page ? ['live-outbox', 'live-cursor'] : ['live-outbox'], tx => {
      if (page) advanceUpload(tx, vault, page, count);
      const outbox = tx.objectStore('live-outbox');
      // A retry or direct-to-cloud handoff can refill the same sequence
      // while the request is in flight. Its new envelope was not ACKed.
      sent.forEach((key, index) => {
        const current = outbox.get(key);
        current.onsuccess = () => {
          if (current.result?.id === operations[index].id) outbox.delete(key);
        };
      });
    });
  }
  if (receiver === 'desktop' && count < limit && pendingDesktopReceipts.get(vault.id) === pendingReceipt) {
    pendingDesktopReceipts.delete(vault.id);
  }
  return sent;
}

export async function acknowledgeLiveAudio(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string, title: string, complete?: true) {
  const operation = await sealFrame(vault, root, { kind: 'received', id, title, complete });
  let queued = false;
  await change(['live-outbox', 'live-cursor'], tx => {
    const store = tx.objectStore('live-outbox');
    const markers = tx.objectStore('live-cursor');
    const key = complete ? [vault.id, 'desktop', id, 1] : [vault.id, 'desktop', id];
    const marker = markers.get(key);
    marker.onsuccess = () => {
      // A replay must not create a new receipt for the same durable event on every gap scan.
      if (marker.result) return;
      const pending = store.getKey(key);
      pending.onsuccess = () => {
        if (pending.result === undefined) store.add(operation, key);
        markers.put(true, key);
        queued = true;
      };
    };
  });
  if (queued) pendingDesktopReceipts.set(vault.id, Symbol());
}

function decodeLiveFrame(plain: Uint8Array<ArrayBuffer>, v2: boolean): LiveFrame {
  const split = v2 ? plain.indexOf(10) : plain.length;
  if (split < 0 || (v2 && split > 1024)) throw new Error('实时录音标头无效');
  const frame = JSON.parse(decoder.decode(plain.subarray(0, split)));
  if (!uuid.test(frame?.id) || typeof frame.title !== 'string' || !frame.title.trim() || frame.title.length > 160) {
    throw new Error('实时录音标识无效');
  }
  if (!v2 && frame.kind === 'received') return frame;
  if (!('sequence' in frame) || !Number.isSafeInteger(frame.sequence) || frame.sequence < 0 ||
      frame.sequence >= 1000000) throw new Error('实时录音序号无效');
  if (frame.kind === 'finish' && frame.sequence > 0 && (!v2 || split + 1 === plain.length)) return frame;
  if (frame.kind === 'pcm' && Number.isSafeInteger(frame.offset) && frame.offset >= 0 &&
      frame.offset < WAV_PCM_LIMIT / 2) {
    const pcm = v2 ? { codec: frame.codec, length: frame.length, bytes: plain.slice(split + 1) } : (() => {
      if (typeof frame.data !== 'string' || frame.data.length > Math.ceil(MOBILE_PCM_BYTES * 4 / 3)) throw new Error('实时录音片段无效');
      const bytes = decodeBytes(frame.data);
      return { codec: 'pcm' as const, length: bytes.length, bytes };
    })();
    if (pcm.bytes.length && pcm.bytes.length <= MOBILE_PCM_BYTES) return { ...frame, pcm };
  }
  throw new Error('实时录音片段无效');
}

export async function openLiveAudio(vault: Vault, root: Uint8Array<ArrayBuffer>, operation: EncryptedOperation, v2: boolean, key?: CryptoKey) {
  if (!uuid.test(operation.id)) throw new Error('实时录音标识无效');
  const purpose = v2 ? liveV2Purpose : livePurpose;
  const plain = await unsealWithKey(key ?? await derivePurposeKey(root, vault, purpose), vault, purpose, operation.id, operation);
  try { return decodeLiveFrame(plain, v2); }
  finally { plain.fill(0); }
}

export async function pullLiveAudio(
  vault: Vault, root: Uint8Array<ArrayBuffer>, receiver: 'phone' | 'desktop', signal: AbortSignal,
  consume: (frame: LiveFrame) => void | boolean | Promise<void | boolean>, v2 = false, claimAware = false
) {
  const db = await database();
  const key = [vault.id, v2 ? 'desktop-v2' : receiver];
  const path = receiver === 'phone' ? receiptEndpoint : v2 ? liveV2Endpoint : liveEndpoint;
  const confirmedKey = [...key, 'confirmed'];
  const stored = db.transaction('live-cursor').objectStore('live-cursor');
  const [saved, savedConfirmation] = await Promise.all([
    request<number | undefined>(stored.get(key)),
    receiver === 'desktop' ? request<number | undefined>(stored.get(confirmedKey)) : undefined,
  ]);
  const after = saved ?? 0;
  let confirmed = savedConfirmation ?? after;
  let liveKey: CryptoKey | undefined;
  const pull = async (start: number) => {
    const delta = await api<Delta>(path + '?vault=' + encodeURIComponent(vault.id) + '&after=' + start + (receiver === 'desktop' ? '&sparse=1' : ''), 'GET', undefined, signal);
    const acknowledged = delta.acknowledged;
    // Another desktop's reclaim watermark does not prove this device has the prefix.
    if (!claimAware && receiver === 'desktop' && acknowledged !== undefined && Number.isSafeInteger(acknowledged) && acknowledged >= 0) {
      confirmed = Math.max(confirmed, acknowledged);
    }
    const durableOps: string[] = [];
    let cursor = start;
    for (const { seq, ...operation } of delta.operations) {
      signal.throwIfAborted();
      const allowedJump = cursor === start && delta.trimmed && seq > cursor;
      if (!Number.isSafeInteger(seq) || (!allowedJump && seq !== cursor + 1) || !uuid.test(operation.id)) throw new Error('实时录音同步游标不连续');
      if (delta.sparse && allowedJump && confirmed === start) confirmed = seq - 1;
      cursor = seq;
      liveKey ??= await derivePurposeKey(root, vault, v2 ? liveV2Purpose : livePurpose);
      const frame = await openLiveAudio(vault, root, operation, v2, liveKey);
      try {
        if ((frame.kind === 'received') !== (receiver === 'phone')) throw new Error('实时录音事件类型无效');
        if (await consume(frame) !== false) {
          if (seq === confirmed + 1) confirmed = seq;
          else if (receiver === 'desktop' && delta.sparse && seq > confirmed) durableOps.push(operation.id);
        }
      } finally { if (frame.kind === 'pcm') frame.pcm.bytes.fill(0); }
    }
    if (!delta.operations.length && delta.trimmed && delta.cursor > cursor) {
      if (delta.sparse && confirmed === start) confirmed = delta.cursor;
      cursor = delta.cursor;
    }
    if (cursor !== delta.cursor || (cursor === start && delta.more)) throw new Error('实时录音同步游标无效');
    await acknowledgeOperations(path, vault, durableOps, signal);
    return delta;
  };
  // Repair previously skipped frames before reading new ones. An unresolved prefix must not starve newer recordings.
  const gaps = liveGapRetry.get(vault) ?? new Map<string, number>();
  const replay = receiver === 'desktop' && Date.now() >= (gaps.get(path) ?? 0);
  const start = replay ? Math.min(after, confirmed) : after;
  let delta = await pull(start);
  if (start < after && delta.cursor <= after && delta.more && confirmed < delta.cursor) {
    delta = await pull(after);
  }
  const cursor = Math.max(after, delta.cursor);
  const durable = Math.min(confirmed, cursor);
  if (receiver === 'desktop') {
    if (durable >= cursor || (replay && durable > start && delta.more)) gaps.delete(path);
    else if (replay) gaps.set(path, Date.now() + 30_000);
    if (gaps.size) liveGapRetry.set(vault, gaps);
  }
  if (cursor > after || (receiver === 'desktop' && durable > (savedConfirmation ?? 0))) await change(['live-cursor'], tx => {
    const store = tx.objectStore('live-cursor');
    const advance = (storageKey: string[], value: number) => {
      const prior = store.get(storageKey);
      prior.onsuccess = () => {
        if (prior.result === undefined || value > prior.result) store.put(value, storageKey);
      };
    };
    advance(key, cursor);
    if (receiver === 'desktop') advance(confirmedKey, durable);
  });
  if (receiver === 'desktop') await acknowledgeRemoteAudio(path, vault, durable, delta.acknowledged, signal);
  return delta.more;
}
