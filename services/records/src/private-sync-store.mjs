import { compactAudioReceipts, firstPackedReceipt, loadAudioReceipts, orderedAudioUpload } from './audio-receipts.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { requireThat } from '../../../packages/records/src/record.mjs';

export const SYNC_PAGE_BYTES = 512 * 1024;
export const LARGE_SYNC_BYTES = 4 * 1024 * 1024;
const PAGE_OPERATIONS = 64;
const VAULT_QUOTA = 1024 * 1024 * 1024;
const LIVE_RECEIPT_QUOTA = 1024 * 1024;
// Keep short outages from causing a duplicate import, but allow another
// installation to recover when the sealing desktop is lost permanently.
const SEAL_WINDOW = 24 * 60 * 60_000;
const PAIR_WINDOW = 5 * 60_000;
const TRANSFER_WINDOW = 2 * 60 * 60_000;
const audioOwners = owner => [owner + ':audio', owner + ':live-audio', owner + ':live-audio-v2'];
const schema = [
  'CREATE TABLE IF NOT EXISTS sync_request_windows (bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS sync_request_expiry ON sync_request_windows(expires)',
  'CREATE TABLE IF NOT EXISTS sync_vaults (owner TEXT PRIMARY KEY, data TEXT NOT NULL, head BIGINT NOT NULL, bytes BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sync_delta (owner TEXT NOT NULL, seq BIGINT NOT NULL, op TEXT NOT NULL, data TEXT NOT NULL, payload_bytes BIGINT, PRIMARY KEY(owner,seq), UNIQUE(owner,op))',
  'CREATE TABLE IF NOT EXISTS sync_audio_window (owner TEXT NOT NULL, sender TEXT NOT NULL, position_no BIGINT NOT NULL, op TEXT NOT NULL, seq BIGINT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(owner,sender,position_no))',
  'CREATE INDEX IF NOT EXISTS sync_audio_window_op ON sync_audio_window(owner,op)',
  'CREATE TABLE IF NOT EXISTS sync_audio_retention (owner TEXT PRIMARY KEY, acknowledged BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sync_audio_confirmed (owner TEXT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(owner,seq))',
  'CREATE TABLE IF NOT EXISTS sync_audio_retired_ops (owner TEXT NOT NULL, op TEXT NOT NULL, seq BIGINT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(owner,op))',
  'CREATE INDEX IF NOT EXISTS sync_audio_receipt_age ON sync_audio_retired_ops(owner,seq)',
  'CREATE TABLE IF NOT EXISTS sync_import_claims (owner TEXT NOT NULL, item TEXT NOT NULL, device TEXT NOT NULL, expires BIGINT NOT NULL, PRIMARY KEY(owner,item))',
  'CREATE INDEX IF NOT EXISTS sync_import_expiry ON sync_import_claims(owner,expires) WHERE expires>0',
  'CREATE TABLE IF NOT EXISTS sync_credentials (owner TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,id))',
  'CREATE TABLE IF NOT EXISTS sync_pairs (owner TEXT NOT NULL, id TEXT NOT NULL, expires BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,id))',
  'CREATE INDEX IF NOT EXISTS sync_pair_expiry ON sync_pairs(owner,expires)',
  'CREATE TABLE IF NOT EXISTS sync_challenges (owner TEXT NOT NULL, purpose TEXT NOT NULL, challenge TEXT NOT NULL, expires BIGINT NOT NULL, PRIMARY KEY(owner,purpose))',
];

