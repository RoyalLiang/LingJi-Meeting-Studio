import { databaseOpener, storageError } from '../local-database.ts';
import { api } from '../api';
import { createPublishedContent, normalizePublishedContent, type PublishedContent } from '../../../../packages/records/src/published-content.mjs';
import type { Minutes, RecordDetail } from '../model';
import { derivePurposeKey, seal, unsealWithKey, type EncryptedOperation, type Vault } from './vault';
import { copyMeetingTime } from './meeting-time';

type MeetingMetadata = { workspace?: { id: string; name: string }; durationMs?: number; fromPhone?: boolean; recordedAt?: number };
export type MeetingAnnotations = { notes: string; completed?: number[]; mergeParent?: string };
export type MeetingCopy = MeetingMetadata & MeetingAnnotations & { content: PublishedContent };
type Revision = MeetingCopy & { id: string; parents: string[]; at: number };
export type CopySummary = MeetingMetadata & { id: string; sourceId: string; title: string; at: number; firstSyncedAt?: number; pending?: boolean; hasMinutes?: boolean };
type Row = { key: string; vault: string; pending: 0 | 1 | 2; large?: boolean; operation: EncryptedOperation; seq: number };
type Delta = { largeHead?: number; cursor: number; more: boolean; operations: (EncryptedOperation & { seq: number })[] };
type CachedRow = { parents: string[]; summary: CopySummary };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const LEGACY_LIMIT = 1024 * 1024;
const LIMIT = 8 * LEGACY_LIMIT;
const UPLOAD_BATCH_BYTES = 384 * 1024;
const identifier = /^[a-f0-9-]{36}$/;
const decodedCache = new Map<string, Map<string, CachedRow>>();
const searchCache = new WeakMap<Map<string, CachedRow>, { texts: Map<string, string>; chars: number }>();

function validRecordedAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
}

export function clearJournalCache(vaultId?: string) {
  if (vaultId) decodedCache.delete(vaultId);
  else decodedCache.clear();
}

function vaultCache(vaultId: string) {
  let map = decodedCache.get(vaultId);
  if (!map) {
    map = new Map();
    decodedCache.set(vaultId, map);
    if (decodedCache.size > 4) decodedCache.delete(decodedCache.keys().next().value!);
  }
  return map;
}

function cacheRevision(vaultId: string, key: string, revision: Revision, pending: boolean): CachedRow {
  const entry: CachedRow = {
    parents: revision.parents,
    summary: {
      id: revision.id, sourceId: revision.content.sourceRecordId, at: revision.at, title: revision.content.title,
      workspace: revision.workspace, durationMs: revision.durationMs, fromPhone: revision.fromPhone, recordedAt: revision.recordedAt,
      pending, hasMinutes: Boolean(revision.content.minutes),
    },
  };
  const cache = vaultCache(vaultId);
  cache.set(key, entry);
  if (cache.size > 32768) cache.delete(cache.keys().next().value!);
  return entry;
}

// Keep parent links even when a large full-text index is evicted. Only index visible heads.
function searchText(cache: Map<string, CachedRow>, key: string, revision?: Revision) {
  let index = searchCache.get(cache);
  if (!index) {
    index = { texts: new Map(), chars: 0 };
    searchCache.set(cache, index);
  }
  const hit = index.texts.get(key);
  if (hit !== undefined) {
    index.texts.delete(key);
    index.texts.set(key, hit);
    return hit;
  }
  if (!revision) return;
  const value = [revision.content.title, revision.notes, JSON.stringify(revision.content.minutes), JSON.stringify(revision.content.segments || [])].join('\n').toLowerCase();
  index.texts.set(key, value);
  index.chars += value.length;
  while (index.chars > 2 * 1024 * 1024 || index.texts.size > 512) {
    const oldest = index.texts.keys().next().value!;
    index.chars -= index.texts.get(oldest)!.length;
    index.texts.delete(oldest);
  }
  return value;
}

function dbRequest<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const database = databaseOpener(() => {
  const request = indexedDB.open('lingji-private-sync', 1);
  request.onupgradeneeded = () => {
    const rows = request.result.createObjectStore('operations', { keyPath: 'key' });
    rows.createIndex('vault', 'vault');
    rows.createIndex('pending', ['vault', 'pending']);
    request.result.createObjectStore('cursor');
    request.result.createObjectStore('heads');
  };
  return request;
});

