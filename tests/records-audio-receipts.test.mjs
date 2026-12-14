import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createPrivateSyncStore } from '../services/records/src/private-sync-store.mjs';

const databaseUrl = process.env.RECORD_TEST_DATABASE_URL;
for (const postgres of [false, true]) {
  test((postgres ? 'Postgres' : 'SQLite') + ' reclaimed audio keeps exact replay, conflicts and gaps across page splits and restart',
    { skip: postgres && !databaseUrl }, async t => {
      const id = randomUUID(), owner = 'receipt-test-' + id, stream = owner + ':live-audio-v2';
      const root = await mkdtemp(join(tmpdir(), 'audio-receipts-'));
      let pool, db, store;
      if (postgres) {
        assert.match(new URL(databaseUrl).pathname, /test/i);
        const { Pool } = await import('pg');
        pool = new Pool({ connectionString: databaseUrl });
      }
      t.after(async () => {
        await store?.close();
        db?.close();
        if (pool) {
          for (const table of ['sync_audio_window', 'sync_audio_receipt_pages', 'sync_audio_retired_ops', 'sync_audio_confirmed',
            'sync_audio_retention', 'sync_delta', 'sync_vaults']) {
            await pool.query('DELETE FROM ' + table + ' WHERE owner IN ($1,$2)', [owner, stream]);
          }
          await pool.end();
        }
        await rm(root, { recursive: true, force: true });
      });
      store = await createPrivateSyncStore({ root, pool });
      if (!pool) db = new DatabaseSync(join(root, 'private-sync.sqlite'));
      const query = async sql => pool ? (await pool.query(sql, [stream])).rows : db.prepare(sql.replace('$1', '?')).all(stream);
      const count = async table => Number((await query('SELECT count(*) AS n FROM ' + table + ' WHERE owner=$1'))[0].n);
      await store.initialize(owner, { id });
      await store.initialize(stream, { id });
      const push = ops => store.push(stream, id, ops, owner);
      const ops = Array.from({ length: 3585 }, (_, i) => ({ id: randomUUID(), body: String(i) }));
      for (let start = 0; start < 3584; start += 64) {
        await push(ops.slice(start, start + 64));
        if ((start + 64) % 512 !== 0) continue;
        await store.acknowledgeAudio(stream, id, start + 64, owner);
        if (db && start + 64 === 1536) {
          db.exec("CREATE TRIGGER fail_purge BEFORE DELETE ON sync_audio_retired_ops BEGIN SELECT RAISE(ABORT, 'fail_purge'); END");
          await assert.rejects(store.reclaimConfirmedAudio(owner), /fail_purge/);
          assert.equal(await count('sync_audio_receipt_pages'), 0);
          assert.equal(await count('sync_delta'), 512);
          db.exec('DROP TRIGGER fail_purge');
        }
        await store.reclaimConfirmedAudio(owner);
      }
      assert.equal(await count('sync_audio_retired_ops'), 1024);
      const pages = await query('SELECT first_op,entries FROM sync_audio_receipt_pages WHERE owner=$1 ORDER BY first_op');
      assert.equal(pages[0].first_op, '');
      assert.ok(pages.every(page => page.entries.length <= 128 * 56 + 32));
      assert.equal(pages.reduce((n, page) => n + page.entries.length - 32, 0), 2560 * 56);
      await store.close();
      store = await createPrivateSyncStore({ root, pool });
      for (let i = 3584; i > 0; i -= 64) {
        const group = ops.slice(i - 64, i).reverse();
        assert.deepEqual((await push(group)).acknowledgements, group.map(({ id }, j) => ({ id, seq: i - j })));
      }
      await assert.rejects(push([ops[3584], { ...ops[0], body: 'conflict' }]), /sync_operation_conflict/);
      assert.equal(await count('sync_delta'), 0);
      const fresh = { id: randomUUID(), body: 'confirmed' };
      assert.deepEqual((await push([ops[0], ops[3584], fresh])).acknowledgements.map(item => item.seq), [1, 3585, 3586]);
      await store.acknowledgeAudio(stream, id, 0, owner, [fresh.id]);
      await store.reclaimConfirmedAudio(owner);
      assert.equal(await count('sync_delta'), 1);
      assert.equal((await push([ops[3584]])).acknowledgements[0].seq, 3585);
      const sender = randomUUID();
      const page = Array.from({ length: 97 }, (_, i) => ({ id:randomUUID(), body:'numbered'+i }));
      const ordered = (first, ops) => store.push(stream,id,ops,owner,{sender,first});
      const start = await ordered(1,page.slice(0,32));
      assert.deepEqual(await ordered(1,page.slice(0,32)),start);
      await assert.rejects(ordered(32,[page[1]]), /sync_operation_conflict/);
      await assert.rejects(ordered(34,[page[33]]), /sync_upload_out_of_order/);
      const overlap = await ordered(17,page.slice(16,64));
      assert.deepEqual(overlap.acknowledgements.slice(0,16),start.acknowledgements.slice(16));
      const end=await ordered(65,page.slice(64));
      await store.acknowledgeAudio(stream,id,end.acknowledgements.at(-1).seq,owner);
      const old=await count('sync_audio_retired_ops');
      await store.reclaimConfirmedAudio(owner);
      assert.equal(await count('sync_audio_retired_ops'),old+1+page.length);
      assert.equal(await count('sync_delta'),0);
      await store.close();store=await createPrivateSyncStore({root,pool});
      await assert.rejects(ordered(1,[page[0]]),/sync_upload_out_of_order/);
      const recent=await ordered(34,page.slice(33));
      assert.equal(recent.acknowledgements.length,64);
      assert.deepEqual(recent.acknowledgements.slice(-33),end.acknowledgements);
      assert.equal(await count('sync_audio_window'),64);
      assert.deepEqual(await push(page.slice(33)),recent);
      assert.deepEqual(await push(page.slice(0,32)),start);
      await assert.rejects(push([{...page[0],body:'replaced after retirement'}]), /sync_operation_conflict/);
      const restored = randomUUID();
      assert.deepEqual(await store.push(stream,id,page.slice(0,32),owner,{sender:restored,first:1}),start);
      await assert.rejects(push([{...page[96],body:'replaced'}]),/sync_operation_conflict/);
      const alternate = randomUUID();
      assert.deepEqual(await store.push(stream,id,page.slice(64),owner,{sender:alternate,first:1}),end);
      assert.equal(await count('sync_audio_window'),129);
      assert.deepEqual(await ordered(65,page.slice(64)),end);
      assert.equal(await count('sync_delta'),0);
      // Enough numbered frames to put older UUIDs beyond both the sender
      // window and the hot row limit, including after a service restart.
      const more=Array.from({length:512},(_,i)=>({id:randomUUID(),body:'later'+i}));
      let last;
      for(let offset=0;offset<more.length;offset+=64)
        last=(await ordered(98+offset,more.slice(offset,offset+64))).acknowledgements.at(-1).seq;
      await store.acknowledgeAudio(stream,id,last,owner);
      await store.reclaimConfirmedAudio(owner);
      assert.equal(await count('sync_audio_retired_ops'),old+1+page.length);
      const packed=await query('SELECT entries FROM sync_audio_receipt_pages WHERE owner=$1');
      assert.equal(packed.reduce((n,p)=>n+p.entries.length-32,0),3072*56);
      await store.close();store=await createPrivateSyncStore({root,pool});
      assert.deepEqual(await push(page.slice(0,32)),start);
      await assert.rejects(push([{...page[0],body:'replaced after compaction'}]),/sync_operation_conflict/);
      assert.equal(await count('sync_delta'),0);
      if (db) {
        db.prepare('UPDATE sync_audio_receipt_pages SET entries=zeroblob(88) WHERE owner=?').run(stream);
        await assert.rejects(push([ops[0]]), /Invalid audio receipt page/);
        assert.equal(await count('sync_delta'), 0);
      }
    });
}
