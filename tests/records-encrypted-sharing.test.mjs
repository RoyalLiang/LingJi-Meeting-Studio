import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptShare, decryptShare, normalizeEncryptedEnvelope, shareFingerprint } from '../packages/records/src/encrypted-share.mjs';
import { encryptedShareRoute, retentionQueries } from '../apps/site/src/encrypted-shares.mjs';
import { createSiteWorker } from '../apps/site/src/worker.mjs';
import { createPublishedContent } from '../packages/records/src/published-content.mjs';
import { exampleContent } from '../apps/site/src/example.mjs';
import { createEncryptedSharing } from '../services/records/src/encrypted-sharing.mjs';
import { createRepository } from '../services/records/src/repository.mjs';
import { createRecord, digest } from '../packages/records/src/record.mjs';
import { createRecordServer } from '../services/records/src/server.mjs';

async function relay(t, env = {}, seed) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(await readFile(new URL('../apps/site/migrations/0001_shares.sql', import.meta.url), 'utf8'));
  sqlite.exec(await readFile(new URL('../apps/site/migrations/0002_encrypted_shares.sql', import.meta.url), 'utf8'));
  sqlite.exec(await readFile(new URL('../apps/site/migrations/0003_encrypted_share_checks.sql', import.meta.url), 'utf8'));
  seed?.(sqlite);
  sqlite.exec(await readFile(new URL('../apps/site/migrations/0004_encrypted_share_retention.sql', import.meta.url), 'utf8'));
  let loseResponse = false;
  const db = { withSession() { return this; }, prepare(sql) { return { bind(...args) { return { async first() { return sqlite.prepare(sql).get(...args); }, async run() { const result = sqlite.prepare(sql).run(...args); if (loseResponse && sql.startsWith('INSERT')) { loseResponse = false; throw Error('response lost'); } return { meta: { changes: Number(result.changes) } }; } }; } }; } };
  const call = (path, method = 'GET', value, ip = '192.0.2.1') => encryptedShareRoute(new Request('https://fixture.invalid' + path, { method, headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip }, ...(value ? { body: JSON.stringify(value) } : {}) }), { ...env, DB: db, ASSETS: { fetch: async () => new Response(await readFile(new URL('../apps/site/public/encrypted.html', import.meta.url), 'utf8')) } });
  return { sqlite, call, db, loseNextCommit() { loseResponse = true; } };
}
const wire = encrypted => ({ requestId: crypto.randomUUID(), token: encrypted.token, revokeToken: encrypted.revokeToken, envelope: encrypted.envelope });

test('operator revocation by public report reference disables encrypted payload and status without its key', async t => {
  const remote = await relay(t), encrypted = await encryptShare(exampleContent);
  await remote.call('/api/encrypted-shares', 'POST', wire(encrypted));
  const reference = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encrypted.token))).toString('hex');
  remote.sqlite.prepare('UPDATE encrypted_shares SET revoked_at=COALESCE(revoked_at,unixepoch()*1000),payload=NULL WHERE token_hash=?').run(reference);
  for (const suffix of ['', '/status']) await assert.rejects(remote.call('/api/encrypted-shares/' + encrypted.token + suffix), {code: 'share_expired_or_revoked'});
  assert.equal(remote.sqlite.prepare('SELECT payload FROM encrypted_shares WHERE token_hash=?').get(reference).payload, null);
});
const record = () => ({ ...createRecord('owner-a', { title: exampleContent.title }), id: exampleContent.sourceRecordId, capture: 'completed', minutes: structuredClone(exampleContent.minutes), segments: [], notes: 'never share this note' });

test('AES-GCM roundtrip rejects changed content, a wrong key, a different link and oversized input', async () => {
  const encrypted = await encryptShare(exampleContent);
  assert.equal((await decryptShare(encrypted.envelope, encrypted.key, encrypted.token)).title, exampleContent.title);
  assert.doesNotMatch(JSON.stringify(encrypted.envelope), /上线|验证|sourceRecordId/);
  const other = await encryptShare(exampleContent);
  await assert.rejects(decryptShare(encrypted.envelope, other.key, encrypted.token), { code: 'share_decryption_failed' });
  await assert.rejects(decryptShare(encrypted.envelope, encrypted.key, other.token), { code: 'share_decryption_failed' });
  const changed = { ...encrypted.envelope, ciphertext: (encrypted.envelope.ciphertext[0] === 'A' ? 'B' : 'A') + encrypted.envelope.ciphertext.slice(1) };
  await assert.rejects(decryptShare(changed, encrypted.key, encrypted.token), { code: 'share_decryption_failed' });
  assert.throws(() => normalizeEncryptedEnvelope({ ...encrypted.envelope, key: encrypted.key }));
  const huge = structuredClone(exampleContent); huge.minutes.sections = Array.from({ length: 9 }, () => ({ heading: 'x', items: [{ text: 'x'.repeat(95000), evidence: [] }] }));
  await assert.rejects(encryptShare(huge), { code: 'encrypted_share_too_large' });
});