async function transaction(mode: IDBTransactionMode, body: (tx: IDBTransaction) => void) {
  const db = await database();
  const tx = db.transaction(['operations', 'cursor', 'heads'], mode, { durability: 'strict' });
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError(tx.error, '本机同步写入未完成'));
    try { body(tx); }
    catch (error) { tx.abort(); reject(error); }
  });
}

async function readCursor(key: string) {
  const db = await database();
  return Number(await dbRequest(db.transaction('cursor').objectStore('cursor').get(key))) || 0;
}

async function streamBytes(stream: ReadableStream<Uint8Array>, bound: number) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bound) throw new Error('会议超过同步大小上限');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const result = new Uint8Array(size);
  let start = 0;
  for (const chunk of chunks) { result.set(chunk, start); start += chunk.byteLength; }
  return result;
}

async function decodeRow(row: Row, vault: Vault, cryptoKey: CryptoKey): Promise<Revision> {
  const { operation } = row;
  const clear = await unsealWithKey(cryptoKey, vault, 'revision', operation.id, operation);
  const plain = await streamBytes(new Blob([clear]).stream().pipeThrough(new DecompressionStream('gzip')), row.large ? LIMIT : LEGACY_LIMIT);
  const value = JSON.parse(decoder.decode(plain));
  if (value.id !== operation.id || !Array.isArray(value.parents) || value.parents.length > 64
    || value.parents.some((id: unknown) => typeof id !== 'string' || !identifier.test(id) || id === value.id)
    || typeof value.notes !== 'string' || value.notes.length > 100_000 || !Number.isSafeInteger(value.at) || value.at < 0 || value.at > 8.64e15) {
    throw new Error('收到格式不受支持的会议修订');
  }
  const content = normalizePublishedContent(value.content, true);
  const actions = (content.minutes as Minutes | null)?.actions;
  const completed = Array.isArray(value.completed)
    ? value.completed.filter((index: unknown) => typeof index === 'number' && Number.isInteger(index)
      && index >= 0 && index < (actions?.length || 0))
    : undefined;
  const rawWorkspace = value.workspace;
  const workspace = typeof rawWorkspace?.id === 'string' && identifier.test(rawWorkspace.id)
    && typeof rawWorkspace.name === 'string' && rawWorkspace.name.length <= 120
    ? { id: rawWorkspace.id as string, name: rawWorkspace.name as string }
    : undefined;
  const durationMs = Number.isSafeInteger(value.durationMs) && value.durationMs >= 0 ? value.durationMs as number : undefined;
  return { id: operation.id, parents: value.parents, at: value.at, notes: value.notes, completed, workspace,
    durationMs, fromPhone: typeof value.fromPhone === 'boolean' ? value.fromPhone : undefined, recordedAt: validRecordedAt(value.recordedAt), content };
}

export async function meetingCopies(vault: Vault, root: Uint8Array<ArrayBuffer>, query = '', signal?: AbortSignal): Promise<CopySummary[]> {
  const db = await database();
  const cache = vaultCache(vault.id);
  const term = query.toLowerCase();
  const revisions: CopySummary[] = [];
  const superseded = new Set<string>();
  const recordedTimes = new Map<string, number>();
  const firstSyncTimes = new Map<string, number>();
  const prefix = vault.id + ':';
  let cryptoKey: CryptoKey | undefined;
  let lower = prefix;
  for (;;) {
    const range = IDBKeyRange.bound(lower, prefix + '\uffff', true);
    signal?.throwIfAborted();
    const keys = await dbRequest(db.transaction('operations').objectStore('operations').getAllKeys(range, 128)) as string[];
    for (const key of keys) {
      let cached = cache.get(key);
      if (!cached) {
        signal?.throwIfAborted();
        const row = await dbRequest<Row>(db.transaction('operations').objectStore('operations').get(key));
        if (!row) continue;
        cryptoKey ??= await derivePurposeKey(root, vault, 'revision');
        cached = cacheRevision(vault.id, key, await decodeRow(row, vault, cryptoKey), row.pending !== 0);
      }
      for (const parent of cached.parents) superseded.add(parent);
      const { at, recordedAt, sourceId } = cached.summary;
      firstSyncTimes.set(sourceId, Math.min(firstSyncTimes.get(sourceId) ?? at, at));
      if (recordedAt !== undefined) recordedTimes.set(sourceId, Math.min(recordedTimes.get(sourceId) ?? recordedAt, recordedAt));
      revisions.push(cached.summary);
    }
    if (keys.length < 128) break;
    lower = keys.at(-1)!;
  }
  const results: CopySummary[] = [];
  for (const value of revisions) {
    if (superseded.has(value.id)) continue;
    if (term) {
      signal?.throwIfAborted();
      const key = prefix + value.id;
      const text = searchText(cache, key) ?? searchText(cache, key, await loadMeetingCopy(vault, root, value.id));
      if (!text?.includes(term)) continue;
    }
    results.push({ ...value, recordedAt: value.recordedAt ?? recordedTimes.get(value.sourceId), firstSyncedAt: firstSyncTimes.get(value.sourceId) });
  }
  return results.sort((left, right) => copyMeetingTime(right) - copyMeetingTime(left));
}