export async function createPrivateSyncStore({ root, pool }) {
  const dbPath = pool ? null : join(root, 'private-sync.sqlite');
  const db = pool ? null : new DatabaseSync(dbPath);
  if (db) db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  let readDb = null;
  let sqliteTail = Promise.resolve();
  const run = (connection, sql, params = []) => {
    if (pool) return connection.query(sql, params).then(result => result.rows);
    const values = [];
    const statement = connection.prepare(sql.replace(/\$(\d+)/g, (_match, index) => {
      values.push(params[Number(index) - 1]);
      return '?';
    }));
    return statement.all(...values);
  };
  function serialized(task) {
    const pending = sqliteTail.then(task);
    sqliteTail = pending.catch(() => {});
    return pending;
  }
  // Dedicated read-only WAL connection reads committed snapshots without queueing behind writes.
  const read = pool ? task => task(pool) : task => Promise.resolve().then(() => task(readDb || db));
  const write = pool ? async task => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await task(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } : task => serialized(async () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await task(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
  try {
    await write(async conn => {
      if (pool) await run(conn, "SELECT pg_advisory_xact_lock(hashtext('lingji-private-sync-schema'))");
      for (const sql of schema) await run(conn, sql);
      await run(conn, `CREATE TABLE IF NOT EXISTS sync_audio_receipt_pages (
        owner TEXT NOT NULL, first_op TEXT ${pool ? 'COLLATE "C"' : ''} NOT NULL,
        entries BYTEA NOT NULL, PRIMARY KEY(owner,first_op))`);
      if (pool) await run(conn, 'ALTER TABLE sync_delta ADD COLUMN IF NOT EXISTS numbered INTEGER');
      else if (!(await run(conn, 'PRAGMA table_info(sync_delta)')).some(column => column.name === 'numbered')) {
        await run(conn, 'ALTER TABLE sync_delta ADD COLUMN numbered INTEGER');
      }
      if (pool) {
        await run(conn, 'ALTER TABLE sync_delta ADD COLUMN IF NOT EXISTS payload_bytes BIGINT');
      } else if (!(await run(conn, 'PRAGMA table_info(sync_delta)')).some(column => column.name === 'payload_bytes')) {
        await run(conn, 'ALTER TABLE sync_delta ADD COLUMN payload_bytes BIGINT');
      }
    });
    if (dbPath) {
      readDb = new DatabaseSync(dbPath, { readOnly: true });
      readDb.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON');
    }
  } catch (error) {
    readDb?.close();
    db?.close();
    throw error;
  }
  const decode = row => row && JSON.parse(row.data);
  const fingerprint = data => createHash('sha256').update(data).digest('hex');
  const operationBytes = pool ? 'COALESCE(payload_bytes,octet_length(data))' : 'COALESCE(payload_bytes,length(CAST(data AS BLOB)))';

  async function reclaimAudio(conn, owner, needed) {
    if (needed <= 0) return 0;
    const [checkpoint] = await run(conn, 'SELECT acknowledged FROM sync_audio_retention WHERE owner=$1', [owner]);

    let reclaimed = 0, retired = 0;
    while (reclaimed < needed) {
      const rows = await run(conn, `WITH page AS (
        SELECT seq, ${operationBytes} AS bytes FROM sync_delta WHERE owner=$1 AND
            (seq<=$2 OR seq IN (SELECT seq FROM sync_audio_confirmed WHERE owner=$1)) ORDER BY seq LIMIT $3
      ), eligible AS (
        SELECT seq, COALESCE(SUM(bytes) OVER (ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS earlier_bytes FROM page
      )
        SELECT delta.seq,delta.op,delta.data,delta.numbered FROM eligible JOIN sync_delta AS delta ON delta.owner=$1 AND delta.seq=eligible.seq
        WHERE eligible.earlier_bytes<$4 ORDER BY delta.seq`, [owner, checkpoint?.acknowledged || 0, PAGE_OPERATIONS, needed - reclaimed]);
      if (!rows.length) break;
      const params = [owner];
      const values = [];

      for (const row of rows) {
        reclaimed += Buffer.byteLength(row.data);
        if (row.numbered === 1) continue;
        params.push(row.op, row.seq, fingerprint(row.data));
        values.push(`($1,$${params.length - 2},$${params.length - 1},$${params.length})`);
      }
      // Numbered senders have a retry window. Legacy operations need exact historical fingerprints.
      if (values.length) await run(conn, `INSERT INTO sync_audio_retired_ops(owner,op,seq,fingerprint) VALUES ${values.join(',')}`, params);
      retired += values.length;
      const seqs = rows.map(row => row.seq);
      const ids = seqs.map((_, index) => '$' + (index + 2)).join(',');
      await run(conn, `DELETE FROM sync_delta WHERE owner=$1 AND seq IN (${ids})`, [owner, ...seqs]);
      await run(conn, `DELETE FROM sync_audio_confirmed WHERE owner=$1 AND seq IN (${ids})`, [owner, ...seqs]);
    }
    await compactAudioReceipts(run, conn, owner, retired);
    if (reclaimed > 0) await run(conn, 'UPDATE sync_vaults SET bytes=bytes-$2 WHERE owner=$1', [owner, reclaimed]);
    return reclaimed;
  }

  const reserved = row => Number(row.head) < -Date.now();
  async function canReplaceEmpty(conn, owner, row) {
    if (!row || Number(row.head) > 0 || reserved(row)) return false;
    const associated = await run(conn, `SELECT 1 FROM sync_vaults WHERE owner IN ($2,$3,$4,$5,$7) AND head>0
      UNION ALL SELECT 1 FROM sync_credentials WHERE owner=$1
      UNION ALL SELECT 1 FROM sync_pairs WHERE owner=$1 AND expires>$6 LIMIT 1`, [owner, ...audioOwners(owner), owner + ':live-receipts', Date.now(), owner + ':delta-large']);
    return associated.length === 0;
  }

  // Shared admission is one atomic upsert. Refund only the original window
  // when an authorized share read finishes after a stall.
  const statement = pool ? task => task(pool) : task => serialized(() => task(db));
  let sweepRateAt = 0;
  return {
    reserveRate(bucket, limit, now = Date.now()) {
      return statement(async conn => {
        if (now >= sweepRateAt) {
          sweepRateAt = now + 60000;
          await run(conn, 'DELETE FROM sync_request_windows WHERE expires<=$1', [now]);
        }
        const [entry] = await run(conn, `INSERT INTO sync_request_windows(bucket,hits,expires) VALUES($1,1,$2)
          ON CONFLICT(bucket) DO UPDATE SET
            hits=CASE WHEN sync_request_windows.expires<=$3 THEN 1 ELSE sync_request_windows.hits+1 END,
            expires=CASE WHEN sync_request_windows.expires<=$3 THEN excluded.expires ELSE sync_request_windows.expires END
          WHERE sync_request_windows.expires<=$3 OR sync_request_windows.hits<$4 RETURNING expires`,
        [bucket, now + 60000, now, limit]);
        return entry ? Number(entry.expires) : null;
      });
    },
    releaseRate(bucket, reset) {
      return statement(conn => run(conn,
        'UPDATE sync_request_windows SET hits=hits-1 WHERE bucket=$1 AND expires=$2 AND hits>0', [bucket, reset]));
    },
    vault(owner) {
      return read(async conn => decode((await run(conn, 'SELECT data FROM sync_vaults WHERE owner=$1', [owner]))[0]) ?? null);
    },
    initialize(owner, data) {
      return write(async conn => {
        const rows = await run(conn, 'INSERT INTO sync_vaults(owner,data,head,bytes) VALUES($1,$2,0,0) ON CONFLICT(owner) DO NOTHING RETURNING owner', [owner, JSON.stringify(data)]);
        requireThat(rows.length === 1, 'sync_vault_exists', 409);
        return data;
      });
    },
    emptyUpgradeAvailable(owner) {
      return read(async conn => canReplaceEmpty(conn, owner,
        (await run(conn, 'SELECT head FROM sync_vaults WHERE owner=$1', [owner]))[0]));
    },
    reserveEmptyUpgrade(owner, vaultId) {
      return write(async conn => {
        const [row] = await run(conn, 'SELECT data,head FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [owner]);
        requireThat(decode(row)?.id === vaultId && await canReplaceEmpty(conn, owner, row), 'sync_legacy_history', 409);
        // A reserved empty vault stays readable and cannot accept new ciphertext.
        const fence = -Date.now() - 180_000;
        await run(conn, 'UPDATE sync_vaults SET head=$2 WHERE owner=$1', [owner, fence]);
        return fence;
      });
    },
    releaseEmptyUpgrade(owner, fence) {
      return write(conn => run(conn, 'UPDATE sync_vaults SET head=0 WHERE owner=$1 AND head=$2', [owner, fence]));
    },
    usage(owner, includeReclaimable = false) {
      return read(async conn => {
        const rows = await run(conn, 'SELECT owner,bytes FROM sync_vaults WHERE owner IN ($1,$2,$3,$4,$5)', [owner, ...audioOwners(owner), owner + ':delta-large']);
        const usage = {
          meetings: Number(rows.find(row => row.owner === owner)?.bytes || 0) + Number(rows.find(row => row.owner === owner + ':delta-large')?.bytes || 0),
          audio: rows.filter(row => row.owner !== owner && row.owner !== owner + ':delta-large').reduce((bytes, row) => bytes + Number(row.bytes), 0),
          quota: VAULT_QUOTA,
        };
        if (includeReclaimable) {
          const [result] = await run(conn, `SELECT COALESCE(SUM(${operationBytes}),0) AS bytes
            FROM sync_delta AS audio WHERE audio.owner IN ($1,$2,$3)
            AND (audio.seq <= COALESCE((SELECT acknowledged FROM sync_audio_retention WHERE owner=audio.owner),0)
              OR EXISTS (SELECT 1 FROM sync_audio_confirmed WHERE owner=audio.owner AND seq=audio.seq))`, audioOwners(owner));
          usage.reclaimableAudio = Number(result.bytes);
        }
        return usage;
      });
    },
    async reclaimConfirmedAudio(owner) {
      const page = 4 * 1024 * 1024;
      let reclaimed = 0;
      while (reclaimed < 32 * 1024 * 1024) {
        const bytes = await write(async conn => {
          const [vault] = await run(conn, 'SELECT head FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [owner]);
          requireThat(vault && !reserved(vault), 'sync_vault_unavailable', 404);
          let count = 0;
          for (const stream of audioOwners(owner)) count += await reclaimAudio(conn, stream, page - count);
          return count;
        });
        reclaimed += bytes;
        if (bytes < page) break;
      }
      return { reclaimed };
    },
    push(owner, vaultId, operations, parentOwner, upload) {
      return write(async conn => {
        // Meeting and audio writes share the parent lock and one quota.
        const receipts = parentOwner && owner === parentOwner + ':live-receipts';
        const audio = parentOwner && !receipts && owner !== parentOwner + ':delta-large';
        const account = parentOwner ?? owner;
        const audioStreams = audioOwners(account);
        if (parentOwner) {
          const [parent] = await run(conn, 'SELECT data,head FROM sync_vaults WHERE owner=$1' + (pool ? (receipts ? ' FOR SHARE' : ' FOR UPDATE') : ''), [parentOwner]);
          requireThat(parent && !reserved(parent), 'sync_legacy_history', 409);
          requireThat(decode(parent)?.id === vaultId, 'sync_vault_unavailable', 404);
        }
        const [row] = await run(conn, 'SELECT data,head,bytes FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [owner]);
        requireThat(decode(row)?.id === vaultId, 'sync_vault_unavailable', 404);
        requireThat(!reserved(row), 'sync_legacy_history', 409);
        requireThat(!upload || (audio && owner === parentOwner + ':live-audio-v2'), 'sync_invalid_operations', 400);
        const ordered = upload && await orderedAudioUpload(run, conn, owner, upload, operations);
        const acknowledgements = ordered?.replay ?? [];
        if (ordered) operations = operations.slice(acknowledgements.length);
        if (!operations.length) return { acknowledgements };
        let head = Math.max(0, Number(row.head)), bytes = Number(row.bytes);
        // A full audio journal must still accept receipts for durable desktop audio.
        const other = receipts ? [] : await run(conn, 'SELECT bytes FROM sync_vaults WHERE owner IN ($1,$2,$3,$4,$5) AND owner<>$6', [account, ...audioStreams, account + ':delta-large', owner]);
        let quota = receipts ? LIVE_RECEIPT_QUOTA : VAULT_QUOTA - other.reduce((total, entry) => total + Number(entry.bytes), 0);
        // Read active and recent receipts together. Older entries use a second batched lookup.
        // Account and stream locks above fence concurrent writers.
        const pending = new Map(), existing = new Map();
        const ids = [...new Set(operations.map(operation => operation.id))];
        for (let offset = 0; offset < ids.length; offset += PAGE_OPERATIONS) {
          const page = ids.slice(offset, offset + PAGE_OPERATIONS);
          const where = ' WHERE owner=$1 AND op IN (' + page.map((_, i) => '$' + (i + 2)).join(',') + ')';
          // An older tab can retry the same pending ciphertext without its
          // counter. Check the bounded window by operation ID as well.
          const rows = await run(conn, 'SELECT op,seq,data,NULL AS fingerprint FROM sync_delta' + where
            + (audio ? ' UNION ALL SELECT op,seq,NULL,fingerprint FROM sync_audio_retired_ops' + where : '')
            + (audio && owner === parentOwner + ':live-audio-v2'
              ? ' UNION ALL SELECT op,seq,NULL,fingerprint FROM sync_audio_window' + where : ''), [owner, ...page]);
          for (const row of rows) existing.set(row.op, row);
          if (audio && head >= firstPackedReceipt) await loadAudioReceipts(run, conn, owner, page, existing);
        }
        for (const operation of operations) {
          const data = JSON.stringify(operation);
          const prior = pending.get(operation.id) ?? existing.get(operation.id);
          if (prior) {
            requireThat(prior.data === data || (prior.fingerprint && prior.fingerprint === fingerprint(data)), 'sync_operation_conflict', 409);
            acknowledgements.push({ id: operation.id, seq: Number(prior.seq) });
            continue;
          }
          bytes += Buffer.byteLength(data);
          head++;
          pending.set(operation.id, { seq: head, data });
          acknowledgements.push({ id: operation.id, seq: head });
        }
        if (ordered) await ordered.commit(acknowledgements);
        if (pending.size === 0) return { acknowledgements };
        // Receipts are replayable hints. Never reclaim unconfirmed audio or meetings here.
        if (receipts && bytes > quota) {
          const target = quota - Math.floor(quota / 8);
          while (bytes > target) {
            const oldest = await run(conn, `SELECT seq,${operationBytes} AS bytes FROM sync_delta
              WHERE owner=$1 ORDER BY seq LIMIT 128`, [owner]);
            if (!oldest.length) break;
            let through;
            for (const entry of oldest) {
              through = entry.seq;
              bytes -= Number(entry.bytes);
              if (bytes <= target) break;
            }
            await run(conn, 'DELETE FROM sync_delta WHERE owner=$1 AND seq<=$2', [owner, through]);
          }
        }
        if (!receipts && bytes > quota) {
          if (audio) bytes -= await reclaimAudio(conn, owner, bytes - quota);
          for (const stream of audioStreams) {
            if (bytes <= quota) break;
            if (stream !== owner) quota += await reclaimAudio(conn, stream, bytes - quota);
          }
        }
        requireThat(bytes <= quota, 'sync_quota_exceeded', 413);
        const inserts = [...pending];
        for (let offset = 0; offset < inserts.length; offset += PAGE_OPERATIONS) {
          const params = [owner];
          const values = inserts.slice(offset, offset + PAGE_OPERATIONS).map(([id, operation]) => {
            const i = params.length;
            params.push(operation.seq, id, operation.data, Buffer.byteLength(operation.data));
            return `($1,$${i+1},$${i+2},$${i+3},$${i+4},${ordered ? 1 : 'NULL'})`;
          });
          await run(conn, 'INSERT INTO sync_delta(owner,seq,op,data,payload_bytes,numbered) VALUES ' + values.join(','), params);
        }
        await run(conn, 'UPDATE sync_vaults SET head=$2,bytes=$3 WHERE owner=$1', [owner, head, bytes]);
        return { acknowledgements };
      });
    },
    pull(owner, vaultId, after, extended = false) {
      return read(async conn => {
        const [row] = await run(conn, 'SELECT data,head FROM sync_vaults WHERE owner=$1', [owner]);
        requireThat(decode(row)?.id === vaultId, 'sync_vault_unavailable', 404);
        const head = Math.max(0, Number(row.head));
        requireThat(after <= head, 'sync_invalid_cursor', 409);
        const rows = await run(conn,
          'SELECT seq,data FROM sync_delta WHERE owner=$1 AND seq>$2 AND seq<=$3 ORDER BY seq LIMIT $4',
          [owner, after, head, PAGE_OPERATIONS]);
        const operations = [];
        let bytes = 0;
        for (const next of rows) {
          bytes += Buffer.byteLength(next.data) + 32;
          if (bytes > SYNC_PAGE_BYTES) break;
          operations.push({ ...decode(next), seq: Number(next.seq) });
        }
        const trimmed = rows.length ? Number(rows[0].seq) > after + 1 : after < head;
        const cursor = operations.at(-1)?.seq ?? (trimmed ? head : after);
        const [large] = extended ? await run(conn, 'SELECT head FROM sync_vaults WHERE owner=$1', [owner + ':delta-large']) : [];
        return { operations, cursor, more: cursor < head, ...(trimmed ? { trimmed: true } : {}), ...(extended ? {largeHead: Number(large?.head ?? 0)} : {}) };
      });
    },
    pullSubstream(parentOwner, owner, vaultId, after) {
      return read(async conn => {
        const large = owner === parentOwner + ':delta-large';
        const audio = !large && owner !== parentOwner + ':live-receipts';
        const rows = await run(conn, 'SELECT owner,data,head FROM sync_vaults WHERE owner IN ($1,$2)', [parentOwner, owner]);
        const parent = rows.find(item => item.owner === parentOwner);
        requireThat(decode(parent)?.id === vaultId, 'sync_vault_unavailable', 404);
        const stream = rows.find(item => item.owner === owner);
        if (!stream) {
          requireThat(after === 0, 'sync_cursor_ahead', 409);
          return { operations: [], cursor: 0, more: false, ...(audio ? { acknowledged: 0 } : {}) };
        }
        requireThat(decode(stream)?.id === vaultId, 'sync_vault_unavailable', 404);
        const head = Math.max(0, Number(stream.head));
        requireThat(after <= head, 'sync_invalid_cursor', 409);
        const [checkpoint] = audio ? await run(conn, 'SELECT acknowledged FROM sync_audio_retention WHERE owner=$1', [owner]) : [];
        const deltaRows = await run(conn,
          'SELECT seq,data FROM sync_delta WHERE owner=$1 AND seq>$2 AND seq<=$3 ORDER BY seq LIMIT $4',
          [owner, after, head, large ? 1 : PAGE_OPERATIONS]);
        const operations = [];
        let bytes = 0;
        for (const next of deltaRows) {
          if (operations.length && Number(next.seq) !== operations.at(-1).seq + 1) break;
          bytes += Buffer.byteLength(next.data) + 32;
          if (bytes > (large ? LARGE_SYNC_BYTES : SYNC_PAGE_BYTES)) break;
          operations.push({ ...decode(next), seq: Number(next.seq) });
        }
        const trimmed = deltaRows.length ? Number(deltaRows[0].seq) > after + 1 : after < head;
        const cursor = operations.at(-1)?.seq ?? (trimmed ? head : after);
        return { operations, cursor, more: cursor < head, ...(trimmed ? { trimmed: true } : {}),
          ...(audio ? { acknowledged: Math.min(head, Number(checkpoint?.acknowledged || 0)) } : {}) };
      });
    },
    acknowledgeAudio(owner, vaultId, beforeSeq, parentOwner, confirmedOps = []) {
      return write(async conn => {
        const [parent] = await run(conn, 'SELECT data,head FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [parentOwner]);
        requireThat(decode(parent)?.id === vaultId && !reserved(parent), 'sync_vault_unavailable', 404);
        const [row] = await run(conn, 'SELECT data,head,bytes FROM sync_vaults WHERE owner=$1', [owner]);
        requireThat(row && decode(row)?.id === vaultId, 'sync_vault_unavailable', 404);
        requireThat(beforeSeq <= Number(row.head), 'sync_cursor_ahead', 409);
        if (confirmedOps.length) {
          const ids = confirmedOps.map((_, index) => '$' + (index + 2)).join(',');
          await run(conn, `INSERT INTO sync_audio_confirmed(owner,seq)
            SELECT owner,seq FROM sync_delta WHERE owner=$1 AND op IN (${ids})
            ON CONFLICT(owner,seq) DO NOTHING`, [owner, ...confirmedOps]);
        }
        const [updated] = await run(conn, `INSERT INTO sync_audio_retention(owner,acknowledged) VALUES($1,$2)
          ON CONFLICT(owner) DO UPDATE SET acknowledged=excluded.acknowledged
          WHERE sync_audio_retention.acknowledged<excluded.acknowledged RETURNING acknowledged`, [owner, beforeSeq]);
        const [existing] = updated ? [] : await run(conn, 'SELECT acknowledged FROM sync_audio_retention WHERE owner=$1', [owner]);
        return { acknowledged: Number((updated || existing).acknowledged), bytes: Number(row.bytes) };
      });
    },
    claimImport(owner, vault, item, device, finish, now, inspect = false, prepare = false, release = false) {
      return write(async conn => {
        const [parent] = await run(conn, 'SELECT data,head FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [owner]);
        requireThat(decode(parent)?.id === vault && !reserved(parent), 'sync_vault_unavailable', 404);
        const [current] = await run(conn, 'SELECT device,expires FROM sync_import_claims WHERE owner=$1 AND item=$2', [owner, item]);
        // Explicit proof distinguishes a durable reservation from an older server's temporary lease.
        const owned = prepare ? { state: 'owned', prepared: true } : { state: 'owned' };
        // A sealed import stays assigned. Other devices synchronize its meeting instead of running ASR.
        if (current && Number(current.expires) === 0) {
          return !inspect && !release && current.device === device ? owned : { state: 'complete' };
        }
        if (release) {
          if (current && current.device !== device) return { state: 'busy' };
          await run(conn,'DELETE FROM sync_import_claims WHERE owner=$1 AND item=$2 AND device=$3 AND expires>0',[owner,item,device]);
          return { state: 'busy', released: true };
        }
        let expires = Number(current?.expires ?? 0);
        if (expires === Number.MAX_SAFE_INTEGER) {
          // Give existing reservations a full recovery window from first access.
          expires = now + SEAL_WINDOW;
          await run(conn,'UPDATE sync_import_claims SET expires=$3 WHERE owner=$1 AND item=$2',[owner,item,expires]);
        }
        if (inspect) return { state: current?.device === device && expires > now ? 'owned' : 'busy' };
        if (finish) requireThat(current?.device === device, 'sync_claim_changed', 409);
        if (prepare && current?.device !== device) return { state: 'busy' };
        if (current && current.device !== device && expires > now) return { state: 'busy' };
        // Keep sealed receipts (expires=0) indefinitely. Retire abandoned
        // leases only after a grace period and never remove the current item.
        if (!current) await run(conn,
          'DELETE FROM sync_import_claims WHERE owner=$1 AND expires>0 AND expires<=$2 AND item<>$3',
          [owner, now - 86400000, item]);
        await run(conn, `INSERT INTO sync_import_claims(owner,item,device,expires) VALUES($1,$2,$3,$4)
          ON CONFLICT(owner,item) DO UPDATE SET device=excluded.device, expires=excluded.expires`, [owner,item,device,finish ? 0 : prepare ? now + SEAL_WINDOW : Math.max(expires, now + 5 * 60_000)]);
        return owned;
      });
    },
    saveAuthChallenge(id, payload, now, ttlMs, limit) {
      return write(async conn => {
        if (pool) await run(conn, "SELECT pg_advisory_xact_lock(hashtext('lingji.sync.opaque.capacity'))");
        await run(conn, "DELETE FROM sync_challenges WHERE purpose='opaque-auth' AND expires<=$1", [now]);
        const [count] = await run(conn, "SELECT COUNT(*) AS n FROM sync_challenges WHERE purpose='opaque-auth'", []);
        requireThat(Number(count?.n || 0) < limit, 'authentication_busy', 429);
        await run(conn, "INSERT INTO sync_challenges(owner,purpose,challenge,expires) VALUES($1,'opaque-auth',$2,$3)",
          ['auth:' + id, payload, now + ttlMs]);
      });
    },
    takeAuthChallenge(id, now) {
      return write(async conn => {
        const [row] = await run(conn, "DELETE FROM sync_challenges WHERE owner=$1 AND purpose='opaque-auth' RETURNING challenge,expires", ['auth:' + id]);
        return row && Number(row.expires) > now ? row.challenge : null;
      });
    },
    challenge(owner, purpose, challenge, now) {
      return write(async conn => {
        if (purpose === 'register' || purpose === 'unlock') {
          await run(conn, 'DELETE FROM sync_challenges WHERE owner=$1 AND expires<=$2', [owner, now]);
          purpose += ':' + fingerprint(challenge);
        }
        await run(conn, 'INSERT INTO sync_challenges(owner,purpose,challenge,expires) VALUES($1,$2,$3,$4) ON CONFLICT(owner,purpose) DO UPDATE SET challenge=excluded.challenge,expires=excluded.expires',
          [owner, purpose, challenge, now + 5 * 60_000]);
      });
    },
    takeChallenge(owner, purpose, now, challenge) {
      return write(async conn => {
        if (purpose === 'register' || purpose === 'unlock') {
          if (!challenge) return null;
          purpose += ':' + fingerprint(challenge);
        }
        const [row] = await run(conn, 'DELETE FROM sync_challenges WHERE owner=$1 AND purpose=$2 RETURNING challenge,expires', [owner, purpose]);
        return row && Number(row.expires) > now ? row.challenge : null;
      });
    },
    credentials(owner) {
      return read(async conn => (await run(conn, 'SELECT data FROM sync_credentials WHERE owner=$1 ORDER BY id LIMIT 32', [owner])).map(decode));
    },
    addCredential(owner, credential) {
      return write(async conn => {
        const [row] = await run(conn, 'SELECT data,head FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [owner]);
        requireThat(decode(row), 'sync_vault_unavailable', 404);
        requireThat(!reserved(row), 'sync_legacy_history', 409);
        const existing = await run(conn, 'SELECT id FROM sync_credentials WHERE owner=$1 LIMIT 32', [owner]);
        requireThat(existing.length < 32, 'sync_credential_limit', 409);
        const rows = await run(conn, 'INSERT INTO sync_credentials(owner,id,data) VALUES($1,$2,$3) ON CONFLICT(owner,id) DO NOTHING RETURNING id',
          [owner, credential.id, JSON.stringify(credential)]);
        requireThat(rows.length === 1, 'sync_credential_exists', 409);
      });
    },
    finishAssertion(owner, credential, counter) {
      return write(async conn => {
        const updated = await run(conn,
          'UPDATE sync_credentials SET data=$3 WHERE owner=$1 AND id=$2 AND data=$4 RETURNING id',
          [owner, credential.id, JSON.stringify({ ...credential, counter }), JSON.stringify(credential)]);
        requireThat(updated.length === 1, 'sync_credential_changed', 409);
      });
    },
    startPair(owner, id, hostProof, now, direct = false) {
      return write(async conn => {
        const [vault] = await run(conn, 'SELECT head FROM sync_vaults WHERE owner=$1' + (pool ? ' FOR UPDATE' : ''), [owner]);
        requireThat(vault, 'sync_vault_unavailable', 404);
        requireThat(!reserved(vault), 'sync_legacy_history', 409);
        await run(conn, 'DELETE FROM sync_pairs WHERE owner=$1 AND expires<=$2', [owner, now]);
        const active = await run(conn, 'SELECT id FROM sync_pairs WHERE owner=$1 LIMIT 8', [owner]);
        requireThat(active.length < 8, 'sync_pair_limit', 429);
        const rows = await run(conn, 'INSERT INTO sync_pairs(owner,id,expires,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
        [owner, id, now + PAIR_WINDOW, JSON.stringify({ hostProof, frames: [], direct })]);
        requireThat(rows.length === 1, 'sync_pair_exists', 409);
      });
    },
    closeDirectRoom(owner, id, hostProof) {
      return write(async conn => {
        const [row] = await run(conn, 'SELECT data FROM sync_pairs WHERE owner=$1 AND id=$2' + (pool ? ' FOR UPDATE' : ''), [owner, id]);
        if (!row) return;
        const room = decode(row);
        requireThat(room.direct && room.hostProof === hostProof, 'sync_pair_unavailable', 404);
        await run(conn, 'DELETE FROM sync_pairs WHERE owner=$1 AND id=$2', [owner, id]);
      });
    },
    async pair(owner, id, proof, frame, now, ice = false) {
      if (!frame && !ice) {
        const [row] = await read(conn => run(conn, 'SELECT data,expires FROM sync_pairs WHERE owner=$1 AND id=$2', [owner, id]));
        requireThat(row && Number(row.expires) > now, 'sync_pair_unavailable', 404);
        const room = decode(row);
        requireThat(proof === room.hostProof || proof === room.guestProof, 'sync_pair_unavailable', 404);
        if (!room.transferUntil || Number(row.expires) - now >= 45_000) return { frames: room.frames, expires: Number(row.expires) };
      }
      return write(async conn => {
        const [row] = await run(conn, 'SELECT data,expires FROM sync_pairs WHERE owner=$1 AND id=$2' + (pool ? ' FOR UPDATE' : ''), [owner, id]);
        requireThat(row && Number(row.expires) > now, 'sync_pair_unavailable', 404);
        const data = decode(row);
        const { hostProof, guestProof, frames, direct } = data;
        if (ice && !direct) return null;
        const host = proof === hostProof;
        // A guest claims an invitation with the first OPAQUE request. The host must verify the handshake.
        const claim = !host && !guestProof && (ice || frame?.step === 1);
        requireThat(host || proof === guestProof || claim, 'sync_pair_unavailable', 404);
        let changed = false;
        if (frame) {
          requireThat(direct || (frame.step <= 4 && frame.data.length <= 6000), 'sync_invalid_pair_frame', 400);
          requireThat((frame.step % 2 === 0) === host, 'sync_pair_role', 403);
          const previous = frames[frame.step - 1];
          if (previous) requireThat(previous === frame.data, 'sync_pair_replay', 409);
          else {
            requireThat(frame.step === frames.length + 1, 'sync_pair_order', 409);
            frames.push(frame.data);
          if (direct && frame.step === 2) data.transferUntil = now + TRANSFER_WINDOW;
            changed = true;
          }
        }
        if (claim) {
          data.guestProof = proof;
          changed = true;
        }
        let expires = Number(row.expires);
        if (data.transferUntil && expires - now < 45_000) {
          expires = Math.max(expires, Math.min(data.transferUntil, now + 90_000));
        }
        if (changed || expires !== Number(row.expires)) {
          await run(conn, 'UPDATE sync_pairs SET data=$3,expires=$4 WHERE owner=$1 AND id=$2',
            [owner, id, JSON.stringify(data), expires]);
        }
      if (ice) return { expires: data.transferUntil ?? expires + TRANSFER_WINDOW, role: host ? 'receiver' : 'sender' };
        return { frames, expires };
      });
    },
    close: () => serialized(() => { readDb?.close(); readDb = null; db?.close(); }),
  };
}