test('anonymous relay stores only ciphertext, retries a committed insert, and requires the separate revoke capability', async t => {
  const remote = await relay(t), encrypted = await encryptShare(exampleContent), body = wire(encrypted);
  remote.loseNextCommit();
  const created = await remote.call('/api/encrypted-shares', 'POST', body);
  assert.equal(created.status, 200);
  const first = await created.json(), duplicate = await (await remote.call('/api/encrypted-shares', 'POST', body)).json();
  assert.deepEqual(first, duplicate);
  assert.equal(remote.sqlite.prepare('SELECT COUNT(*) AS n FROM encrypted_shares').get().n, 1);
  const stored = JSON.stringify(remote.sqlite.prepare('SELECT * FROM encrypted_shares').get());
  for (const secret of [encrypted.key, encrypted.token, encrypted.revokeToken, exampleContent.title, exampleContent.sourceRecordId]) assert.ok(!stored.includes(secret));
  const read = await remote.call('/api/encrypted-shares/' + encrypted.token);
  assert.equal(read.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await decryptShare((await read.json()).envelope, encrypted.key, encrypted.token)).title, exampleContent.title);
  await assert.rejects(remote.call('/api/encrypted-shares/' + encrypted.token, 'DELETE', { requestId: body.requestId, revokeToken: encrypted.key }), { status: 404 });
  const conflict = { ...body, envelope: (await encryptShare(exampleContent)).envelope };
  await assert.rejects(remote.call('/api/encrypted-shares', 'POST', conflict), { status: 409 });
  assert.equal((await remote.call('/api/encrypted-shares/' + encrypted.token, 'DELETE', { requestId: body.requestId, revokeToken: encrypted.revokeToken })).status, 200);
  assert.equal(remote.sqlite.prepare('SELECT payload FROM encrypted_shares').get().payload, null);
  await assert.rejects(remote.call('/api/encrypted-shares/' + encrypted.token), { status: 404 });
  await assert.rejects(remote.call('/api/encrypted-shares', 'POST', body), { status: 410 });
});

test('relay enforces expiry, hourly upload limits and bounded envelopes without plaintext acceptance', async t => {
  const remote = await relay(t);
  await assert.rejects(remote.call('/api/encrypted-shares', 'POST', { ...wire(await encryptShare(exampleContent)), content: exampleContent }), { status: 400 });
  let last;
  for (let index = 0; index < 20; index++) { last = await encryptShare(exampleContent); assert.equal((await remote.call('/api/encrypted-shares', 'POST', wire(last))).status, 201); }
  await assert.rejects(remote.call('/api/encrypted-shares', 'POST', wire(await encryptShare(exampleContent))), { status: 429 });
  remote.sqlite.prepare('UPDATE encrypted_shares SET expires_at=1').run();
  await assert.rejects(remote.call('/api/encrypted-shares/' + last.token + '/status'), { status: 404 });
  assert.equal((await remote.call('/api/encrypted-shares', 'POST', wire(await encryptShare(exampleContent)), '192.0.2.2')).status, 201);
  assert.equal(remote.sqlite.prepare('SELECT COUNT(*) AS n FROM encrypted_shares WHERE expires_at=1 AND payload IS NOT NULL').get().n, 0);
});

test('a persistent revocation tombstone prevents a delayed create from reviving an unknown upload', async t => {
  const remote = await relay(t), encrypted = await encryptShare(exampleContent), body = wire(encrypted);
  remote.loseNextCommit();
  const revoked = await remote.call('/api/encrypted-shares/' + encrypted.token, 'DELETE', { requestId: body.requestId, revokeToken: encrypted.revokeToken });
  assert.equal(revoked.status, 200);
  await assert.rejects(remote.call('/api/encrypted-shares', 'POST', body), { status: 410 });
  assert.equal(remote.sqlite.prepare('SELECT payload FROM encrypted_shares').get().payload, null);
  await assert.rejects(remote.call('/api/encrypted-shares/' + encrypted.token), { status: 404 });
});

test('content changes invalidate confirmation and old pending snapshots cannot be retried under a new preview', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-share-fence-')), repo = await createRepository({ root, databaseUrl: '' });
  t.after(async () => { await repo.close(); await rm(root, { recursive: true, force: true }); });
  let calls = 0;
  const sharing = createEncryptedSharing(repo, { fetcher: async () => { calls++; throw Error('unknown network outcome'); } });
  const source = record(), requestId = crypto.randomUUID(), fingerprint = await shareFingerprint(createPublishedContent(source, 'minutes'));
  const input = { requestId, scope: 'minutes', confirmed: true, fingerprint };
  await assert.rejects(sharing.create('owner-a', source, { ...input, fingerprint: 'a'.repeat(64) }), { code: 'share_content_changed' });
  assert.equal(calls, 0);
  await assert.rejects(sharing.create('owner-a', source, input), { code: 'encrypted_share_unavailable' });
  source.minutes.sections[0].items[0].text = '修订后不再包含先前内容';
  const current = await shareFingerprint(createPublishedContent(source, 'minutes'));
  await assert.rejects(sharing.create('owner-a', source, { ...input, fingerprint: current }), { code: 'share_content_changed' });
  assert.equal(calls, 1, 'changed content does not upload the old envelope');
  const pending = (await repo.list('encrypted-share'))[0];
  const unavailable = createEncryptedSharing(repo, { fetcher: async () => Response.json({ error: 'not_found' }, { status: 404 }) });
  await assert.rejects(unavailable.revoke('owner-a', source.id, pending.id), { code: 'encrypted_share_missing' });
  assert.ok((await repo.get(pending.id)).sealedKeys, 'unconfirmed revocation retains management capability');
  assert.equal((await repo.get(pending.id)).revoked, false);
});