export async function loadMeetingCopy(vault: Vault, root: Uint8Array<ArrayBuffer>, id: string) {
  const db = await database();
  const row = await dbRequest<Row | undefined>(db.transaction('operations').objectStore('operations').get(vault.id + ':' + id));
  if (!row) throw new Error('此副本尚未同步到本机');
  return decodeRow(row, vault, await derivePurposeKey(root, vault, 'revision'));
}

export async function queueMeeting(vault: Vault, root: Uint8Array<ArrayBuffer>, record: RecordDetail, workspace?: MeetingMetadata['workspace']) {
  if (record.capture !== 'completed') throw new Error('会议处理完成后可同步');
  const content = { ...createPublishedContent({ ...record, liveMinutes: null, id: record.syncSourceId || record.id }, 'full', true), draft: false };
  let notes = record.notes ?? '';
  const db = await database();
  const dbKey = vault.id + ':' + record.id;
  let previous = await dbRequest<string | undefined>(db.transaction('heads').objectStore('heads').get(dbKey)) ?? record.syncParent;
  const desktopRevision = Number.isSafeInteger(record.notesRevision) ? record.notesRevision : undefined;
  const prior = previous && await dbRequest<Row | undefined>(db.transaction('operations').objectStore('operations').get(vault.id + ':' + previous));
  const fromPhone = Boolean(record.syncSourceId && record.syncRecording);
  const recordedAt = validRecordedAt(record.recordedAt) ?? (fromPhone ? undefined : (
    validRecordedAt(Date.parse(record.sessions?.[0]?.startedAt ?? '')) ?? validRecordedAt(Date.parse(record.createdAt ?? ''))
  ));
  const metadata = { workspace: workspace && { id: workspace.id, name: workspace.name }, durationMs: record.durationMs, fromPhone, recordedAt };
  let completed: number[] | undefined;
  if (prior) {
    const earlier = await decodeRow(prior, vault, await derivePurposeKey(root, vault, 'revision'));
    const savedRevision = await dbRequest<number | undefined>(db.transaction('heads').objectStore('heads').get(['notes', dbKey]));
    const desktopUnchanged = earlier.notes === notes || (desktopRevision !== undefined && savedRevision === desktopRevision);
    if (desktopUnchanged) notes = earlier.notes;
    const sameContent = JSON.stringify(earlier.content) === JSON.stringify(content);
    if (earlier.notes === notes && sameContent && earlier.durationMs === metadata.durationMs
        && earlier.fromPhone === metadata.fromPhone && earlier.workspace?.id === workspace?.id
        && earlier.workspace?.name === workspace?.name) {
      if (recordedAt === undefined || earlier.recordedAt === recordedAt) return;
      // Follow the existing copy for a metadata-only correction so annotations stay on one branch.
      const tips = (await meetingCopies(vault, root)).filter(copy => copy.sourceId === content.sourceRecordId);
      if (tips.length !== 1 || tips[0].recordedAt === recordedAt) return;
      const id = tips[0].id;
      const tip = id === previous ? earlier : await loadMeetingCopy(vault, root, id);
      if (!tip || JSON.stringify(tip.content) !== JSON.stringify(content)) return;
      await appendRevision(vault, root, { ...tip, recordedAt }, id, id === previous ? dbKey : undefined);
      return;
    }
    const sameActions = JSON.stringify((earlier.content.minutes as Minutes | null)?.actions) === JSON.stringify((content.minutes as Minutes | null)?.actions);
    if (sameActions) completed = earlier.completed;
    const tips = (await meetingCopies(vault, root)).filter(copy => copy.sourceId === content.sourceRecordId);
    if (tips.length === 1 && tips[0].id !== previous) {
      const tip = await loadMeetingCopy(vault, root, tips[0].id);
      // Fast-forward only along an annotation-only branch. Conflicting edits remain visible.
      if (JSON.stringify(tip.content) === JSON.stringify(earlier.content)
        && (desktopUnchanged || tip.notes === earlier.notes || tip.notes === notes)
        && (sameActions || !tip.completed?.length)
        && tip.workspace?.id === earlier.workspace?.id && tip.workspace?.name === earlier.workspace?.name) {
        if (desktopUnchanged) notes = tip.notes;
        completed = sameActions ? tip.completed : undefined;
        previous = tip.id;
      }
    }
  }
  await appendRevision(vault, root, { ...metadata, content, notes, completed }, previous, dbKey, desktopRevision);
}

