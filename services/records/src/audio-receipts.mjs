import { createHash } from 'node:crypto';

// Retried ciphertext must retain its original sequence and conflict semantics,
// including after long offline periods. Index recent receipts as rows, and pack
// older UUIDs into sorted pages. Callers hold the parent vault write lock.
const width = 16 + 8 + 32;
const capacity = 128;
const hot = 1024;
const batch = 512;
export const firstPackedReceipt = hot + batch;
const compactId = id => id.replaceAll('-', '');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const checksum = (owner, key, data) => createHash('sha256').update(owner).update('\0').update(key).update(data).digest();

function openPage(owner, { first_op: key, entries }) {
  const bytes = Buffer.from(entries);
  const data = bytes.subarray(32);
  if (!data.length || data.length % width || data.length > width * capacity ||
      !checksum(owner, key, data).equals(bytes.subarray(0, 32))) {
    throw new Error('Invalid audio receipt page');
  }
  return { key, data, additions: [] };
}

// Find only the predecessor pages of this batch, using the composite index.
// The empty first key anchors UUIDs below the smallest one seen so far.
async function locate(run, conn, owner, ids) {
  const keys = ids.map(compactId);
  const values = keys.map((_, i) => '($' + (i + 2) + ')');
  const rows = await run(conn, `WITH wanted(op) AS (VALUES ${values.join(',')})
    SELECT first_op,entries FROM sync_audio_receipt_pages WHERE owner=$1 AND first_op IN (
      SELECT (SELECT p.first_op FROM sync_audio_receipt_pages p
        WHERE p.owner=$1 AND p.first_op<=w.op ORDER BY p.first_op DESC LIMIT 1)
      FROM wanted w) ORDER BY first_op DESC`, [owner, ...keys]);
  const pages = rows.map(row => openPage(owner, row));
  if (!pages.length) pages.push({ key: '', data: Buffer.alloc(0), additions: [] });
  return keys.map(key => pages.find(page => page.key <= key));
}

export async function loadAudioReceipts(run, conn, owner, ids, existing) {
  const missing = ids.filter(id => !existing.has(id) && uuid.test(id));
  if (!missing.length) return;
  const pages = await locate(run, conn, owner, missing);
  missing.forEach((id, i) => {
    const key = Buffer.from(compactId(id), 'hex');
    const { data } = pages[i];
    for (let at = 0; at < data.length; at += width) {
      const order = data.compare(key, 0, 16, at, at + 16);
      if (order > 0) break;
      if (order === 0) {
        existing.set(id, { seq: Number(data.readBigUInt64BE(at + 16)), fingerprint: data.toString('hex', at + 24, at + width) });
        break;
      }
    }
  });
}

export async function compactAudioReceipts(run, conn, owner, reclaimedCount) {
  // Drain at most one extra batch of old backlog per call. Never delete an
  // unsupported legacy ID or an unconfirmed operation.
  for (let left = reclaimedCount; left >= 0; left -= batch) {
    const rows = await run(conn, `SELECT op,seq,fingerprint FROM sync_audio_retired_ops
      WHERE owner=$1 ORDER BY seq DESC LIMIT ${batch} OFFSET ${hot}`, [owner]);
    if (rows.length < batch) break;
    const eligible = rows.filter(row => uuid.test(row.op) && /^[a-f0-9]{64}$/.test(row.fingerprint));
    if (!eligible.length) break;
    const ids = eligible.map(row => row.op);
    const pages = await locate(run, conn, owner, ids);
    eligible.forEach(({ op, seq, fingerprint }, i) => {
      const entry = Buffer.alloc(width);
      entry.write(compactId(op), 0, 'hex');
      entry.writeBigUInt64BE(BigInt(seq), 16);
      entry.write(fingerprint, 24, 'hex');
      pages[i].additions.push(entry);
    });
    const params = [owner], values = [];
    for (const { key, data, additions } of new Set(pages)) {
      for (let at = 0; at < data.length; at += width) additions.push(data.subarray(at, at + width));
      additions.sort(Buffer.compare);
      const size = Math.ceil(additions.length / Math.ceil(additions.length / capacity));
      for (let i = 0; i < additions.length; i += size) {
        const start = i === 0 ? key : additions[i].toString('hex', 0, 16);
        const body = Buffer.concat(additions.slice(i, i + size));
        params.push(start, Buffer.concat([checksum(owner, start, body), body]));
        values.push(`($1,$${params.length - 1},$${params.length})`);
      }
    }
    await run(conn, `INSERT INTO sync_audio_receipt_pages(owner,first_op,entries) VALUES ${values.join(',')}
      ON CONFLICT(owner,first_op) DO UPDATE SET entries=excluded.entries`, params);
    const placeholders = ids.map((_, i) => '$' + (i + 2)).join(',');
    await run(conn, `DELETE FROM sync_audio_retired_ops WHERE owner=$1 AND op IN (${placeholders})`, [owner, ...ids]);
  }
}