test('client persists the original key before upload, recovers from unknown outcomes, isolates owners and revokes after restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-encrypted-')), repo = await createRepository({ root, databaseUrl: '' }), remote = await relay(t);
  t.after(async () => { await repo.close(); await rm(root, { recursive: true, force: true }); });
  const requests = []; let lost = true;
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body); requests.push(body);
    const result = await remote.call(new URL(url).pathname, init.method, body);
    if (lost) { lost = false; throw Error('lost after commit'); }
    return result;
  };
  const sharing = createEncryptedSharing(repo, { fetcher }), source = record(), input = { requestId: crypto.randomUUID(), scope: 'minutes', confirmed: true, fingerprint: await shareFingerprint(createPublishedContent(source, 'minutes')) };
  await assert.rejects(sharing.create('owner-a', source, { ...input, confirmed: false }), { status: 400 });
  await assert.rejects(sharing.create('owner-a', source, input), { code: 'encrypted_share_unavailable' });
  const pending = (await repo.list('encrypted-share'))[0];
  assert.ok(pending.sealedKeys && pending.envelope);
  assert.equal(pending.key, undefined); assert.equal(pending.revokeToken, undefined);
  const link = await sharing.create('owner-a', source, input);
  assert.deepEqual(requests[0], requests[1]);
  const key = link.url.split('#')[1];
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(requests).includes(key));
  assert.ok(!JSON.stringify(requests).includes('never share this note'));
  assert.equal((await sharing.list('owner-a', source.id))[0].url, link.url);
  assert.equal((await sharing.list('owner-b', source.id)).length, 0);
  await assert.rejects(sharing.create('owner-b', source, input), { status: 404 });
  assert.equal((await repo.get(link.id)).envelope, undefined);
  await repo.change(link.id, current => {
    delete current.sealedKeys; current.key = key; current.revokeToken = requests[0].revokeToken;
  });
  const reopened = createEncryptedSharing(repo, { fetcher });
  assert.equal((await reopened.list('owner-a', source.id))[0].url, link.url);
  assert.ok((await repo.get(link.id)).sealedKeys);
  assert.equal((await repo.get(link.id)).key, undefined);
  await reopened.revoke('owner-a', source.id, link.id);
  assert.equal((await repo.get(link.id)).sealedKeys, undefined);
  assert.equal((await sharing.list('owner-a', source.id))[0].revoked, true);
});