export async function annotateMeeting(vault: Vault, root: Uint8Array<ArrayBuffer>, parent: string, annotations: MeetingAnnotations) {
  const copy = await loadMeetingCopy(vault, root, parent);
  if (!copy) throw new Error('无法读取此会议');
  if (annotations.mergeParent) {
    const peer = await loadMeetingCopy(vault, root, annotations.mergeParent);
    const withoutTitle = (value: MeetingCopy) => JSON.stringify({ ...value.content, title: '', workspace: value.workspace, durationMs: value.durationMs });
    if (parent === peer.id || withoutTitle(copy) !== withoutTitle(peer)
        || JSON.stringify(copy.completed ?? []) !== JSON.stringify(peer.completed ?? [])) {
      throw new Error('原文、待办或目录不同，已保留两个版本');
    }
    const tips = await meetingCopies(vault, root);
    if (![copy, peer].every(item => tips.some(tip => tip.id === item.id))) throw new Error('版本已变化，请刷新后重试');
    const notes = [...new Set([copy.notes, peer.notes].filter(Boolean))].join('\n\n');
    return appendRevision(vault, root, { ...copy, notes }, [parent, peer.id]);
  }
  const completed = annotations.completed ?? copy.completed;
  if (copy.notes === annotations.notes && JSON.stringify(completed ?? []) === JSON.stringify(copy.completed ?? [])) return parent;
  return appendRevision(vault, root, { ...copy, ...annotations, completed }, parent);
}