test('Record API protects anonymous-relay creation with local identity, ownership, CSRF and explicit confirmation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-share-http-')), remote = await relay(t);
  const app = await createRecordServer({ root, databaseUrl: '', port: 0, encryptedSharing: { fetcher: (url, init) => remote.call(new URL(url).pathname, init.method, JSON.parse(init.body)) } });
  const address = await app.start(), base = `http://127.0.0.1:${address.port}/api`;
  t.after(async () => { await app.stop(); await rm(root, { recursive: true, force: true }); });
  const registration = await fetch(base + '/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'share@example.test', password: 'fixture-password' }) });
  const account = await registration.json(), headers = { Cookie: registration.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json', 'X-CSRF-Token': account.csrf };
  const source = record(); source.id = crypto.randomUUID(); source.owner = `user:${digest('share@example.test')}`; await app.repo.insert(source);
  const path = base + '/records/' + source.id + '/encrypted-shares', body = JSON.stringify({ requestId: crypto.randomUUID(), scope: 'minutes', confirmed: true, fingerprint: await shareFingerprint(createPublishedContent(source, 'minutes')) });
  assert.equal((await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 401);
  assert.equal((await fetch(path, { method: 'POST', headers: { ...headers, 'X-CSRF-Token': 'wrong' }, body })).status, 403);
  const created = await fetch(path, { method: 'POST', headers, body }); assert.equal(created.status, 200);
  const link = await created.json(); assert.match(link.url, /^https:\/\/rookiecode.com\/s\/[A-Za-z0-9_-]{43}#[A-Za-z0-9_-]{43}$/);
  assert.equal((await fetch(path + '/' + encodeURIComponent(link.id), { method: 'DELETE', headers })).status, 200);
});

test('deployment probe creates, decrypts and revokes only its own encrypted fixture', async t => {
  const { verifyEncryptedSite } = await import('../scripts/verify-encrypted-site.mjs');
  const remote = await relay(t);
  const fetcher = async (url, options = {}) => {
    if (new URL(url).pathname === '/encrypted-reader.js') return new Response(await readFile(new URL('../apps/site/src/encrypted-reader.mjs', import.meta.url), 'utf8'), { headers: { 'Content-Type': 'application/javascript' } });
    try { return await remote.call(new URL(url).pathname, options.method || 'GET', options.body ? JSON.parse(options.body) : undefined); }
    catch (error) { return Response.json({ error: error.code }, { status: error.status || 500 }); }
  };
  assert.deepEqual(await verifyEncryptedSite('https://fixture.invalid', fetcher), { anonymousCreate: true, idempotency: true, readerShell: true, readerBundle: true, ciphertextOnly: true, payloadDecrypted: true, expiry: true, revoked: true });
  const row = remote.sqlite.prepare('SELECT payload,revoked_at FROM encrypted_shares').get();
  assert.equal(row.payload, null); assert.ok(row.revoked_at);
});

test('deployment probe rejects missing or HTML reader bundle and revokes its uploaded content', async t => {
  const { verifyEncryptedSite } = await import('../scripts/verify-encrypted-site.mjs');
  for (const response of [() => new Response('', { status: 404 }), () => new Response('<html>fallback</html>', { headers: { 'Content-Type': 'text/html' } }), () => { throw Error('Fixture bundle network failure'); }]) {
    const remote = await relay(t);
    const fetcher = async (url, options = {}) => {
      if (new URL(url).pathname === '/encrypted-reader.js') return response();
      try { return await remote.call(new URL(url).pathname, options.method || 'GET', options.body ? JSON.parse(options.body) : undefined); }
      catch (error) { return Response.json({ error: error.code }, { status: error.status || 500 }); }
    };
    await assert.rejects(verifyEncryptedSite('https://fixture.invalid', fetcher), /bundle unavailable|incorrect MIME|network failure/);
    const row = remote.sqlite.prepare('SELECT payload,revoked_at FROM encrypted_shares').get();
    assert.equal(row.payload, null); assert.ok(row.revoked_at);
  }
});

test('optional human verification binds anonymous creation and pending revocation to one share', async t => {
  const remote = await relay(t, { SHARE_TURNSTILE_SITE_KEY: 'fixture-public', SHARE_TURNSTILE_SECRET_KEY: 'fixture-secret' });
  const encrypted = await encryptShare(exampleContent), body = wire(encrypted);
  const root = await mkdtemp(join(tmpdir(), 'lingji-share-check-')), repo = await createRepository({root, databaseUrl:''});
  t.after(async () => { await repo.close(); await rm(root, { recursive: true, force: true }); });
  const fetcher = async (url, init) => {
    try { return await remote.call(new URL(url).pathname, init.method, JSON.parse(init.body)); }
    catch (error) { return Response.json({error:error.code}, {status:error.status}); }
  };
  const { verifyEncryptedSite } = await import('../scripts/verify-encrypted-site.mjs');
  const smokeFetch = async (url, init) => {
    try { return await remote.call(new URL(url).pathname, init.method || 'GET', init.body && JSON.parse(init.body)); }
    catch (error) { return Response.json({error:error.code}, {status:error.status}); }
  };
  assert.deepEqual(await verifyEncryptedSite('https://fixture.invalid', smokeFetch, true),
    { humanVerificationRequired:true, challengePage:true, unpublishedUntilVerified:true });
  const sharing = createEncryptedSharing(repo, { fetcher, origin:'https://fixture.invalid' });
  const source = record(), input = { scope:'minutes', confirmed:true, requestId:crypto.randomUUID(), fingerprint:await shareFingerprint(createPublishedContent(source, 'minutes')) };
  await assert.rejects(sharing.create('owner-a',source,input), {code:'encrypted_share_check_required'});
  const [pending] = await sharing.list('owner-a',source.id), path = new URL(pending.verificationUrl).pathname;
  const id = path.split('/').at(-1);
  assert.match(id,/^[a-f0-9]{64}$/);
  await assert.rejects(sharing.revoke('owner-a',source.id,pending.id), {code:'encrypted_share_check_required'});
  const page = await remote.call(path);
  assert.match(await page.text(),/fixture-public/);
  let result = { success:true, hostname:'fixture.invalid', action:'encrypted_share', cdata:'wrong' };
  t.mock.method(globalThis,'fetch',async (url, options) => {
    assert.equal(url,'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(options.body.get('secret'),'fixture-secret');
    assert.equal(options.body.get('remoteip'),'192.0.2.1');
    return Response.json(result);
  });
  await assert.rejects(remote.call(path,'POST',{token:'sample'}), {status:403});
  result = {...result,cdata:id};
  assert.equal((await remote.call(path,'POST',{token:'sample'})).status,200);
  await assert.rejects(remote.call('/api/encrypted-shares','POST',body), {status:428});
  await assert.rejects(sharing.create('owner-a',source,input), {status:410});
  assert.deepEqual(await sharing.revoke('owner-a',source.id,pending.id),{revoked:true});
  const fresh = {...input,requestId:crypto.randomUUID()};
  await assert.rejects(sharing.create('owner-a',source,fresh),{status:428});
  const next=(await sharing.list('owner-a',source.id)).find(link=>link.requestId===fresh.requestId);
  const nextPath=new URL(next.verificationUrl).pathname;
  result={...result,cdata:nextPath.split('/').at(-1)};
  assert.equal((await remote.call(nextPath,'POST',{token:'sample'})).status,200);
  const published = await sharing.create('owner-a',source,fresh);
  assert.ok(published.url); assert.equal(published.verificationUrl,undefined);
  remote.sqlite.exec('DELETE FROM encrypted_share_checks');
  assert.equal((await remote.call('/api/encrypted-shares/'+published.url.split('/s/')[1].split('#')[0])).status,200);
  assert.deepEqual(await sharing.revoke('owner-a',source.id,published.id),{revoked:true});
});

test('share status reads do not exhaust revocation and cleanup preserves replay safety', async t => {
  const remote=await relay(t), body=wire(await encryptShare(exampleContent)), path='/api/encrypted-shares/'+body.token;
  await remote.call('/api/encrypted-shares','POST',body,'192.0.2.42');
  const row=remote.sqlite.prepare('SELECT * FROM encrypted_shares').get();
  assert.notEqual(row.creator_hash,Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('192.0.2.42'))).toString('hex'));
  for(let i=0;i<125;i++)assert.equal((await remote.call(path+'/status','GET',undefined,'192.0.2.42')).status,200);
  assert.equal((await remote.call(path,'DELETE',{requestId:body.requestId,revokeToken:body.revokeToken},'192.0.2.42')).status,200);
  remote.sqlite.exec('UPDATE encrypted_shares SET created_at=1,expires_at=2');
  await remote.call('/api/encrypted-shares','POST',wire(await encryptShare(exampleContent)));
  assert.equal(remote.sqlite.prepare('SELECT creator_hash FROM encrypted_shares WHERE id=?').get(row.id).creator_hash,'');
  await assert.rejects(remote.call('/api/encrypted-shares','POST',body),{status:410});
});

test('failed pending upload does not block a racing revoke or allow new retries after local cancellation', async t => {
  const root=await mkdtemp(join(tmpdir(),'lingji-revoke-')), repo=await createRepository({root,databaseUrl:''});
  t.after(async()=>{await repo.close();await rm(root,{recursive:true,force:true});});
  let calls=0;
  const sharing=createEncryptedSharing(repo,{fetcher:async()=>{calls++;throw Error('offline');}});
  const source=record(),requestId=crypto.randomUUID(),id='encrypted-share:'+requestId;
  const input={requestId,scope:'minutes',confirmed:true,fingerprint:await shareFingerprint(createPublishedContent(source,'minutes'))};
  const attempt=sharing.create('owner-a',source,input);
  await Promise.all([assert.rejects(attempt,{code:'encrypted_share_unavailable'}),assert.rejects(sharing.revoke('owner-a',source.id,id),{code:'encrypted_share_unavailable'})]);
  assert.equal(calls,2);
  const item=await repo.get(id);
  assert.equal(item.envelope,undefined);assert.ok(item.sealedKeys);
  assert.ok((await sharing.list('owner-a',source.id))[0].cancellationPending);
  await assert.rejects(sharing.create('owner-a',source,input),{code:'share_expired_or_revoked'});
  await repo.change(id,value=>{value.expires=Date.now()-1;delete value.cancellationPending;});
  assert.equal((await sharing.list('owner-a',source.id))[0].url,undefined);
});

test('rate limiter retains active per-client limits at capacity and expires old entries',async()=>{
  const {requestBudget}=await import('../apps/site/src/request-limit.mjs');
  const reserve=requestBudget(1,1),req=ip=>new Request('https://test.invalid',{headers:{'cf-connecting-ip':ip}});
  assert.ok(reserve(req('a'),1));assert.equal(reserve(req('a'),2),null);
  assert.ok(reserve(req('b'),3));assert.equal(reserve(req('a'),4),null);
  assert.ok(reserve(req('c'),60002));
});

test('reaching the pending quota ignores deleted meetings but still counts active ones',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lingji-pending-quota-')),repo=await createRepository({root,databaseUrl:''});
  t.after(async()=>{await repo.close();await rm(root,{recursive:true,force:true});});
  const source=record(),previous=record();previous.id=crypto.randomUUID();await repo.insert(previous);
  for(let i=0;i<20;i++)await repo.insert({kind:'encrypted-share',id:'encrypted-share:'+crypto.randomUUID(),
    recordId:previous.id,owner:'owner-a',createdAt:Date.now(),requestId:crypto.randomUUID()});
  let requests=0;
  const sharing=createEncryptedSharing(repo,{fetcher:async()=>{requests++;throw new Error('test network unavailable');}});
  const input={scope:'minutes',requestId:crypto.randomUUID(),confirmed:true,fingerprint:await shareFingerprint(createPublishedContent(source,'minutes'))};
  await assert.rejects(sharing.create('owner-a',source,input),{code:'share_limit'});
  assert.equal(requests,0);
  await repo.change(previous.id,current=>{current.deleted=true;});
  await assert.rejects(sharing.create('owner-a',source,input),{code:'encrypted_share_unavailable'});
  assert.equal(requests,1);
});

test('0004 preserves existing ciphertext, replay fences and the rolling quota across creator hash migration', async t => {
  const old = wire(await encryptShare(exampleContent)), ip = '192.0.2.210', now = Date.now();
  const sha = value => createHash('sha256').update(value).digest('hex');
  const remote = await relay(t, {}, db => {
    const payload = JSON.stringify(old.envelope);
    const insert = db.prepare('INSERT INTO encrypted_shares VALUES(?,?,?,?,?,?,?,?,?,?)');
    insert.run('first', old.requestId, sha(old.token), sha(old.revokeToken), sha(ip), payload, sha(payload), now, now+86400000, null);
    for (let i = 0; i < 18; i++) insert.run('old'+i, 'request'+i, 'token'+i, 'hash', sha(ip), null, '', now, now+86400000, now);
  });
  const db = remote.sqlite, getSalt = () => db.prepare('SELECT salt FROM encrypted_share_salt').get().salt;
  const salt = getSalt();
  assert.match(salt, /^[A-F0-9]{64}$/);
  db.exec(await readFile(new URL('../apps/site/migrations/0004_encrypted_share_retention.sql', import.meta.url), 'utf8'));
  assert.equal(getSalt(), salt);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM encrypted_share_salt').get().n, 1);
  const base = '/api/encrypted-shares', path = base + '/' + old.token;
  assert.deepEqual((await (await remote.call(path)).json()).envelope, old.envelope);
  assert.equal((await remote.call(base, 'POST', old, ip)).status, 200);
  const next = wire(await encryptShare(exampleContent));
  assert.equal((await remote.call(base, 'POST', next, ip)).status, 201);
  assert.notEqual(db.prepare('SELECT creator_hash FROM encrypted_shares WHERE request_id=?').get(next.requestId).creator_hash, sha(ip));
  const blocked = wire(await encryptShare(exampleContent));
  await assert.rejects(remote.call(base, 'POST', blocked, ip), error =>
    error.status === 429 && error.retryAfter > 3500 && error.retryAfter <= 3600);
  await assert.rejects(remote.call(base+'/'+blocked.token, 'DELETE', blocked, ip), {status:429});
  assert.equal((await remote.call(path, 'DELETE', old, ip)).status, 200);
  await assert.rejects(remote.call(base, 'POST', old, ip), {status:410});
  db.prepare('UPDATE encrypted_shares SET created_at=? WHERE creator_hash=?').run(now-3600000, sha(ip));
  assert.equal((await remote.call(base, 'POST', blocked, ip)).status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM encrypted_shares WHERE creator_hash=?').get(sha(ip)).n, 0);
});

test('global rolling quota counts tombstones but never blocks existing revocation or idempotent retry', async t => {
  const remote = await relay(t), db = remote.sqlite, now = Date.now();
  const base = '/api/encrypted-shares', active = wire(await encryptShare(exampleContent));
  const pending = wire(await encryptShare(exampleContent));
  const insert = db.prepare('INSERT INTO encrypted_shares VALUES(?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 1999; i++) insert.run('id'+i, 'request'+i, 'token'+i, 'hash', '', null, '', now, now+86400000, now);
  assert.equal((await remote.call(base, 'POST', active)).status, 201);
  // A sustained quota denial may opportunistically clear a single batch only.
  for (let i=0;i<70;i++) insert.run('expired'+i,'expired'+i,'expired'+i,'hash','creator','ciphertext','hash',1,2,null);
  const worker = createSiteWorker();
  for (let i=0;i<3;i++) {
    const denied = await worker.fetch(new Request('https://fixture.invalid'+base, {
      method:'POST',headers:{'Content-Type':'application/json','cf-connecting-ip':'192.0.2.206'},body:JSON.stringify(pending)
    }), {DB:remote.db});
    assert.equal(denied.status,429);
    assert.equal((await denied.json()).error,'share_upload_limit');
    const seconds = Number(denied.headers.get('Retry-After'));
    assert.ok(seconds > 86300 && seconds <= 86400);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM encrypted_shares WHERE expires_at=2 AND payload IS NOT NULL').get().n,6);
  await assert.rejects(remote.call(base, 'POST', pending), {status:429});
  await assert.rejects(remote.call(base+'/'+pending.token, 'DELETE', pending), {status:429});
  assert.equal((await remote.call(base, 'POST', active)).status, 200);
  assert.equal((await remote.call(base+'/'+active.token, 'DELETE', active)).status, 200);
  assert.equal((await remote.call(base+'/'+active.token, 'DELETE', active)).status, 200);
  await assert.rejects(remote.call(base, 'POST', active), {status:410});
  db.prepare("UPDATE encrypted_shares SET created_at=? WHERE id='id0'").run(now-86400000);
  assert.equal((await remote.call(base+'/'+pending.token, 'DELETE', pending)).status, 200);
  await assert.rejects(remote.call(base, 'POST', pending), {status:410});
});

test('scheduled cleanup uses partial indexes and bounded batches, keeps active data and replay fences and checks D1 receipts', async t => {
  const {deployPublicSite} = await import('../scripts/deploy-public-site.mjs');
  const remote = await relay(t), db = remote.sqlite, now = Date.now();
  const base = '/api/encrypted-shares', expired = wire(await encryptShare(exampleContent)), active = wire(await encryptShare(exampleContent));
  await remote.call(base, 'POST', expired);
  await remote.call(base, 'POST', active);
  db.prepare('UPDATE encrypted_shares SET expires_at=2,created_at=1 WHERE request_id=?').run(expired.requestId);
  const insert = db.prepare('INSERT INTO encrypted_shares VALUES(?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 1999; i++) insert.run('id'+i, 'request'+i, 'token'+i, 'hash', 'creator', 'expired', 'digest', 1, 2, null);
  const grant = db.prepare('INSERT INTO encrypted_share_checks VALUES(?,?)');
  for (let i = 0; i < 129; i++) grant.run('grant'+i, 2);
  grant.run('active', now + 60000);
  const indexes = ['encrypted_shares_pending_expiry', 'encrypted_shares_creator_retention', 'encrypted_share_checks_expiry'];
  const queries = retentionQueries(now);
  for (const [i, query] of queries.entries()) {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params).map(row => row.detail).join(' ');
    assert.ok(plan.includes(indexes[i]), plan);
  }
  const calls = [[],[],[]];
  const env = {CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32), CLOUDFLARE_API_TOKEN:'test-secret'};
  let failure;
  const fetcher = async (url, options) => {
    if (options.method === 'GET') return Response.json({success:true,result:{deployment_configs:{production:{
      env_vars:{LINGJI_SITE_ID:{value:'lingji-public-site-v1'}},d1_databases:{DB:{id:'database-id'}}
    }}}});
    assert.equal(options.method, 'POST');
    assert.ok(url.endsWith('/d1/database/database-id/query'));
    const {sql,params} = JSON.parse(options.body);
    const index = queries.findIndex(query => query.sql === sql);
    if (failure && index === 0) return Response.json({success:true,result:failure});
    const meta = db.prepare(sql).run(...params);
    if (index >= 0) calls[index].push(meta.changes);
    return Response.json({success:true,result:[{success:true,meta}]});
  };
  const run = () => deployPublicSite({env, cleanup:true, fetcher, run:assert.fail});
  assert.deepEqual(await run(), {cleanup:true});
  assert.deepEqual(calls[0], [...Array(31).fill(64), 16, 0]);
  assert.deepEqual(calls[1], [...Array(15).fill(128), 80, 0]);
  assert.deepEqual(calls[2], [128, 1, 0]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM encrypted_shares WHERE payload IS NULL AND creator_hash='' AND token_hash<>''").get().n, 2000);
  assert.deepEqual(db.prepare('SELECT id FROM encrypted_share_checks').all().map(row=>row.id), ['active']);
  assert.equal((await remote.call(base+'/'+active.token)).status, 200);
  await assert.rejects(remote.call(base+'/'+expired.token), {status:404});
  await assert.rejects(remote.call(base, 'POST', expired), {status:410});
  calls.forEach(batch=>batch.length=0);
  await run();
  assert.deepEqual(calls, [[0],[0],[0]]);
  for (failure of [[], [{success:false}], [{success:true,meta:{}}]]) await assert.rejects(run(), /cleanup failed/);
});

for (const challenge of [false, true]) {
  test('full relay keeps pre-revocation retryable across the upload deadline and restart' + (challenge ? ' after verification' : ''), async t => {
    const env = challenge ? { SHARE_TURNSTILE_SITE_KEY:'fixture-public', SHARE_TURNSTILE_SECRET_KEY:'fixture-secret' } : {};
    const remote = await relay(t, env), db = remote.sqlite, worker = createSiteWorker();
    const root = await mkdtemp(join(tmpdir(), 'lingji-full-relay-'));
    let repo = await createRepository({root, databaseUrl:''});
    t.after(async () => { await repo.close(); await rm(root, {recursive:true, force:true}); });
    const source = record(), requestId = crypto.randomUUID(), id = 'encrypted-share:' + requestId;
    const input = {requestId, scope:'minutes', confirmed:true, fingerprint:await shareFingerprint(createPublishedContent(source, 'minutes'))};
    const origin = 'https://fixture.invalid', base = '/api/encrypted-shares';
    let upload, retryAfter;
    const fetcher = async (url, init) => {
      if (init.method === 'POST') {
        upload = JSON.parse(init.body);
        if (!challenge) throw Error('original request delayed');
      }
      const response = await worker.fetch(new Request(url, init), {...env, DB:remote.db});
      if (init.method === 'DELETE' && response.status === 429) retryAfter = Number(response.headers.get('Retry-After'));
      return response;
    };
    const sharing = createEncryptedSharing(repo, {origin, fetcher});
    await assert.rejects(sharing.create('owner-a', source, input), {
      code:challenge ? 'encrypted_share_check_required' : 'encrypted_share_unavailable'
    });
    const grant = () => db.prepare('INSERT OR REPLACE INTO encrypted_share_checks VALUES(?,?)').run(
      createHash('sha256').update(requestId + ':' + upload.token).digest('hex'), Date.now()+300000);
    if (challenge) grant();
    const now = Date.now(), insert = db.prepare('INSERT INTO encrypted_shares VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (let i=0;i<2000;i++) insert.run('id'+i,'req'+i,'token'+i,'hash','',null,'',now,now+86400000,now);
    await assert.rejects(sharing.revoke('owner-a',source.id,id), {code:'encrypted_share_limit', status:429});
    assert.ok(retryAfter > 86300 && retryAfter <= 86400);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM encrypted_shares').get().n,2000);
    const state = await repo.get(id);
    assert.equal(state.cancellationPending,true);
    assert.equal(state.revoked,false);
    assert.equal(state.envelope,undefined);
    assert.ok(state.sealedKeys);
    await assert.rejects(sharing.create('owner-a',source,input), {status:410});
    // The suggested retry may fall after the last upload's 24h + 1min deadline.
    await repo.change(id, row => { row.createdAt = row.lastAttemptAt = now - 86520000; });
    await repo.close();
    repo = await createRepository({root, databaseUrl:''});
    const resumed = createEncryptedSharing(repo, {origin, fetcher});
    const [link] = await resumed.list('owner-a',source.id);
    assert.equal(link.pending,true);
    assert.equal(link.cancellationPending,true);
    assert.equal(link.revoked,false);
    assert.equal(link.url,undefined);
    await assert.rejects(resumed.create('owner-a',source,input), {status:410});
    const unconfirmed = createEncryptedSharing(repo, {origin, fetcher:async () => Response.json({})});
    await assert.rejects(unconfirmed.revoke('owner-a',source.id,id), {code:'encrypted_share_unavailable'});
    assert.ok((await repo.get(id)).sealedKeys);
    assert.equal((await resumed.list('owner-a',source.id))[0].revoked,false);
    db.prepare("UPDATE encrypted_shares SET created_at=? WHERE id='id0'").run(now-86400000);
    if (challenge) {
      db.exec('DELETE FROM encrypted_share_checks');
      await assert.rejects(resumed.revoke('owner-a',source.id,id), {status:428});
      assert.ok((await resumed.list('owner-a',source.id))[0].verificationUrl);
      grant();
    } else {
      // A delayed upload may have consumed the only free slot before cancellation arrived.
      assert.equal((await remote.call(base, 'POST', upload)).status,201);
    }
    assert.deepEqual(await resumed.revoke('owner-a',source.id,id), {revoked:true});
    assert.equal((await repo.get(id)).sealedKeys,undefined);
    const [done] = await resumed.list('owner-a',source.id);
    assert.equal(done.pending,false);
    assert.equal(done.revoked,true);
    assert.equal(done.cancellationPending,false);
    await assert.rejects(remote.call(base, 'POST', upload), {status:410});
    await assert.rejects(remote.call(base+'/'+upload.token), {status:404});
  });
}

test('an explicit cancellation stops a checked pending snapshot before concurrent retries, even after a timeout',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lingji-share-cancel-')),repo=await createRepository({root,databaseUrl:''});
  t.after(async()=>{await repo.close();await rm(root,{recursive:true,force:true});});
  const source=record(),requestId=crypto.randomUUID(),id='encrypted-share:'+requestId;
  const input={requestId,scope:'minutes',confirmed:true,fingerprint:await shareFingerprint(createPublishedContent(source,'minutes'))};
  const requests=[];
  const sharing=createEncryptedSharing(repo,{fetcher:async(_,init)=>{
    requests.push(init.method);
    if (init.method==='POST') return Response.json({error:'share_check_required'},{status:428});
    if (requests.length===2) return Response.json({error:'sharing_unavailable'},{status:503});
    throw new DOMException('timeout','TimeoutError');
  }});
  await assert.rejects(sharing.create('owner-a',source,input),{status:428});
  await Promise.all([
    assert.rejects(sharing.revoke('owner-a',source.id,id),{status:503}),
    assert.rejects(sharing.create('owner-a',source,input),{status:410}),
    assert.rejects(sharing.revoke('owner-a',source.id,id),{status:503}),
  ]);
  const state=await repo.get(id);
  assert.equal(state.cancellationPending,true);
  assert.equal(state.envelope,undefined);
  assert.equal(state.revoked,false);
  assert.ok(state.sealedKeys);
  assert.deepEqual(requests,['POST','DELETE','DELETE']);
});

test('overflow buckets use per-budget randomness without resetting a caller allowance', async t=>{
  const {requestBudget}=await import('../apps/site/src/request-limit.mjs');
  let generated=0;
  t.mock.method(crypto,'getRandomValues',table=>{
    generated++;
    for(let i=0;i<table.length;i++) table[i]=Math.imul(i+generated,0x9e3779b1);
    return table;
  });
  const request=ip=>new Request('https://test.invalid',{headers:{'cf-connecting-ip':ip}});
  for (let i=0;i<2;i++) {
    const reserve=requestBudget(1,1);
    assert.ok(reserve(request('first'),1));
    assert.equal(generated,i);
    assert.ok(reserve(request('Aa'),2));
    assert.ok(reserve(request('BB'),3));
    assert.equal(reserve(request('Aa'),4),null);
    assert.equal(generated,i+1);
  }
});