async function appendRevision(vault: Vault, root: Uint8Array<ArrayBuffer>, copy: MeetingCopy, parent?: string | string[], headKey?: string, desktopRevision?: number) {
  const id = crypto.randomUUID();
  const revision: Revision = { ...copy, id, parents: Array.isArray(parent) ? parent : parent ? [parent] : [], at: Date.now() };
  const bytes = encoder.encode(JSON.stringify(revision));
  if (bytes.length > LIMIT || copy.notes.length > 100_000) throw new Error('会议超过同步大小上限');
  const zipped = await streamBytes(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')), 3 * LEGACY_LIMIT - 2048);
  const large = bytes.length > LEGACY_LIMIT || zipped.length > 190 * 1024
    || (copy.content.segments?.length ?? 0) > 10000 || ((copy.content.minutes as Minutes | null)?.evidenceSnapshot?.length ?? 0) > 10000;
  const operation = { id, ...await seal(root, vault, 'revision', id, zipped) };
  const rowKey = vault.id + ':' + id;
  await transaction('readwrite', tx => {
    tx.objectStore('operations').add({ key: rowKey, vault: vault.id, pending: large ? 2 : 1, large, operation, seq: 0 } satisfies Row);
    if (headKey) {
      tx.objectStore('heads').put(id, headKey);
      if (desktopRevision !== undefined) tx.objectStore('heads').put(desktopRevision, ['notes', headKey]);
    }
  });
  cacheRevision(vault.id, rowKey, revision, true);
  return id;
}

export async function syncMeetings(vault: Vault, root: Uint8Array<ArrayBuffer>, signal?: AbortSignal) {
  const db = await database();
  const base = await syncStream(vault, root, false, signal);
  const queued = await dbRequest(db.transaction('operations').objectStore('operations').index('pending').count([vault.id, 2]));
  if (base.largeHead === undefined) return {pending: base.pending, received: base.received, needsUpgrade: queued > 0};
  if (!queued && base.largeHead === await readCursor(vault.id + ':large')) return base;
  const large = await syncStream(vault, root, true, signal);
  return {pending: base.pending + large.pending, received: base.received || large.received};
}

async function syncStream(vault: Vault, root: Uint8Array<ArrayBuffer>, large: boolean, signal?: AbortSignal) {
  const db = await database();
  const cursorKey = large ? vault.id + ':large' : vault.id;
  const endpoint = large ? '/private-sync/delta-large' : '/private-sync/delta';
  const pendingKey = [vault.id, large ? 2 : 1];
  let received = false, largeHead: number | undefined;
  const pending = await dbRequest<Row[]>(db.transaction('operations').objectStore('operations').index('pending').getAll(pendingKey, large ? 1 : 32));
  for (let i = 0; i < pending.length;) {
    const chunk: Row[] = [];
    let chunkBytes = 0;
    while (i < pending.length && chunk.length < 16) {
      const size = pending[i].operation.body.length + 128;
      if (chunk.length > 0 && chunkBytes + size > UPLOAD_BATCH_BYTES) break;
      chunk.push(pending[i++]);
      chunkBytes += size;
    }
    const { acknowledgements } = await api<{ acknowledgements: { id: string; seq: number }[] }>(endpoint, 'POST', {
      vault: vault.id, operations: chunk.map(row => row.operation),
    }, signal);
    if (acknowledgements.length !== chunk.length || acknowledgements.some((ack, idx) => ack?.id !== chunk[idx].operation.id || !Number.isSafeInteger(ack.seq) || ack.seq <= 0)) {
      throw new Error('同步确认无效，可以重试');
    }
    await transaction('readwrite', tx => {
      const store = tx.objectStore('operations');
      for (let idx = 0; idx < chunk.length; idx++) store.put({ ...chunk[idx], pending: 0, seq: acknowledgements[idx].seq });
    });
    const cache = vaultCache(vault.id);
    for (const row of chunk) {
      const cached = cache.get(row.key);
      if (cached) cache.set(row.key, { ...cached, summary: { ...cached.summary, pending: false } });
    }
  }

  let cryptoKey: CryptoKey | undefined;
  for (let page = 0; page < 32; page++) {
    const after = await readCursor(cursorKey);
    const batch = await api<Delta>(endpoint + '?vault=' + vault.id + '&after=' + after + (large ? '' : '&extended=1'), 'GET', undefined, signal);
    largeHead = batch.largeHead;
    let cursor = after;
    const verified: Row[] = [];
    if (batch.operations.length) cryptoKey ??= await derivePurposeKey(root, vault, 'revision');
    for (const { seq, ...operation } of batch.operations) {
      if (seq !== ++cursor || !identifier.test(operation.id)) throw new Error('同步日志不连续');
      const row = { key: vault.id + ':' + operation.id, vault: vault.id, operation, large, pending: 0, seq } satisfies Row;
      verified.push(row);
    }
    if (batch.cursor !== cursor || (cursor === after && batch.more)) throw new Error('同步游标无效');
    if (!verified.length) break;
    const decoded: { key: string; revision: Revision }[] = [];
    for (let i = 0; i < verified.length; i += 8) {
      signal?.throwIfAborted();
      decoded.push(...await Promise.all(verified.slice(i, i + 8).map(async row => ({
        key: row.key, revision: await decodeRow(row, vault, cryptoKey!),
      }))));
    }
    signal?.throwIfAborted();
    received = true;
    await transaction('readwrite', tx => {
      const saved = tx.objectStore('cursor').get(cursorKey);
      saved.onsuccess = () => {
        if ((saved.result ?? 0) >= cursor) return;
        for (const row of verified) tx.objectStore('operations').put(row);
        tx.objectStore('cursor').put(cursor, cursorKey);
      };
    });
    for (const item of decoded) cacheRevision(vault.id, item.key, item.revision, false);
    if (!batch.more) break;
  }
  const morePending = await dbRequest(db.transaction('operations').objectStore('operations').index('pending').count(pendingKey));
  return { pending: morePending, received, largeHead, needsUpgrade: false };
}
