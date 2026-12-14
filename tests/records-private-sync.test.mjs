import { totpCode, totpStep } from '../services/records/src/account-totp.mjs';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import * as opaque from '@serenity-kit/opaque';
import { encodeCBOR } from '@levischuck/tiny-cbor';
import 'fake-indexeddb/auto';
import { createRecordServer } from '../services/records/src/server.mjs';
import { createPrivateSyncStore } from '../services/records/src/private-sync-store.mjs';
import { createDesktopPrivateSync } from '../services/records/src/private-sync-desktop.mjs';
import { createVault, newPairSecret, recoverVault, seal, unseal, decodeBytes } from '../apps/web/src/sync/vault.ts';
import { readDeviceVault, rememberDeviceVault, setDeviceVaultLocked } from '../apps/web/src/sync/device.ts';

const stamp = '合成会议正文，仅在端上解密';
const encoder = new TextEncoder();
const fixtureOrigin = 'http://localhost:32141';

async function cloud(t, databaseUrl = '', options = {}) {
  if (databaseUrl) assert.match(new URL(databaseUrl).pathname, /test/i);
  const root = await mkdtemp(join(tmpdir(), 'lingji-private-sync-cloud-'));
  const start = () => createRecordServer({ ...options, root, databaseUrl, port: 0, syncOrigin: fixtureOrigin });
  let app = await start();
  let { port } = await app.start();
  t.after(async () => { await app.stop(); await rm(root, { recursive: true, force: true }); });
  async function request(path, method = 'GET', body, headers = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpRequest('http://127.0.0.1:' + port + '/api' + path, {
        method, headers: { Host: new URL(fixtureOrigin).host, Origin: fixtureOrigin, 'Content-Type': 'application/json', ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      }, async response => {
        try {
          const chunks = [];
          for await (const bytes of response) chunks.push(bytes);
          resolve({ status: response.statusCode, cookies: response.headers['set-cookie'] ?? [], data: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  async function account(email) {
    const registered = await request('/auth/register', 'POST', { email, password: 'synthetic-backend-phrase' });
    assert.equal(registered.status, 200, JSON.stringify(registered.data));
    const headers = { Cookie: registered.cookies[0].split(';')[0], 'X-CSRF-Token': registered.data.csrf };
    return (path, method, value, overrides) => request(path, method, value, { ...headers, ...overrides });
  }
  async function restart() {
    await app.stop();
    app = await start();
    ({ port } = await app.start());
  }
  return { request, account, restart };
}

test('shared OPAQUE setup survives a second instance and rejects conflicts with an existing file', async t => {
  const {createAccountAuth} = await import('../services/records/src/account-auth.mjs');
  const {writeFile} = await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'lingji-account-key-'));
  const before=process.env.RECORD_OPAQUE_SERVER_SETUP, required=process.env.RECORD_REQUIRE_OPAQUE_SETUP;
  t.after(async()=>{
    if(before===undefined) delete process.env.RECORD_OPAQUE_SERVER_SETUP; else process.env.RECORD_OPAQUE_SERVER_SETUP=before;
    if(required===undefined) delete process.env.RECORD_REQUIRE_OPAQUE_SETUP; else process.env.RECORD_REQUIRE_OPAQUE_SETUP=required;
    await rm(root,{recursive:true,force:true});
  });
  process.env.RECORD_REQUIRE_OPAQUE_SETUP='true';
  delete process.env.RECORD_OPAQUE_SERVER_SETUP;
  await assert.rejects(createAccountAuth({repo:{root}}),{code:'account_setup_missing'});
  const setup=opaque.server.createSetup();
  process.env.RECORD_OPAQUE_SERVER_SETUP=setup;
  await createAccountAuth({repo:{root}});
  await writeFile(join(root,'opaque-account.key'),setup,{mode:0o600,flag:'wx'});
  await createAccountAuth({repo:{root}});
  process.env.RECORD_OPAQUE_SERVER_SETUP=opaque.server.createSetup();
  await assert.rejects(createAccountAuth({repo:{root}}),{code:'account_setup_mismatch'});
});

test('desktop account reuses its named device after logout and restart', async t => {
  const { request } = await cloud(t);
  const root = await mkdtemp(join(tmpdir(), 'lingji-desktop-device-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktopOptions = {
    origin: fixtureOrigin,
    root,
    deviceName: '会议室电脑.local',
    fetcher: async (url, options) => {
      const response = await request(url.pathname.slice('/api'.length) + url.search, options.method,
        options.body ? JSON.parse(options.body) : undefined, options.headers);
      const headers = new Headers();
      for (const cookie of response.cookies) headers.append('Set-Cookie', cookie);
      return new Response(JSON.stringify(response.data), { status: response.status, headers });
    },
  };
  let desktop = createDesktopPrivateSync(desktopOptions);
  async function call(route, method, body) {
    const path = '/api/private-sync/' + route;
    let result;
    await desktop({
      path, url: new URL(path, fixtureOrigin), req: { method, headers: { origin: fixtureOrigin } },
      readBody: async () => body, send: (_res, status, data) => { result = { status, data }; }, limit: () => {},
    });
    return result;
  }
  const email = 'desktop-account@example.test', password = 'synthetic-backend-phrase';
  assert.deepEqual(await call('session', 'POST', { email, password, register: true }),
    { status: 200, data: { email, companion: fixtureOrigin } });
  assert.deepEqual((await call('profile', 'GET')).data, { name: '' });
  const platform = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform];
  if (platform) {
    const { items } = (await call('devices', 'GET')).data;
    assert.equal(items.find(device => device.current)?.name, '会议室电脑');
  }
  assert.deepEqual((await call('profile', 'PATCH', { name: '  设备验收  ' })).data, { name: '设备验收' });
  assert.deepEqual((await call('profile', 'GET')).data, { name: '设备验收' });
  assert.equal((await call('profile', 'PATCH', { name: 'x'.repeat(61) })).status, 400);
  assert.deepEqual((await call('vault', 'GET')).data, { vault: null, legacy: true, liveAudio: true, liveAudioV2: true });
  await call('session', 'DELETE');
  assert.equal((await call('session', 'GET')).data.email, null);
  await assert.rejects(call('vault', 'GET'), { code: 'sync_sign_in_required' });
  desktop = createDesktopPrivateSync(desktopOptions);
  assert.equal((await call('session', 'POST', { email, password })).data.email, email);
  if (platform) {
    const { items } = (await call('devices', 'GET')).data;
    assert.equal(items.length, 1);
    assert.equal(items[0].name, '会议室电脑');
    assert.equal(items[0].current, true);
  }
});

test('desktop grants the long companion timeout only to large pages and audio reclamation', async t => {
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  const desktop = createDesktopPrivateSync({
    origin: fixtureOrigin,
    fetcher: async () => Response.json({email:'user@example.test', csrf:'test'}, {headers:{'Set-Cookie':'record_session=test'}}),
  });
  for (const [route, method] of [['session','POST'], ['delta-large','GET'], ['usage/reclaim-audio','POST'], ['delta','GET']]) {
    const path = '/api/private-sync/' + route;
    await desktop({
      path, url:new URL(path, fixtureOrigin), req:{method, headers:{origin:fixtureOrigin}},
      readBody:async () => ({}), send:(_, status) => assert.equal(status, 200), limit:() => {},
    });
  }
  assert.deepEqual(timeouts, [15000, 90000, 90000, 15000]);
});

test('mobile logins reuse one installation across relaunches without merging devices that share a name', async t => {
  const { request } = await cloud(t);
  const account = {email:'device-identity@example.test', password:'synthetic-backend-phrase'};
  const metadata = {
    'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) LingJi-iOS/1.0',
    'X-LingJi-Device-ID': randomUUID(),
    'X-LingJi-Device-Name': encodeURIComponent('小李的 iPhone'),
  };
  async function login(method, headers) {
    const result = await request('/auth/' + method, 'POST', account, headers);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return { ...headers, Cookie:result.cookies[0].split(';')[0], 'X-CSRF-Token':result.data.csrf };
  }
  const old = await login('register', metadata);
  const current = await login('login', {...metadata, 'X-LingJi-Device-OS':'26.3'});
  assert.equal((await request('/private-sync/devices', 'GET', undefined, old)).status, 401);
  const second = {...metadata, 'X-LingJi-Device-ID':randomUUID()};
  await login('login', second);
  const list = (await request('/private-sync/devices', 'GET', undefined, current)).data;
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].current, true);
  assert.equal(list.items[0].name, '小李的 iPhone');
  assert.equal(list.items[0].systemVersion, '26.3');
  assert.equal(list.items[1].systemVersion, '26.2');
  assert.equal(list.items[1].platform, 'iOS');
  assert.ok(!Object.hasOwn(list.items[0], 'installationId'));
  const withoutMetadata = { ...current };
  delete withoutMetadata['X-LingJi-Device-Name'];
  delete withoutMetadata['X-LingJi-Device-OS'];
  assert.deepEqual((await request('/private-sync/devices', 'GET', undefined, withoutMetadata)).data.items[0], list.items[0]);
  assert.equal((await request('/private-sync/devices', 'DELETE', {id:list.items[0].id}, current)).status, 400);
  const sameName = await login('login', second);
  assert.equal((await request('/private-sync/devices', 'DELETE', {id:list.items[1].id}, current)).status, 200);
  assert.equal((await request('/private-sync/devices', 'GET', undefined, sameName)).status, 401);
});

test('storage management reclaims only acknowledged audio and preserves meeting records and retry receipts', async t => {
  const { account } = await cloud(t);
  const owner = await account('storage-management@example.test');
  const other = await account('storage-neighbor@example.test');
  const {vault, root} = await createVault();
  assert.equal((await owner('/private-sync/vault', 'PUT', vault)).status, 201);
  const make = async purpose => {
    const id = randomUUID();
    return { id, ...await seal(root, vault, purpose, id, encoder.encode(stamp)) };
  };
  const record = await make('revision');
  const [delivered, pending] = await Promise.all([make('audio'), make('audio')]);
  assert.equal((await owner('/private-sync/delta', 'POST', {vault:vault.id,operations:[record]})).status, 200);
  assert.equal((await owner('/private-sync/audio', 'POST', {vault:vault.id,operations:[delivered,pending]})).status, 200);
  assert.equal((await owner('/private-sync/audio?vault='+vault.id+'&before=1', 'DELETE')).status, 200);
  const eligible = Buffer.byteLength(JSON.stringify(delivered));
  const before = (await owner('/private-sync/usage?manage=1')).data;
  assert.equal(before.reclaimableAudio, eligible);
  assert.equal((await other('/private-sync/usage?manage=1')).data.reclaimableAudio, 0);
  assert.equal((await owner('/private-sync/usage/reclaim-audio','POST', {}, {'X-CSRF-Token':''})).status, 403);
  assert.deepEqual((await owner('/private-sync/usage/reclaim-audio','POST', {})).data, {reclaimed:eligible});
  const after = (await owner('/private-sync/usage?manage=1')).data;
  assert.deepEqual(after, {...before, audio:before.audio-eligible, reclaimableAudio:0});
  assert.deepEqual((await owner('/private-sync/audio?vault='+vault.id)).data.operations.map(op=>op.id),[pending.id]);
  assert.deepEqual((await owner('/private-sync/delta?vault='+vault.id)).data.operations.map(op=>op.id),[record.id]);
  assert.deepEqual((await owner('/private-sync/audio','POST',{vault:vault.id,operations:[delivered]})).data.acknowledgements,[{id:delivered.id,seq:1}]);
});
test('a durable recording behind an incomplete one can be reclaimed without losing either side of the gap', async t => {
  const { account } = await cloud(t);
  const owner = await account('sparse-audio@example.test');
  const { vault, root } = await createVault();
  await owner('/private-sync/vault', 'PUT', vault);
  const stream = '/private-sync/live-audio-v2';
  const ops = await Promise.all(['pending', 'durable', 'pending'].map(async value => {
    const id = randomUUID();
    return { id, ...await seal(root, vault, 'fixture', id, encoder.encode(value)) };
  }));
  await owner(stream, 'POST', { vault: vault.id, operations: ops });
  const path = stream + '?vault=' + vault.id;
  assert.equal((await owner(path + '&sparse=1')).data.sparse, true);
  for (let retry = 0; retry < 2; retry++) {
    assert.equal((await owner(path + '&ops=' + ops[1].id, 'DELETE')).data.acknowledged, 0);
  }
  const eligible = Buffer.byteLength(JSON.stringify(ops[1]));
  assert.equal((await owner('/private-sync/usage?manage=1')).data.reclaimableAudio, eligible);
  assert.equal((await owner('/private-sync/usage/reclaim-audio', 'POST', {})).data.reclaimed, eligible);
  const first = (await owner(path)).data;
  assert.deepEqual(first.operations.map(op => op.id), [ops[0].id]);
  assert.equal(first.more, true);
  const last = (await owner(path + '&after=' + first.cursor)).data;
  assert.deepEqual(last.operations.map(op => op.id), [ops[2].id]);
  assert.equal(last.trimmed, true);
  assert.equal(last.acknowledged, 0);
  assert.deepEqual((await owner(stream, 'POST', { vault: vault.id, operations: [ops[1]] })).data.acknowledgements, [{ id: ops[1].id, seq: 2 }]);
});


test('encrypted delta across authenticated accounts preserves ordering and idempotent retry', async t => {
  const { account, request } = await cloud(t);
  const first = await account('sync-first@example.test');
  const second = await account('sync-second@example.test');
  const { vault, root, kit } = await createVault();
  assert.equal((await request('/private-sync/vault')).status, 401);
  assert.equal((await request('/private-sync/usage')).status, 401);
  assert.equal((await request('/private-sync/mobile-session')).status, 401);
  const mobile = await first('/private-sync/mobile-session');
  assert.equal(mobile.data.email, 'sync-first@example.test');
  assert.match(mobile.data.csrf, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(mobile.data).sort(), ['csrf', 'email', 'expiresAt']);
  assert.ok(mobile.data.expiresAt > Date.now());
  const originalDevice = (await first('/private-sync/devices')).data.items[0];
  await first('/bootstrap', 'GET', undefined, { 'User-Agent': 'Mozilla/5.0 (iPhone)' });
  if (originalDevice.name === '浏览器') assert.equal((await first('/private-sync/devices')).data.items[0].name, 'iPhone / iPad');
  const identified = await first('/private-sync/mobile-session', 'GET', undefined, {
    'User-Agent': 'Mozilla/5.0', 'X-LingJi-Client': 'android',
  });
  assert.equal(identified.status, 200);
  assert.deepEqual((await first('/private-sync/devices')).data.items[0],
    { ...originalDevice, name: '聆记 Android', platform: 'Android' }, 'legacy sessions learn the App label even after a proxy rewrites User-Agent');
  assert.equal((await first('/private-sync/mobile-session', 'POST', undefined, { 'X-CSRF-Token': '' })).status, 403);
  const renewed = await first('/private-sync/mobile-session', 'POST', undefined, { 'User-Agent': 'Mozilla/5.0 LingJi-Android' });
  assert.equal(renewed.status, 200);
  assert.ok(renewed.data.expiresAt >= mobile.data.expiresAt);
  assert.equal(renewed.data.csrf, mobile.data.csrf);
  assert.match(renewed.cookies[0], /HttpOnly; SameSite=Strict/);
  const device = (await first('/private-sync/devices', 'GET', undefined, { Cookie: renewed.cookies[0].split(';')[0] })).data.items[0];
  assert.deepEqual(device, { ...originalDevice, name: '聆记 Android', platform: 'Android' }, 'refresh preserves the device ID and original sign-in time');
  assert.equal((await first('/private-sync/vault', 'PUT', vault, { Origin: 'https://other.example.test' })).status, 403);
  assert.equal((await first('/private-sync/vault', 'PUT', vault, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await first('/private-sync/vault', 'PUT', vault)).status, 201);
  assert.equal((await first('/private-sync/vault', 'PUT', vault)).status, 409);
  assert.deepEqual((await second('/private-sync/vault')).data, { vault: null, legacy: true, liveAudio: true, liveAudioV2: true });
  const id = randomUUID();
  const devices = [randomUUID(), randomUUID()];
  const item = randomBytes(32).toString('base64url');
  const claim = (device, finish=false) => first('/private-sync/import-claim', 'POST', {vault:vault.id,item,finish}, {'X-LingJi-Device-ID': device});
  const states = (await Promise.all(devices.map(device => claim(device)))).map(r=>r.data.state);
  assert.deepEqual([...states].sort(),['busy','owned']);
  const peer=devices[states.indexOf('busy')];
  assert.equal((await claim(peer,true)).status,409);
  assert.equal((await claim(devices[states.indexOf('owned')],true)).data.state,'owned');
  assert.equal((await claim(peer)).data.state,'complete');
  const pendingItem = randomBytes(32).toString('base64url');
  const sealing = (device, flags = {}) => first('/private-sync/import-claim','POST',
    {vault:vault.id,item:pendingItem,...flags},{'X-LingJi-Device-ID':device});
  assert.equal((await sealing(devices[0],{prepare:true})).data.state,'busy');
  assert.equal((await sealing(devices[0])).data.state,'owned');
  for (const flags of [{prepare:'true'},{prepare:true,finish:true},{prepare:true,inspect:true}]) {
    assert.equal((await sealing(devices[0],flags)).status,400);
  }
  assert.deepEqual((await sealing(devices[0],{prepare:true})).data,{state:'owned',prepared:true});
  assert.equal((await sealing(devices[1])).data.state,'busy');
  assert.equal((await sealing(devices[0],{inspect:true})).data.state,'owned');
  assert.deepEqual((await sealing(devices[1],{release:true})).data,{state:'busy'});
  assert.equal((await sealing(devices[1])).data.state,'busy');
  assert.equal((await sealing(devices[0],{release:true})).data.released,true);
  assert.equal((await sealing(devices[0])).data.state,'owned');
  assert.equal((await sealing(devices[0],{finish:true})).data.state,'owned');
  assert.equal((await sealing(devices[1])).data.state,'complete');
  assert.equal((await sealing(devices[0],{inspect:true})).data.state,'complete');
  assert.equal((await sealing(devices[0],{release:true})).data.state,'complete');
  assert.equal((await sealing(devices[0],{prepare:true,release:true})).status,400);
  assert.equal((await sealing(devices[1])).data.state,'complete');
  const operation = { id, ...await seal(root, vault, 'revision', id, encoder.encode(stamp)) };
  const payload = { vault: vault.id, operations: [operation] };
  const sent = await first('/private-sync/delta', 'POST', payload);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.deepEqual(sent.data.acknowledgements, [{ id, seq: 1 }]);
  assert.deepEqual((await first('/private-sync/delta', 'POST', payload)).data, sent.data);
  assert.equal((await first('/private-sync/delta', 'POST', {vault: vault.id, operations: [{...operation, nonce: randomBytes(12).toString('base64url')}]})).status, 409);
  assert.equal((await second('/private-sync/delta?vault=' + vault.id)).status, 404);
  const quota = 1024 * 1024 * 1024;
  const audioId = randomUUID();
  const audio = { id: audioId, ...await seal(root, vault, 'audio', audioId, encoder.encode(stamp)) };
  assert.equal((await first('/private-sync/audio', 'POST', { vault: vault.id, operations: [audio] })).status, 200);
  assert.deepEqual((await first('/private-sync/usage')).data, {
    meetings: Buffer.byteLength(JSON.stringify(operation)), audio: Buffer.byteLength(JSON.stringify(audio)), quota,
  });
  assert.deepEqual((await second('/private-sync/usage')).data, { meetings: 0, audio: 0, quota });
  assert.equal((await first('/records')).status, 404, 'the companion does not expose plaintext meeting endpoints');
  const delta = (await first('/private-sync/delta?vault=' + vault.id)).data;
  assert.equal(delta.cursor, 1);
  assert.equal(delta.more, false);
  assert.ok(!JSON.stringify(delta).includes(stamp));
  const otherDevice = await recoverVault(vault, kit);
  assert.equal(new TextDecoder().decode(await unseal(otherDevice, vault, 'revision', id, delta.operations[0])), stamp);
  await assert.rejects(unseal(otherDevice, vault, 'revision', randomUUID(), delta.operations[0]));
  await assert.rejects(recoverVault(vault, 'LJ1.' + vault.id + '.' + newPairSecret()));
});

test('OPAQUE pairing relay enforces account and turn order; only the endpoints recover the key', async t => {
  await opaque.ready;
  const { account } = await cloud(t);
  const owner = await account('sync-owner@example.test');
  const stranger = await account('sync-stranger@example.test');
  const { vault, root } = await createVault();
  assert.equal((await owner('/private-sync/vault', 'PUT', vault)).status, 201);
  const id = randomUUID(), proof = newPairSecret(), guestProof = newPairSecret(), secret = newPairSecret();
  assert.equal((await owner('/private-sync/pair/start', 'POST', { id, proof })).status, 201);
  const send = (who, step, data, session = owner) => session('/private-sync/pair/exchange', 'POST', { id, proof: who, frame: { step, data } });
  const serverSetup = opaque.server.createSetup();
  const identifiers = { client: 'guest:' + id, server: 'host:' + id };
  const registration = opaque.client.startRegistration({ password: secret });
  const answer = opaque.server.createRegistrationResponse({ serverSetup, userIdentifier: id, registrationRequest: registration.registrationRequest });
  const { registrationRecord } = opaque.client.finishRegistration({ ...registration, ...answer, password: secret, identifiers });
  const start = opaque.client.startLogin({ password: secret });
  assert.equal((await send(guestProof, 1, start.startLoginRequest, stranger)).status, 404);
  assert.equal((await send(guestProof, 1, start.startLoginRequest)).status, 200);
  assert.equal((await send(guestProof, 2, start.startLoginRequest)).status, 403);
  assert.equal((await send(newPairSecret(), 1, start.startLoginRequest)).status, 404);
  const host = opaque.server.startLogin({ serverSetup, registrationRecord, userIdentifier: id, identifiers, startLoginRequest: start.startLoginRequest });
  assert.equal((await send(proof, 2, host.loginResponse)).status, 200);
  const guest = opaque.client.finishLogin({ password: secret, identifiers, clientLoginState: start.clientLoginState, loginResponse: host.loginResponse });
  assert.ok(guest);
  assert.equal((await send(guestProof, 3, guest.finishLoginRequest)).status, 200);
  const { sessionKey } = opaque.server.finishLogin({ serverLoginState: host.serverLoginState, identifiers, finishLoginRequest: guest.finishLoginRequest });
  assert.equal(guest.sessionKey, sessionKey);
  const envelope = await seal(decodeBytes(sessionKey), vault, 'pair', id, root);
  const frame = Buffer.from(JSON.stringify(envelope)).toString('base64url');
  assert.equal((await send(proof, 4, frame)).status, 200);
  assert.equal((await send(proof, 4, newPairSecret())).status, 409);
  const reply = await owner('/private-sync/pair/exchange', 'POST', { id, proof: guestProof });
  const wrapped = JSON.parse(Buffer.from(reply.data.frames[3], 'base64url'));
  assert.deepEqual(await unseal(decodeBytes(guest.sessionKey), vault, 'pair', id, wrapped), root);
});

test('a trusted device keeps the first key and unlocks only its account and matching vault', async () => {
  const account = 'trusted-device@example.test';
  const original = await createVault();
  const other = await createVault();
  assert.equal(await readDeviceVault(account), null);
  assert.equal(await rememberDeviceVault(account, original, true), true);
  assert.equal(await rememberDeviceVault(account, other, true), false);
  assert.equal(await readDeviceVault('another@example.test', original.vault), null);
  assert.equal(await readDeviceVault(account, other.vault), null);
  assert.deepEqual(await readDeviceVault(account, original.vault), original);
  await setDeviceVaultLocked(account,true);
  const reopened=await import('../apps/web/src/sync/device.ts?after-revocation');
  assert.equal(await reopened.readDeviceVault(account),null);
  await assert.rejects(reopened.rememberDeviceVault(account,other));
  await reopened.setDeviceVaultLocked('another@example.test',false);
  assert.equal(await reopened.readDeviceVault(account),null);
  await setDeviceVaultLocked(account,false);
  assert.deepEqual(await reopened.readDeviceVault(account),original);
  await rememberDeviceVault(account, {...original, vault:{...original.vault,account:original.vault.recovery}});
  await setDeviceVaultLocked(account,true,true);
  await setDeviceVaultLocked(account,false);
  assert.equal(await readDeviceVault(account),null);
});

test('journal commit serialization and a new reader survive reopen', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-private-sync-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await createPrivateSyncStore({ root });
  const id = randomUUID();
  await first.initialize('acct', { id });
  const operations = Array.from({ length: 81 }, () => ({ id: randomUUID(), nonce: randomBytes(12).toString('base64url'), body: newPairSecret() }));
  await Promise.all(operations.map(op => first.push('acct', id, [op])));
  await first.close();
  const second = await createPrivateSyncStore({ root });
  t.after(() => second.close());
  const beginning = await second.pull('acct', id, 0);
  assert.equal(beginning.cursor, 64);
  assert.equal(beginning.more, true);
  const ending = await second.pull('acct', id, beginning.cursor);
  assert.equal(ending.cursor, 81);
  assert.equal(ending.more, false);
  assert.equal(new Set([...beginning.operations, ...ending.operations].map(op => op.id)).size, operations.length);
  await second.challenge('acct', 'join', 'fixture', 1000);
  assert.equal(await second.takeChallenge('acct', 'join', 1001), 'fixture');
  assert.equal(await second.takeChallenge('acct', 'join', 1002), null);
});

test('WebAuthn registration and assertion release only the credential envelope', async t => {
  const { account } = await cloud(t);
  const owner = await account('sync-passkey@example.test');
  const { vault, root } = await createVault();
  assert.equal((await owner('/private-sync/vault', 'PUT', vault)).status, 201);
  assert.equal((await owner('/private-sync/vault')).data.hasPasskey, undefined);
  assert.equal((await owner('/private-sync/passkey/unlock', 'POST', {})).data.error, 'sync_no_passkey');
  const rpHash = createHash('sha256').update(new URL(fixtureOrigin).hostname).digest();
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const id = randomBytes(32), b64id = id.toString('base64url');
  const cose = encodeCBOR(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const client = (challenge, type, origin = fixtureOrigin) => Buffer.from(JSON.stringify({ challenge, type, origin, crossOrigin: false }));
  const registration = await owner('/private-sync/passkey/register', 'POST', {});
  assert.equal(registration.status, 200, JSON.stringify(registration.data));
  const attested = Buffer.concat([rpHash, Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
  const object = encodeCBOR(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', attested]]));
  const prf = randomBytes(32);
  const envelope = await seal(prf, vault, 'passkey', b64id, root);
  const start = await owner('/private-sync/passkey/register/finish', 'POST', {
    envelope,
    response: {
      id: b64id, rawId: b64id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: client(registration.data.challenge, 'webauthn.create').toString('base64url'),
        attestationObject: Buffer.from(object).toString('base64url'), transports: ['internal'] },
    },
  });
  assert.equal(start.status, 201, JSON.stringify(start.data));
  assert.equal((await owner('/private-sync/vault')).data.hasPasskey, true);
  const challenge = await owner('/private-sync/passkey/unlock', 'POST', {});
  const simultaneous = await owner('/private-sync/passkey/unlock', 'POST', {});
  assert.notEqual(challenge.data.challenge, simultaneous.data.challenge);
  assert.equal(challenge.status, 200, JSON.stringify(challenge.data));
  assert.equal(challenge.data.allowCredentials[0].id, b64id);
  function assertion(challenge, origin = fixtureOrigin) {
    const authData = Buffer.concat([rpHash, Buffer.from([0x05, 0, 0, 0, 1])]);
    const clientData = client(challenge, 'webauthn.get', origin);
    const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), privateKey);
    return { response: {
      id: b64id, rawId: b64id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: clientData.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: signature.toString('base64url') },
    } };
  }
  const finish = await owner('/private-sync/passkey/unlock/finish', 'POST', assertion(challenge.data.challenge));
  assert.equal(finish.status, 200, JSON.stringify(finish.data));
  assert.deepEqual(finish.data, { envelope });
  assert.deepEqual(await unseal(prf, vault, 'passkey', b64id, finish.data.envelope), new Uint8Array(root));
  assert.equal((await owner('/private-sync/passkey/unlock/finish', 'POST', assertion(challenge.data.challenge))).status, 409);
  const fresh = await owner('/private-sync/passkey/unlock', 'POST', {});
  assert.equal((await owner('/private-sync/passkey/unlock/finish', 'POST', assertion(fresh.data.challenge, 'https://wrong-origin.example'))).status, 400);
});

test('restoring a revision keeps its source citations and never overwrites local changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-private-sync-restore-'));
  const { createRepository } = await import('../services/records/src/repository.mjs');
  const { restorePrivateMeeting } = await import('../services/records/src/private-sync-restore.mjs');
  const repo = await createRepository({ root, databaseUrl: '' });
  t.after(async () => { await repo.close(); await rm(root, { recursive: true, force: true }); });
  const segment = { id: 's1', revision: 2, text: stamp, speaker: '参会者', startMs: 125, endMs: 540 };
  const citation = { segmentId: segment.id, revision: segment.revision };
  const content = {
    schemaVersion: 1, sourceRecordId: randomUUID(), title: '合成会议', scope: 'full', draft: false,
    minutes: { title: '纪要', revision: 3, transcriptRevision: 2, sections: [{ heading: '结论', items: [{ text: stamp, evidence: [citation] }] }],
      actions: [{ text: '待办', evidence: [citation] }], evidenceSnapshot: [segment] },
    segments: [segment],
  };
  const recordedAt = Date.parse('2026-09-03T08:15:00+08:00');
  const input = { id: randomUUID(), content, notes: '原始手记', recordedAt };
  const { createRecord } = await import('../packages/records/src/record.mjs');
  const newer = await repo.insert(createRecord('local', { title: '较新的会议' }));
  const workspaceId = randomUUID();
  await repo.insert({id:workspaceId,kind:'workspace',owner:'local',name:'会议'});
  Object.assign(input, { workspaceId, completed:[0] });
  const first = await restorePrivateMeeting(repo, 'local', input);
  const record = await repo.get(first.id);
  assert.equal(Date.parse(record.createdAt), recordedAt);
  assert.deepEqual((await repo.listSummaries('local')).map(item => item.id), [newer.id, first.id]);
  const { privateRecordingResults } = await import('../services/records/src/private-sync-restore.mjs');
  const eligible = await privateRecordingResults(repo, 'local', { vault: randomUUID(), includeDesktop: true });
  assert.equal(eligible.some(item => item.id === first.id), false);
  assert.equal(record.workspaceId, workspaceId);
  assert.equal(record.minutes.actions[0].status, 'completed');
  assert.equal(record.retainAudio, false);
  assert.equal(record.syncSourceId, content.sourceRecordId);
  assert.equal(record.syncParent, input.id);
  assert.equal(record.minutesRevision, 3);
  assert.deepEqual(record.minutes.sections[0].items[0].evidence, [citation]);
  assert.equal(record.minutes.evidenceSnapshot[0].text, stamp);
  assert.equal(record.segments[0].revision, 2);
  await repo.change(first.id, value => {
    value.notes = '本机已校订';
    value.createdAt = new Date().toISOString();
  });
  const second = await restorePrivateMeeting(repo, 'local', input);
  assert.equal(second.duplicate, true);
  assert.equal(second.id, first.id);
  assert.equal((await repo.get(second.id)).notes, '本机已校订');
  assert.deepEqual((await repo.listSummaries('local')).map(item => item.id), [newer.id, first.id]);
  const legacy = { ...input, id: randomUUID(), recordedAt: undefined, firstSyncedAt: recordedAt + 1000 };
  const imported = await restorePrivateMeeting(repo, 'local', legacy);
  assert.equal(Date.parse((await repo.get(imported.id)).createdAt), legacy.firstSyncedAt);
  assert.equal((await repo.get(imported.id)).recordedAt, undefined);
  await restorePrivateMeeting(repo, 'local', { ...legacy, recordedAt });
  assert.equal(Date.parse((await repo.get(imported.id)).createdAt), recordedAt);
  assert.equal((await repo.get(imported.id)).recordedAt, recordedAt);
  await repo.change(first.id, value => { value.deleted = true; });
  await assert.rejects(restorePrivateMeeting(repo,'local',input),{code:'sync_restore_conflict'});
  const replacement = await restorePrivateMeeting(repo,'local',{...input,recreate:true});
  assert.notEqual(replacement.id, first.id);
  assert.equal((await repo.get(first.id)).deleted, true);
  assert.equal((await restorePrivateMeeting(repo,'local',{...input,recreate:true})).id, replacement.id);
});

test('encrypted mobile audio has its own idempotent cursor and imports only once per vault', async t => {
  const { account } = await cloud(t);
  const phone = await account('mobile-owner@example.test');
  const unrelated = await account('mobile-other@example.test');
  const { vault, root } = await createVault();
  assert.equal((await phone('/private-sync/vault', 'PUT', vault)).status, 201);
  const after = '?vault=' + vault.id;
  assert.deepEqual((await phone('/private-sync/audio' + after)).data, { cursor: 0, more: false, operations: [], acknowledged: 0 });
  const partId = randomUUID();
  const operation = { id: partId, ...await seal(root, vault, 'mobile-audio/1', partId, encoder.encode(stamp)) };
  const payload = { vault: vault.id, operations: [operation] };
  const first = await phone('/private-sync/audio', 'POST', payload);
  assert.deepEqual(first.data, { acknowledgements: [{ id: partId, seq: 1 }] });
  assert.deepEqual((await phone('/private-sync/audio', 'POST', payload)).data, first.data);
  assert.equal((await unrelated('/private-sync/audio' + after)).status, 404);
  assert.deepEqual((await phone('/private-sync/delta' + after)).data.operations, []);
  const inbound = (await phone('/private-sync/audio' + after)).data;
  assert.equal(inbound.cursor, 1);
  assert(!JSON.stringify(inbound).includes(stamp));
  assert.equal(new TextDecoder().decode(await unseal(root, vault, 'mobile-audio/1', partId, inbound.operations[0])), stamp);

  const folder = await mkdtemp(join(tmpdir(), 'lingji-mobile-import-'));
  const { createRepository } = await import('../services/records/src/repository.mjs');
  const { preparePrivateRecording } = await import('../services/records/src/private-sync-restore.mjs');
  const repo = await createRepository({ root: folder, databaseUrl: '' });
  t.after(async () => { await repo.close(); await rm(folder, { recursive: true, force: true }); });
  const input = { id: randomUUID(), vault: vault.id, title: '手机录音' };
  const [copy, retry] = await Promise.all([preparePrivateRecording(repo, 'desktop', input), preparePrivateRecording(repo, 'desktop', input)]);
  assert.equal(copy.id, retry.id);
  assert.notEqual(copy.id, (await preparePrivateRecording(repo, 'desktop', { ...input, vault: randomUUID() })).id);
  assert.equal(copy.capture, 'idle');
  assert.equal(copy.syncSourceId, input.id);
  assert.equal(copy.realtimeAudioConsent, false);
  const { recordMinutesConfig } = await import('../services/records/src/config.mjs');
  assert.deepEqual(recordMinutesConfig(copy, { ASR_PROVIDER: 'doubao', MINUTES_MODE: 'doubao-audio-only' }),
    { ASR_PROVIDER: 'sensevoice-local', MINUTES_MODE: 'asr-llm' });
});

test('live audio is visible before sealing and has an isolated durable receipt journal', async t => {
  const { account } = await cloud(t);
  const phone = await account('live-owner@example.test');
  const other = await account('live-other@example.test');
  const { vault, root } = await createVault();
  await phone('/private-sync/vault', 'PUT', vault);
  const capability = (await phone('/private-sync/vault')).data;
  assert.equal(capability.liveAudio, true);
  assert.equal(capability.emptyUpgrade, true);
  const query = '?vault=' + vault.id;

  const folder = await mkdtemp(join(tmpdir(), 'lingji-live-import-'));
  const { createRepository } = await import('../services/records/src/repository.mjs');
  const { preparePrivateRecording } = await import('../services/records/src/private-sync-restore.mjs');
  const { runCycle } = await import('../services/records/src/worker.mjs');
  const repo = await createRepository({ root: folder, databaseUrl: '' });
  t.after(async () => { await repo.close(); await rm(folder, { recursive: true, force: true }); });
  const recording = { id: randomUUID(), vault: vault.id, title: '手机录音', live: true };
  const [record, retry] = await Promise.all([
    preparePrivateRecording(repo, 'desktop', recording),
    preparePrivateRecording(repo, 'desktop', recording)
  ]);
  assert.equal(record.capture, 'recording');
  assert.equal(record.sources.length, 1);
  assert.equal(retry.sources[0].id, record.sources[0].id);
  assert.equal(record.realtimeAudioConsent, false);

  const pcm = Buffer.alloc(32000);
  pcm.writeInt16LE(1024);
  const frame = { kind: 'pcm', id: recording.id, title: recording.title, sequence: 0, offset: 0, data: pcm.toString('base64url') };
  async function append(path, value) {
    const id = randomUUID();
    const operation = { id, ...await seal(root, vault, 'mobile-live-audio/1', id, encoder.encode(JSON.stringify(value))) };
    const payload = { vault: vault.id, operations: [operation] };
    const first = await phone(path, 'POST', payload);
    assert.deepEqual(first.data, { acknowledgements: [{ id, seq: 1 }] });
    assert.deepEqual((await phone(path, 'POST', payload)).data, first.data);
    assert.equal((await other(path + query)).status, 404);
    const pulled = (await phone(path + query)).data;
    assert.equal(pulled.cursor, 1);
    assert(!JSON.stringify(pulled).includes(recording.title));
    return JSON.parse(new TextDecoder().decode(await unseal(root, vault, 'mobile-live-audio/1', id, pulled.operations[0])));
  }
  const received = await append('/private-sync/live-audio', frame);
  assert.deepEqual(received, frame);
  const confirmed = await phone('/private-sync/live-audio' + query + '&before=1', 'DELETE');
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.acknowledged, 1);
  const later = (await phone('/private-sync/live-audio' + query)).data;
  assert.equal(later.acknowledged, 1);
  assert.equal(later.operations[0]?.seq, 1, 'an independent reader at cursor zero still gets the audio');
  assert.equal((await phone('/private-sync/audio' + query)).data.cursor, 0);
  assert.equal((await phone('/private-sync/live-receipts' + query)).data.cursor, 0);
  assert.equal((await phone('/private-sync/vault')).data.emptyUpgrade, undefined);
  const source = record.sources[0];
  const chunk = {
    sourceId: source.id, sessionId: source.sessionId, epoch: source.epoch, sequence: received.sequence,
    sampleOffset: received.offset, sampleRate: 16000, sampleCount: pcm.byteLength / 2,
    digest: createHash('sha256').update(pcm).digest('hex')
  };
  assert.equal((await repo.ingestAudio('desktop', record.id, chunk, pcm)).watermark, 0);
  assert.equal((await repo.ingestAudio('desktop', record.id, chunk, pcm)).watermark, 0);
  await runCycle(repo, { transcribe: async () => '录音中的转录' });
  const live = await repo.get(record.id);
  assert.equal(live.capture, 'recording');
  assert(live.segments.length > 0);
  assert.equal(live.chunks.length, 1);
  const receipt = { kind: 'received', id: recording.id, title: recording.title };
  assert.deepEqual(await append('/private-sync/live-receipts', receipt), receipt);
});

async function accountExchange(call, email, password, { register = false, currentPassword, vault, root, replaceEmpty = false, factor } = {}) {
  await opaque.ready;
  const begin = opaque.client.startLogin({ password });
  let response;
  if (register) {
    const registration = opaque.client.startRegistration({ password });
    const started = await call({ step: 'register', email, currentPassword, message: registration.registrationRequest });
    if (started.status !== 200) return started;
    const learned = opaque.client.finishRegistration({
      password, clientRegistrationState: registration.clientRegistrationState, registrationResponse: started.data.message,
    });
    response = await call({
      step: 'prove', challenge: started.data.challenge, message: begin.startLoginRequest, registrationRecord: learned.registrationRecord,
      ...(vault ? { envelope: { vault: vault.id, ...await seal(decodeBytes(learned.exportKey), vault, 'account-wrap/1', vault.id, root) } } : {}),
      ...(replaceEmpty ? { replacementVault: vault } : {}),
    });
  } else {
    response = await call({ step: 'login', email, message: begin.startLoginRequest });
  }
  if (response.status !== 200) return response;
  const proof = opaque.client.finishLogin({ password, clientLoginState: begin.clientLoginState, loginResponse: response.data.message });
  if (!proof) return { status: 401 };
  const finish = { step: 'finish', challenge: response.data.challenge, message: proof.finishLoginRequest, ...(factor ? { factor } : {}) };
  const result = await call(finish);
  return { ...result, key: decodeBytes(proof.exportKey), finish };
}

test('per-device revocation and TOTP recovery protect OPAQUE login after restart', async t => {
  const { request, restart } = await cloud(t, process.env.RECORD_TEST_DATABASE_URL, { accountFactorKey: randomBytes(32).toString('hex') });
  assert.equal(totpCode(Buffer.from('12345678901234567890'), 1, 8), '94287082');
  const email = 'factor-' + randomUUID() + '@example.test', password = 'synthetic-account-factor-password';
  const login = (body, platform = 'iPhone') => request('/auth/account', 'POST', body, { 'User-Agent': platform });
  const primary = await accountExchange(login, email, password, { register: true });
  const guest = await accountExchange(body => login(body, 'Android'), email, password);
  assert.equal(primary.status, 200);
  assert.equal(guest.status, 200);
  function signed(session) {
    const authorization = { Cookie: session.cookies[0].split(';')[0], 'X-CSRF-Token': session.data.csrf };
    return (path, method, body) => request(path, method, body, authorization);
  }
  let owner = signed(primary);
  const second = signed(guest);
  const devices = (await owner('/private-sync/devices')).data;
  assert.equal(devices.items.length, 2);
  const remote = devices.items.find(device => !device.current);
  assert.equal(remote.name, 'Android');
  assert.equal((await owner('/private-sync/devices', 'DELETE', { id: remote.id })).status, 200);
  assert.equal((await second('/private-sync/devices')).status, 401);
  assert.equal((await second('/private-sync/mobile-session', 'POST')).status, 401);
  assert.equal((await owner('/private-sync/devices')).data.items.length, 1);

  const plans = await owner('/private-sync/billing/plans');
  assert.equal(plans.data.checkout, false);
  assert.equal(plans.data.plans.length, 4);
  const quote = await owner('/private-sync/billing/quote', 'POST', { planId: 'storage-20g', period: 'yearly', amount: 1 });
  assert.deepEqual(quote.data, { planId: 'storage-20g', period: 'yearly', amount: 36500, currency: 'CNY', payable: false });
  assert.equal((await request('/private-sync/billing/plans')).status, 401);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  assert.equal((await owner('/private-sync/factor')).data.recent, false);
  const renewed = await accountExchange(body => request('/auth/account', 'POST', body, {
    Cookie: primary.cookies[0].split(';')[0], 'X-LingJi-Client': 'android',
  }), email, password);
  assert.equal(renewed.status, 200);
  assert.equal((await owner('/private-sync/devices')).status, 401);
  owner = signed(renewed);
  assert.equal((await owner('/private-sync/factor')).data.recent, true);
  const renewedDevices = (await owner('/private-sync/devices')).data.items;
  assert.equal(renewedDevices.length, 1);
  assert.equal(renewedDevices[0].name, '聆记 Android');

  const configured = await owner('/private-sync/factor/enroll', 'POST', {});
  assert.equal(configured.status, 200);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const base32 = new URL(configured.data.uri).searchParams.get('secret');
  const bits = [...base32].map(character => alphabet.indexOf(character).toString(2).padStart(5, '0')).join('');
  const seed = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const code = totpCode(seed, totpStep());
  const enrolled = await owner('/private-sync/factor', 'POST', { code });
  assert.equal(enrolled.status, 200);
  const backup = enrolled.data.recovery[0];
  // Enrolment and confirmation have already consumed two admissions. The
  // separate five-attempt recovery exercise needs a fresh window, even on restart.
  t.mock.timers.tick(61000);
  assert.equal((await owner('/private-sync/factor')).data.enabled, true);
  await restart();
  const blocked = await accountExchange(login, email, password);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error, 'account_factor_required');
  assert.equal(blocked.cookies.length, 0);
  assert.equal((await accountExchange(login, email, password, { factor: code })).status, 401);
  for(let attempt=0;attempt<4;attempt++){
    await restart();
    assert.equal((await accountExchange(login,email,password,{factor:'invalid-fixture'})).status,401);
  }
  await restart();
  const limited=await accountExchange(login,email,password,{factor:backup});
  assert.equal(limited.status,429);
  assert.equal(limited.cookies.length,0);
  const clock=Date.now.bind(Date);
  const advance=t.mock.method(Date,'now',()=>clock()+61000);
  const recovered = await accountExchange(login, email, password, { factor: backup });
  advance.mock.restore();
  assert.equal(recovered.status, 200);
  assert.equal((await accountExchange(login, email, password, { factor: backup })).status, 401);
  assert.equal((await signed(recovered)('/private-sync/factor')).data.enabled, true);
});

test('one account login unlocks across clients after restart without transferring raw meeting keys', async t => {
  const { request, restart } = await cloud(t, process.env.RECORD_TEST_DATABASE_URL);
  const email = 'new-opaque-' + randomUUID() + '@example.test', password = 'new-synthetic-test-credential';
  const login = body => request('/auth/account', 'POST', body);
  assert.deepEqual((await request('/auth/account')).data, { opaque: true });
  const first = await accountExchange(login, email, password, { register: true });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(Object.keys(first.data).sort(), ['csrf', 'email']);
  assert.equal((await login(first.finish)).status, 401, 'replayed login challenges are invalid credentials');
  const headers = res => ({ Cookie: res.cookies[0].split(';')[0], 'X-CSRF-Token': res.data.csrf });
  const { vault, root } = await createVault();
  assert.equal((await request('/private-sync/vault', 'PUT', vault, headers(first))).status, 400, 'new accounts must keep a login-wrapped vault');
  const wrapped = await seal(first.key, vault, 'account-wrap/1', vault.id, root);
  assert.equal((await request('/private-sync/vault', 'PUT', { ...vault, account: wrapped }, headers(first))).status, 201);

  await restart();
  const phone = await accountExchange(login, '  ' + email.toUpperCase() + '  ', password);
  assert.equal(phone.status, 200, JSON.stringify(phone.data));
  const remote = await request('/private-sync/vault', 'GET', undefined, headers(phone));
  assert.equal(remote.data.legacy, false);
  assert.deepEqual(await unseal(phone.key, remote.data.vault, 'account-wrap/1', vault.id, remote.data.account), root);
  await assert.rejects(unseal(randomBytes(32), vault, 'account-wrap/1', vault.id, remote.data.account));
  assert.equal((await accountExchange(login, email, password + '-incorrect')).status, 401);
  assert.equal((await request('/auth/login', 'POST', { email, password })).status, 401, 'migrated accounts cannot downgrade');
  assert.equal((await request('/auth/account', 'POST', first.finish, { Origin: 'https://other.test' })).status, 403);
});

test('legacy upgrade preserves existing vault, invalidates old logins and cannot replay a challenge', async t => {
  const { request } = await cloud(t, process.env.RECORD_TEST_DATABASE_URL);
  const email = 'upgrade-opaque-' + randomUUID() + '@example.test', oldPassword = 'old-synthetic-account-password', newPassword = 'new-synthetic-account-password';
  const old = await request('/auth/register', 'POST', { email, password: oldPassword });
  assert.equal(old.status, 200);
  const headers = { Cookie: old.cookies[0].split(';')[0], 'X-CSRF-Token': old.data.csrf };
  const legacy = body => request('/private-sync/account-upgrade', 'POST', body, headers);
  const login = body => request('/auth/account', 'POST', body);
  assert.equal((await accountExchange(login, email, oldPassword)).status,401);
  const begin=opaque.client.startLogin({password:oldPassword});
  for(const address of [email,randomUUID()+'@example.test']){
    const started=await login({step:'login',email:address,message:begin.startLoginRequest});
    assert.equal(started.status,200);
    const failed=await login({step:'finish',challenge:started.data.challenge,message:begin.startLoginRequest});
    assert.equal(failed.status,401);
    assert.equal(failed.data.error,'invalid_credentials');
  }
  const { vault, root } = await createVault();
  assert.equal((await request('/private-sync/vault', 'PUT', vault, headers)).status, 201);
  const registration = { register: true, currentPassword: oldPassword, vault, root };
  assert.equal((await accountExchange(legacy, email, newPassword, { ...registration, currentPassword: 'wrong-current-password' })).status, 401);
  const migrated = await accountExchange(legacy, email, newPassword, registration);
  assert.equal(migrated.status, 200, JSON.stringify(migrated.data));
  assert.equal((await request('/private-sync/vault', 'GET', undefined, headers)).status, 401);
  assert.equal((await legacy(migrated.finish)).status, 401);
  assert.equal((await request('/auth/login', 'POST', { email, password: oldPassword })).status, 401);

  const other = await accountExchange(login, email, newPassword);
  assert.equal(other.status, 200, JSON.stringify(other.data));
  const session = { Cookie: other.cookies[0].split(';')[0], 'X-CSRF-Token': other.data.csrf };
  const changed = await request('/private-sync/vault', 'GET', undefined, session);
  assert.deepEqual(changed.data.vault, vault);
  assert.deepEqual(await unseal(other.key, vault, 'account-wrap/1', vault.id, changed.data.account), root);
});


test('a blank device can upgrade an empty legacy vault, but cannot replace meetings or mobile audio', async t => {
  const { request, restart } = await cloud(t, process.env.RECORD_TEST_DATABASE_URL);
  const password = 'legacy-password-device-test';
  const newPassword = 'new-password-device-test';
  const headers = res => ({ Cookie: res.cookies[0].split(';')[0], 'X-CSRF-Token': res.data.csrf });
  for (const stream of ['delta', 'audio', null]) {
    const email = randomUUID() + '@example.test';
    const old = await request('/auth/register', 'POST', { email, password });
    assert.equal(old.status, 200);
    const oldSession = headers(old);
    const legacy = await createVault();
    assert.equal((await request('/private-sync/vault', 'PUT', legacy.vault, oldSession)).status, 201);
    assert.equal((await request('/private-sync/vault', 'GET', undefined, oldSession)).data.emptyUpgrade, true);
    if (stream) {
      const id = randomUUID();
      const operation = { id, ...await seal(legacy.root, legacy.vault, stream, id, encoder.encode(stamp)) };
      assert.equal((await request('/private-sync/' + stream, 'POST', { vault: legacy.vault.id, operations: [operation] }, oldSession)).status, 200);
    }
    const replacement = await createVault();
    const upgrade = body => request('/private-sync/account-upgrade', 'POST', body, oldSession);
    const result = await accountExchange(upgrade, email, newPassword, { register: true, currentPassword: password, ...replacement, replaceEmpty: true });
    if (stream) {
      assert.equal(result.status, 409);
      assert.equal(result.data.error, 'sync_legacy_history');
      const previous = await request('/private-sync/' + stream + '?vault=' + legacy.vault.id, 'GET', undefined, oldSession);
      assert.equal(previous.data.operations.length, 1);
    } else {
      assert.equal(result.status, 200, JSON.stringify(result.data));
      await restart();
      assert.equal((await request('/private-sync/vault', 'GET', undefined, oldSession)).status, 401);
      const other = await accountExchange(body => request('/auth/account', 'POST', body), email, newPassword);
      assert.equal(other.status, 200);
      const changed = await request('/private-sync/vault', 'GET', undefined, headers(other));
      assert.deepEqual(changed.data.vault, replacement.vault);
      assert.deepEqual(await unseal(other.key, changed.data.vault, 'account-wrap/1', replacement.vault.id, changed.data.account), replacement.root);
      const id = randomUUID(), operation = { id, ...await seal(replacement.root, replacement.vault, 'mobile-audio/1', id, encoder.encode(stamp)) };
      assert.equal((await request('/private-sync/audio', 'POST', { vault: replacement.vault.id, operations: [operation] }, headers(other))).status, 200);
    }
  }
});

test('HTTP admission retains the login window when the sync server restarts', async t => {
  const {request, restart} = await cloud(t);
  const invalid = () => request('/auth/register', 'POST', {email:'invalid-fixture'});
  for (let i = 0; i < 20; i++) assert.equal((await invalid()).status, 400);
  await restart();
  const denied = await invalid();
  assert.equal(denied.status, 429);
  assert.equal(denied.data.error, 'login_rate_limited');
});

test('sync admission survives restart and late refunds cannot reopen the next window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-sync-admission-'));
  const first = await createPrivateSyncStore({root});
  assert.equal(await first.reserveRate('a', 1, 200), 60200);
  await first.close();
  const second = await createPrivateSyncStore({root});
  t.after(async () => { await second.close(); await rm(root, {recursive:true,force:true}); });
  assert.equal(await second.reserveRate('a', 1, 201), null);
  assert.equal(await second.reserveRate('b', 1, 202), 60202);
  assert.equal(await second.reserveRate('a', 1, 60200), 120200);
  await second.releaseRate('a', 60200);
  assert.equal(await second.reserveRate('a', 1, 60201), null);
  await second.releaseRate('a', 120200);
  assert.equal(await second.reserveRate('a', 1, 60202), 120200);
});

test('accepted direct audio renews only the claimed room past the invitation deadline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-direct-renewal-'));
  const store = await createPrivateSyncStore({ root });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const owner = 'direct-renewal', host = 'host-proof', guest = 'guest-proof';
  const { vault } = await createVault();
  await store.initialize(owner, vault);
  const id = randomUUID(), unused = randomUUID(), now = 1000, expires = now + 300_000;
  await store.startPair(owner, id, host, now, true);
  await store.startPair(owner, unused, host, now, true);
  await store.pair(owner, id, guest, { step: 1, data: 'offer' }, now);
  await store.pair(owner, id, host, { step: 2, data: 'answer' }, now);
  await assert.rejects(store.pair(owner, id, 'other-proof', undefined, expires - 1000), { status: 404 });
  const lease = await store.pair(owner, id, guest, undefined, expires - 1000);
  assert.ok(lease.expires > expires);
  assert.deepEqual((await store.pair(owner, id, host, undefined, expires + 1000)).frames, ['offer', 'answer']);
  await assert.rejects(store.pair(owner, unused, host, undefined, expires + 1000), { status: 404 });
  await assert.rejects(store.pair(owner, id, host, undefined, lease.expires + 1), { status: 404 });
});

test('a full live audio journal still accepts an independent desktop receipt', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await mkdtemp(join(tmpdir(), 'lingji-private-sync-full-audio-'));
  const store = await createPrivateSyncStore({ root });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const owner = 'receipt-reserve-owner';
  const { vault } = await createVault();
  await store.initialize(owner, vault);
  await store.initialize(owner + ':live-audio', vault);
  await store.initialize(owner + ':live-receipts', vault);
  const previousQuota = 64 * 1024 * 1024;
  const operation = { id: randomUUID(), nonce: 'test', body: 'test' };
  const db = new DatabaseSync(join(root, 'private-sync.sqlite'));
  try {
    const setBytes = db.prepare('UPDATE sync_vaults SET bytes=? WHERE owner=?');
    setBytes.run(previousQuota - 1, owner + ':live-audio');
    const crossing = await store.push(owner + ':live-audio', vault.id, [operation], owner);
    assert.equal(crossing.acknowledgements[0]?.seq, 1);
    assert.ok((await store.usage(owner)).audio > previousQuota);
    setBytes.run(1024 ** 3, owner + ':live-audio');
  }
  finally { db.close(); }
  await assert.rejects(store.push(owner + ':live-audio', vault.id, [{ ...operation, id: randomUUID() }], owner), { code: 'sync_quota_exceeded' });
  const written = await store.push(owner + ':live-receipts', vault.id, [operation], owner);
  assert.equal(written.acknowledgements[0]?.seq, 1);
  for (let i = 0; i < 12; i++) {
    await store.push(owner + ':live-receipts', vault.id, [{...operation, id: randomUUID(), body: 'a'.repeat(100_000)}], owner);
  }
  const catchup = await store.pullSubstream(owner, owner + ':live-receipts', vault.id, 0);
  assert.equal(catchup.trimmed, true);
  assert.ok(catchup.operations[0].seq > 1);
  assert.equal(catchup.more, true);
  const tail = await store.pullSubstream(owner, owner + ':live-receipts', vault.id, catchup.cursor);
  assert.equal(tail.operations[0].seq, catchup.cursor + 1);
  assert.equal(tail.cursor, 13);
  assert.equal(tail.more, false);
  assert.equal((await store.usage(owner)).audio, 1024 * 1024 * 1024);
});

test('lagging desktops retain audio until quota pressure reclaims acknowledged ciphertext', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await mkdtemp(join(tmpdir(), 'lingji-private-sync-prune-'));
  const store = await createPrivateSyncStore({ root });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const owner = 'prune-owner';
  const { vault } = await createVault();
  await store.initialize(owner, vault);
  await store.initialize(owner + ':live-audio', vault);
  const firstBatch = Array.from({ length: 4 }, () => ({ id: randomUUID(), nonce: 'n'.repeat(16), body: 'a'.repeat(1024) }));
  await store.push(owner + ':live-audio', vault.id, firstBatch, owner);
  const beforePrune = (await store.usage(owner)).audio;
  assert.ok(beforePrune > 4096);
  await store.acknowledgeAudio(owner + ':live-audio', vault.id, 3, owner);
  const pulled = await store.pullSubstream(owner, owner + ':live-audio', vault.id, 0);
  assert.equal(pulled.acknowledged, 3);
  assert.equal(pulled.trimmed, undefined);
  assert.deepEqual(pulled.operations.map(operation => operation.seq), [1, 2, 3, 4]);
  assert.equal((await store.usage(owner)).audio, beforePrune);
  await assert.rejects(store.acknowledgeAudio(owner + ':live-audio', vault.id, 99, owner), { code: 'sync_cursor_ahead' });
  const db = new DatabaseSync(join(root, 'private-sync.sqlite'));
  const quota = 1024 * 1024 * 1024;
  try { db.prepare('UPDATE sync_vaults SET bytes=? WHERE owner=?').run(quota, owner + ':live-audio'); }
  finally { db.close(); }
  const nextOp = { id: randomUUID(), nonce: 'n'.repeat(16), body: 'b'.repeat(512) };
  const appended = await store.push(owner + ':live-audio', vault.id, [nextOp], owner);
  assert.equal(appended.acknowledgements[0]?.seq, 5);
  assert.ok((await store.usage(owner)).audio < quota);
  const late = await store.pullSubstream(owner, owner + ':live-audio', vault.id, 0);
  assert.equal(late.trimmed, true);
  assert.deepEqual(late.operations.map(operation => operation.seq), [2, 3, 4, 5]);
  assert.equal(late.cursor, 5);
  const mixed = await store.push(owner + ':live-audio', vault.id, [firstBatch[0],firstBatch[1],firstBatch[0],nextOp], owner);
  assert.deepEqual(mixed.acknowledgements.map(op=>op.seq), [1,2,1,5]);
  const replay = await store.push(owner + ':live-audio', vault.id, [firstBatch[0]], owner);
  assert.deepEqual(replay.acknowledgements, [{ id: firstBatch[0].id, seq: 1 }]);
  await assert.rejects(store.push(owner + ':live-audio', vault.id, [{ ...firstBatch[0], body: 'changed' }], owner), { code: 'sync_operation_conflict' });
  assert.equal((await store.pullSubstream(owner, owner + ':live-audio', vault.id, 5)).cursor, 5);
  await store.initialize(owner + ':audio', vault);
  const refill = new DatabaseSync(join(root, 'private-sync.sqlite'));
  try { refill.prepare('UPDATE sync_vaults SET bytes=? WHERE owner=?').run(quota, owner + ':live-audio'); }
  finally { refill.close(); }
  const archive = await store.push(owner + ':audio', vault.id, [{ ...nextOp, id: randomUUID() }], owner);
  assert.equal(archive.acknowledgements[0].seq, 1);
  assert.deepEqual((await store.pullSubstream(owner, owner + ':live-audio', vault.id, 0)).operations.map(operation => operation.seq), [3, 4, 5]);
  await assert.rejects(store.push(owner + ':audio', vault.id, [{ ...nextOp, id: randomUUID(), body: 'u'.repeat(6000) }], owner), { code: 'sync_quota_exceeded' });
  assert.deepEqual((await store.pullSubstream(owner, owner + ':live-audio', vault.id, 0)).operations.map(operation => operation.seq), [3, 4, 5], 'quota failure rolls back reclamation');
});

test('desktop skips a trimmed recording suffix and resends a lost durable acknowledgement', async t => {
  const bundled = await build({ entryPoints: ['apps/web/src/sync/mobile-desktop.ts'], bundle: true, write: false, format: 'esm' });
  const { receiveLiveAudio } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { vault, root } = await createVault();
  const incomplete = randomUUID(), complete = randomUUID(), signal = new AbortController().signal;
  const frame = (id, sequence, kind = 'pcm') => ({ id, title: '手机录音', sequence, kind,
    ...(kind === 'pcm' ? { offset: sequence, data: 'AAA' } : {}) });
  const events = [frame(incomplete, 1), frame(incomplete, 2, 'finish'), frame(complete, 0), frame(complete, 1, 'finish')];
  const encryptedEvents = (key, target) => Promise.all(events.map(async (event, i) => {
    const id = randomUUID();
    return { id, seq: i + 2, ...await seal(key, target, 'mobile-live-audio/1', id, encoder.encode(JSON.stringify(event))) };
  }));
  let operations = await encryptedEvents(root, vault);
  const requests = [], sourceId = randomUUID(), sessionId = randomUUID(), epoch = randomUUID(), recordId = randomUUID();
  let acknowledged = 1, failAck = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url, fixtureOrigin);
    const { method } = options;
    requests.push([method, target.pathname, target.searchParams.get('before')]);
    if (target.pathname.endsWith('/live-audio')) {
      if (method === 'GET') {
        const after = Number(target.searchParams.get('after'));
        return Response.json({ acknowledged, cursor: 5, more: false,
          ...(after === 0 ? { trimmed: true, operations } : { operations: [] }) });
      }
      if (failAck) return Response.json({ error: 'service_unavailable' }, { status: 503 });
      acknowledged = Number(target.searchParams.get('before'));
      return Response.json({ acknowledged });
    }
    if (target.pathname.endsWith('/recording')) {
      const input = JSON.parse(options.body);
      assert.equal(input.existingOnly, input.id === incomplete);
      if (input.existingOnly) return Response.json({ error: 'sync_recording_prefix_unavailable' }, { status: 404 });
      return Response.json({ id: recordId, capture: 'recording', sources: [{ kind: 'import', id: sourceId, sessionId, epoch, watermark: -1 }] });
    }
    if (target.pathname.endsWith('/audio')) return Response.json({ durable: true, watermark: 0 });
    assert.equal(target.pathname, '/api/records/' + recordId + '/seal');
    assert.equal(JSON.parse(options.body).sources[0].lastSequence, 0);
    return Response.json({ ok: true });
  });
  // The first two retained frames already belong to the other desktop's durable recording.
  acknowledged = 3;
  await assert.rejects(receiveLiveAudio(vault, root, signal, () => {}), { status: 503 });
  assert.equal(requests.filter(([, path]) => path.endsWith('/recording')).length, 2);
  assert.equal(requests.filter(([, path]) => path.endsWith('/audio')).length, 1);
  failAck = false;
  assert.equal(await receiveLiveAudio(vault, root, signal, () => {}), false);
  assert.deepEqual(requests.filter(([method]) => method === 'DELETE').map(([, , cursor]) => cursor), ['5', '5']);
  assert.equal(requests.filter(([, path]) => path.endsWith('/audio')).length, 1);

  const slow = await createVault();
  operations = await encryptedEvents(slow.root, slow.vault);
  acknowledged = 0;
  assert.equal(await receiveLiveAudio(slow.vault, slow.root, signal, () => {}), false);
  assert.equal(await receiveLiveAudio(slow.vault, slow.root, signal, () => {}), false);
  assert.equal(requests.filter(([method]) => method === 'DELETE').length, 2, 'skipped frames do not become acknowledged on the next poll');

  const legacy = await createVault();
  const open = indexedDB.open('lingji-mobile-audio', 2);
  const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
  try {
    const tx = db.transaction('live-cursor', 'readwrite');
    tx.objectStore('live-cursor').put(5, [legacy.vault.id, 'desktop']);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
  } finally { db.close(); }
  assert.equal(await receiveLiveAudio(legacy.vault, legacy.root, signal, () => {}), false);
  assert.deepEqual(requests.filter(([method]) => method === 'DELETE').map(([, , cursor]) => cursor), ['5', '5', '5'],
    'an upgraded desktop confirms its previously consumed cursor even when the page is empty');
});

test('desktop retries skipped live frames and releases a deleted recording without recreating it', async t => {
  const bundled = await build({ entryPoints: ['apps/web/src/sync/mobile-desktop.ts'], bundle: true, write: false, format: 'esm' });
  const { receiveLiveAudio } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { vault, root } = await createVault();
  const id = randomUUID(), operation = randomUUID(), signal = new AbortController().signal;
  const frame = { kind: 'pcm', id, title: '手机录音', sequence: 1, offset: 1, data: 'AAA' };
  const encrypted = { id: operation, seq: 1, ...await seal(root, vault,
    'mobile-live-audio/1', operation, encoder.encode(JSON.stringify(frame))) };
  const cursors = [];
  const pulledFrom = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let deleted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url, fixtureOrigin);
    if (target.pathname.endsWith('/recording')) {
      assert.equal(JSON.parse(options.body).existingOnly, true);
      return deleted ? Response.json({ deleted: true }) :
        Response.json({ error: 'sync_recording_prefix_unavailable' }, { status: 404 });
    }
    assert.ok(target.pathname.endsWith('/live-audio'));
    if (options.method === 'DELETE') {
      cursors.push(target.searchParams.get('before'));
      return Response.json({ acknowledged: 1 });
    }
    const after = Number(target.searchParams.get('after'));
    pulledFrom.push(after);
    return Response.json({ operations: after ? [] : [encrypted], cursor: 1, more: false, acknowledged: 0 });
  });
  await receiveLiveAudio(vault, root, signal, () => {});
  assert.deepEqual(cursors, []);
  await receiveLiveAudio(vault, root, signal, () => {});
  assert.deepEqual(pulledFrom, [0, 1], 'the live tail advances without replaying an unresolved gap');
  assert.deepEqual(cursors, []);
  deleted = true;
  now += 30_001;
  await receiveLiveAudio(vault, root, signal, () => {});
  assert.deepEqual(pulledFrom, [0, 1, 0]);
  assert.deepEqual(cursors, ['1']);
});

test('busy encrypted legacy recordings neither decode nor block an unrelated recording beyond the first page',async t=>{
  const bundle=await build({entryPoints:['apps/web/src/sync/mobile.ts'],bundle:true,write:false,format:'esm'});
  const sync=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const {vault,root}=await createVault(), signal=new AbortController().signal;
  const ids=Array.from({length:6},()=>randomUUID()).sort();
  const operations=await Promise.all(ids.map(async(id,index)=>{
    const op=randomUUID(),plain=encoder.encode(JSON.stringify({id,title:'录音',mime:'audio/wav',index:0,total:1,data:'AAE'}));
    return {id:op,seq:index+1,...await seal(root,vault,'mobile-audio/1',op,plain)};
  }));
  t.mock.method(globalThis,'fetch',async()=>Response.json({operations,cursor:operations.length,more:false,sparse:true,acknowledged:0}));
  await sync.receiveMobileRecordings(vault,root,signal);
  const decrypt=t.mock.method(crypto.subtle,'decrypt');
  const checked=[];
  const claim=async id=>{checked.push(id);return id===ids[5]?'owned':'busy';};
  const blocked=await sync.nextMobileRecording(vault,root,claim);
  assert.equal(decrypt.mock.callCount(),0);
  assert.equal(blocked,null);
  assert.deepEqual(checked,ids.slice(0,4));
  const available=await sync.nextMobileRecording(vault,root,claim);
  assert.equal(available.id,ids[5]);
  assert.deepEqual(available.confirmedOps,[operations[5].id]);
  assert.equal(decrypt.mock.callCount(),1);
  assert.deepEqual(checked,ids);
  await sync.acknowledgeMobileRecording(vault,available.id,available.confirmedOps,signal);
  const complete=await sync.nextMobileRecording(vault,root,async()=> 'complete');
  assert.equal(complete.id,ids[0]);
  assert.equal(complete.claim,'complete');
  assert.deepEqual(complete.confirmedOps,[operations[0].id]);
  assert.equal((await sync.nextMobileRecording(vault,root)).id,ids[0]);
});

test('prepared imports expire after one day, permit owner-only release and preserve committed receipts',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'lingji-claims-'));
  const store=await createPrivateSyncStore({root:dir});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  const {vault}=await createVault();
  await store.initialize('owner',vault);
  const day=86400000,claim=(device,now,op)=>store.claimImport('owner',vault.id,'item',device,op==='finish',now,op==='inspect',op==='prepare',op==='release');
  await claim('a',1);
  await claim('a',2,'prepare');
  await claim('a',3);
  assert.equal((await claim('b',4,'release')).state,'busy');
  assert.equal((await claim('b',day+1)).state,'busy');
  assert.equal((await claim('b',day+2)).state,'owned');
  await assert.rejects(claim('a',day+3,'finish'),e=>e.code==='sync_claim_changed');
  assert.equal((await claim('a',day+4,'release')).state,'busy');
  assert.equal((await claim('b',day+5,'release')).released,true);
  assert.equal((await claim('a',day+6)).state,'owned');
  await claim('a',day+7,'finish');
  assert.equal((await claim('a',day+8,'inspect')).state,'complete');
  assert.equal((await claim('a',day+9,'release')).state,'complete');
  assert.equal((await claim('b',day*3)).state,'complete');

  const { DatabaseSync } = await import('node:sqlite');
  const legacyDb = new DatabaseSync(join(dir, 'private-sync.sqlite'));
  try {
    legacyDb.prepare('INSERT INTO sync_import_claims(owner,item,device,expires) VALUES(?,?,?,?)')
      .run('owner', 'legacy', 'a', Number.MAX_SAFE_INTEGER);
  } finally { legacyDb.close(); }
  const legacyAt = now => store.claimImport('owner', vault.id, 'legacy', 'b', false, now);
  assert.equal((await legacyAt(10)).state, 'busy');
  assert.equal((await legacyAt(day + 9)).state, 'busy');
  assert.equal((await legacyAt(day + 10)).state, 'owned');
});

test('seal recovery releases missing and deleted local copies without releasing transient failures',async t=>{
  const built=await build({stdin:{loader:'ts',resolveDir:process.cwd(),contents:`
    export * from './apps/web/src/sync/mobile-desktop';
    export {pendingSealIntents,saveSealIntent} from './apps/web/src/sync/mobile';
  `},bundle:true,write:false,format:'esm'});
  const sync=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
  const {vault}=await createVault(),signal=new AbortController().signal;
  const [missing,deleted,paused]=[randomUUID(),randomUUID(),randomUUID()].sort();
  for(const id of [missing,deleted,paused])await sync.saveSealIntent(vault,id,2);
  const releases=[],attempted=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const data=JSON.parse(options.body);
    if(url.endsWith('/import-claim')){
      if(data.release){releases.push(data.item);return Response.json({state:'busy',released:true});}
      return Response.json({state:'owned'});
    }
    assert.ok(url.endsWith('/recording') && data.existingOnly);
    attempted.push(data.id);
    if(data.id===missing)return Response.json({error:'sync_recording_prefix_unavailable'},{status:404});
    if(data.id===deleted)return Response.json({id:deleted,deleted:true});
    return Response.json({error:'sync_server_unavailable'},{status:503});
  });
  await assert.rejects(sync.recoverMobileSeals(vault,signal));
  assert.deepEqual(await sync.pendingSealIntents(vault),[{id:paused,sequence:2}]);
  await assert.rejects(sync.recoverMobileSeals(vault,signal));
  assert.deepEqual(attempted,[missing,deleted,paused,paused]);
  assert.equal(new Set(releases).size,2);
  // An incomplete prefix can still arrive later. Keep it without polling every cycle.
  const deferred = new Map();
  t.mock.method(globalThis,'fetch',async url => {
    if (url.endsWith('/import-claim')) return Response.json({state:'owned'});
    attempted.push(paused);
    return Response.json({id:paused, sources:[{kind:'import',watermark:0}]});
  });
  await sync.recoverMobileSeals(vault,signal,deferred);
  await sync.recoverMobileSeals(vault,signal,deferred);
  assert.equal(attempted.length,5);
  assert.deepEqual(await sync.pendingSealIntents(vault),[{id:paused,sequence:2}]);
  deferred.set(paused,Date.now()-1);
  await sync.recoverMobileSeals(vault,signal,deferred);
  assert.equal(attempted.length,6);
});

test('lost seal and confirmation responses survive restart without a second importer or premature complete', async t => {
  const built=await build({stdin:{loader:'ts',resolveDir:process.cwd(),contents:`
    export * from './apps/web/src/sync/mobile-desktop';
    export {pendingSealIntents} from './apps/web/src/sync/mobile';
  `},bundle:true,write:false,format:'esm'});
  const code='data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64');
  const initial=await import(code+'#initial');
  const {vault}=await createVault(),foreign=(await createVault()).vault;
  const dir=await mkdtemp(join(tmpdir(),'lingji-final-confirmation-'));
  let store=await createPrivateSyncStore({root:dir});
  t.after(async()=>{await store.close();await rm(dir,{force:true,recursive:true});});
  await store.initialize('owner',vault);
  const signal=new AbortController().signal;
  let phase,local,item,failed,seals,now=1000;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const data=JSON.parse(options.body);
    if(url.endsWith('/import-claim')){
      item=data.item;
      if(!failed && data.prepare && phase==='before-prepare'){failed=true;throw Error('lost');}
      if(!failed && data.finish && phase==='before-confirm'){failed=true;throw Error('lost');}
      const claim=await store.claimImport('owner',vault.id,item,'first',data.finish,now,data.inspect,data.prepare);
      if(!failed && ((data.prepare && phase==='before-seal') || (data.finish && phase==='after-confirm'))){
        failed=true;throw Error('lost');
      }
      return Response.json(claim);
    }
    if(url.endsWith('/recording')){
      assert.equal(data.id,local.id);
      assert.equal(data.existingOnly,true);
      return Response.json(local);
    }
    if(url.endsWith('/seal')){
      assert.equal(data.sources[0].lastSequence,11);
      assert.equal(local.capture,'recording');
      seals++;
      local.capture='sealed';
      local.sources[0].lastSequence=11;
      if(!failed && phase==='after-seal'){failed=true;throw Error('lost');}
      return Response.json({});
    }
    throw Error('unexpected request');
  });
  for(phase of ['before-prepare','before-seal','after-seal','before-confirm','after-confirm']){
    const id=randomUUID();
    failed=false;seals=0;local={id,capture:'recording',sources:[{id,epoch:id,sessionId:id,kind:'import',watermark:11}]};
    const receive=initial.createMobileAudioReceiver(vault,signal,true);
    await assert.rejects(receive({id,kind:'finish',title:'测试',sequence:12}));
    assert.ok(failed,phase);
    await store.close();
    store=await createPrivateSyncStore({root:dir});
    now+=360000;
    if(phase!=='before-prepare'){
      assert.equal((await store.claimImport('owner',vault.id,item,'second',false,now)).state,
        phase==='after-confirm'?'complete':'busy',phase);
    }
    const resumed=await import(code+'#'+phase);
    assert.deepEqual(await resumed.pendingSealIntents(foreign),[]);
    assert.deepEqual(await resumed.pendingSealIntents(vault),[{id,sequence:12}]);
    await resumed.recoverMobileSeals(vault,signal);
    await resumed.recoverMobileSeals(vault,signal);
    assert.deepEqual(await resumed.pendingSealIntents(vault),[]);
    assert.equal(local.capture,'sealed');
    assert.equal(seals,1);
    assert.equal((await store.claimImport('owner',vault.id,item,'second',false,now)).state,'complete');
  }
});

test('seal recovery isolates a failed recording, refuses lease-only servers and defers to another owner',async t=>{
  const built=await build({stdin:{loader:'ts',resolveDir:process.cwd(),contents:`
    export * from './apps/web/src/sync/mobile-desktop';
    export {pendingSealIntents,saveSealIntent} from './apps/web/src/sync/mobile';
  `},bundle:true,write:false,format:'esm'});
  const sync=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
  const {vault}=await createVault(),signal=new AbortController().signal;
  const [first,second]=[randomUUID(),randomUUID()].sort(),sealed=[];
  const finish={id:first,kind:'finish',title:'测试',sequence:2};
  let legacy=true,blocked=false,active;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const data=JSON.parse(options.body);
    if(url.endsWith('/import-claim')){
      if(data.inspect)return Response.json({state:'busy'});
      if(blocked || (data.prepare && legacy))return Response.json({state:blocked?'busy':'owned'});
      return Response.json({state:'owned',prepared:!!data.prepare});
    }
    if(url.endsWith('/recording')){
      assert.equal(data.existingOnly,true);
      active=data.id;
      if(!legacy && active===first && !blocked)return Response.json({error:'unavailable'},{status:409});
      return Response.json({id:active,capture:'recording',sources:[{kind:'import',id:active,epoch:active,sessionId:active,watermark:1}]});
    }
    if(url.endsWith('/seal')){sealed.push(active);return Response.json({});}
    throw Error('unexpected request');
  });
  await assert.rejects(sync.createMobileAudioReceiver(vault,signal,true)(finish),/升级同步服务/);
  assert.deepEqual(sealed,[]);
  await sync.saveSealIntent(vault,second,2);
  legacy=false;
  await assert.rejects(sync.recoverMobileSeals(vault,signal));
  assert.deepEqual(sealed,[second]);
  assert.deepEqual(await sync.pendingSealIntents(vault),[{id:first,sequence:2}]);
  blocked=true;
  await sync.recoverMobileSeals(vault,signal);
  assert.deepEqual(sealed,[second]);
  assert.deepEqual(await sync.pendingSealIntents(vault),[{id:first,sequence:2}]);
});

test('a sleeping receiver rechecks ownership before a durable write, including a backward clock jump',async t=>{
  const built=await build({entryPoints:['apps/web/src/sync/mobile-desktop.ts'],bundle:true,write:false,format:'esm'});
  const {createMobileAudioReceiver}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
  const {vault}=await createVault(),signal=new AbortController().signal;
  let now=Date.now(),claims=0,writes=0,owner=true;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url.endsWith('/import-claim')){
      claims++;
      return Response.json({state:owner?'owned':'busy'});
    }
    if(url.endsWith('/recording')){
      const {id}=JSON.parse(options.body);
      owner=false;
      now+=400000;
      return Response.json({id,capture:'recording',sources:[{kind:'import',id,sessionId:id,epoch:id,watermark:-1}]});
    }
    if(url.endsWith('/audio')){writes++;return Response.json({durable:true,watermark:0});}
    throw Error('unexpected request');
  });
  const receive=createMobileAudioReceiver(vault,signal,true);
  const frame={id:randomUUID(),title:'续期',kind:'pcm',sequence:0,offset:0,pcm:{length:2,codec:'pcm',bytes:new Uint8Array(2)}};
  assert.equal(await receive(frame),null);
  assert.equal(writes,0);
  assert.equal(claims,2);
  now-=500000;
  assert.equal(await receive(frame),null);
  assert.equal(claims,3);
});

test('a guest can reload the same direct invitation and never overwrites an accepted offer',async t=>{
  const storage=new Map();
  const previous=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)
  }});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'sessionStorage',previous);else delete globalThis.sessionStorage;});
  const {readFile}=await import('node:fs/promises');
  const source=await readFile('apps/web/src/sync/mobile-direct.ts','utf8');
  const bundle=await build({stdin:{loader:'ts',contents:source+'\nexport {guestRoom,resumeStep};',resolveDir:join(process.cwd(),'apps/web/src/sync')},bundle:true,write:false,format:'esm'});
  const base='data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64');
  const id=randomUUID(),tab=await import(base+'#before'),fresh=await import(base+'#after');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const first=tab.guestRoom(id),second=fresh.guestRoom(id);
  assert.deepEqual(second.room,first.room);
  assert.equal(first.retry,false);
  assert.equal(second.retry,true);
  const {vault,root}=await createVault();
  const signal=new AbortController().signal;
  const answer=await seal(root,vault,'mobile-direct/sdp/1',id+':2',encoder.encode('sdp-answer'));
  const reply=answer.nonce+answer.body;
  let frames=['offer',reply];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.ok(url.endsWith('/pair/exchange'));
    assert.deepEqual(JSON.parse(options.body),second.room);
    const state=Response.json({frames});
    if(frames.length===1)frames.push(reply);
    return state;
  });
  assert.equal(await fresh.resumeStep(second.room,vault,root,signal),3);
  frames=['offer'];
  assert.equal(await fresh.resumeStep(second.room,vault,root,signal),3);
  frames=Array(8).fill('already used');
  await assert.rejects(fresh.resumeStep(second.room,vault,root,signal),/重新生成接收码/);
  assert.notEqual(fresh.guestRoom(randomUUID()).room.proof,first.room.proof);
  now+=301000;
  assert.notEqual(fresh.guestRoom(id).room.proof,first.room.proof);
});

test('a cached prefix cannot renew a lease across missing middle frames or seal a truncated stream',async t=>{
  const bundle=await build({entryPoints:['apps/web/src/sync/mobile-desktop.ts'],bundle:true,write:false,format:'esm'});
  const {createMobileAudioReceiver}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const {vault}=await createVault(),id=randomUUID(),claims=[],seals=[];
  let now=Date.now(),watermark=0;
  t.mock.method(Date,'now',()=>now);
  const receive=createMobileAudioReceiver(vault,new AbortController().signal,true);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url.endsWith('/import-claim')){
      const {inspect,finish}=JSON.parse(options.body);
      claims.push(inspect?'inspect':finish?'finish':'own');
      return Response.json({state:inspect?'busy':'owned',prepared:JSON.parse(options.body).prepare});
    }
    if(url.endsWith('/recording'))return Response.json({id,capture:'recording',sources:[{kind:'import',id,epoch:id,sessionId:id,watermark}]});
    if(url.endsWith('/seal')){seals.push(JSON.parse(options.body));return Response.json({});}
    throw Error('unexpected request');
  });
  const frame={id,title:'中断',sequence:0,kind:'pcm',offset:0,pcm:{length:2,codec:'pcm',bytes:new Uint8Array(2)}};
  assert.deepEqual(await receive(frame),{next:1,done:false});
  now+=301000;
  const finish={kind:'finish',id,title:frame.title,sequence:3};
  assert.equal(await receive(finish),null);
  for (let sequence=4;sequence<=24;sequence++) {
    assert.equal(await receive({...frame,sequence}),null);
  }
  assert.deepEqual(claims,['own','inspect']);
  assert.equal(seals.length,0);
  watermark=2;
  assert.deepEqual(await receive({...frame,sequence:1}),{next:3,done:false});
  now+=30000;
  assert.equal(await receive({...finish,sequence:1}),null);
  assert.equal(seals.length,0);
  assert.equal((await receive(finish)).done,true);
  assert.equal(seals[0].sources[0].lastSequence,2);
});

test('a whole-file import refreshes its lease on progress, after sleep and before sealing',async t=>{
  const bundled=await build({entryPoints:['apps/web/src/sync/mobile-desktop.ts'],bundle:true,write:false,format:'esm'});
  const {importGuard}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const {vault}=await createVault(), controller=new AbortController();
  let now=Date.now(), state='owned', checks=0, suspended=false;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.match(url,/import-claim$/);
    assert.equal(JSON.parse(options.body).finish,false);
    checks++;
    if (suspended) now += 360000;
    return Response.json({state,prepared:JSON.parse(options.body).prepare});
  });
  const guard=importGuard(vault,randomUUID(),controller.signal,now);
  await guard();now+=119999;await guard();assert.equal(checks,0);
  now++;await guard();await guard();assert.equal(checks,1);
  await guard(true);assert.equal(checks,2);
  now+=301000;state='busy';await assert.rejects(guard(),/其他设备/);
  state='complete';await assert.rejects(guard(true),/其他设备/);
  state='owned';suspended=true;
  await assert.rejects(guard(true),/接收确认超时/);
  controller.abort();await assert.rejects(guard(),{name:'AbortError'});
  assert.equal(checks,5);
});

test('a peer ACK cannot skip the local prefix or let a suffix claim the import', async t => {
  const bundled=await build({entryPoints:['apps/web/src/sync/mobile-desktop.ts'],bundle:true,write:false,format:'esm'});
  const {receiveLiveAudio,createMobileAudioReceiver}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const {vault,root}=await createVault();
  const signal=new AbortController().signal, id=randomUUID(), pulls=[], claims=[];
  let now=Date.now(), complete=false;
  t.mock.method(Date,'now',()=>now);
  const frames=await Promise.all([0,1].map(async sequence=>{
    const op=randomUUID(),frame={kind:'pcm',id,title:'测试',sequence,offset:sequence,data:'AAA'};
    return {id:op,seq:sequence+1,...await seal(root,vault,'mobile-live-audio/1',op,encoder.encode(JSON.stringify(frame)))};
  }));
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const target=new URL(url,fixtureOrigin);
    if(target.pathname.endsWith('/import-claim')){
      claims.push(JSON.parse(options.body).inspect);
      return Response.json({state:complete?'complete':'busy'});
    }
    if(target.pathname.endsWith('/recording')) return Response.json({error:'sync_recording_prefix_unavailable'},{status:404});
    if(options.method==='DELETE') return Response.json({acknowledged:2});
    const after=Number(target.searchParams.get('after'));
    pulls.push(after);
    return Response.json({operations:frames.slice(after),cursor:2,more:false,acknowledged:1,sparse:true});
  });
  const receive=createMobileAudioReceiver(vault,signal,true);
  await receiveLiveAudio(vault,root,signal,()=>{},false,receive,true);
  assert.deepEqual(claims,[false,true]);
  now+=300001;complete=true;
  await receiveLiveAudio(vault,root,signal,()=>{},false,receive,true);
  assert.deepEqual(pulls,[0,0]);
});
test('desktop uploads a newer receipt queued while an older upload is in flight', async t => {
  const bundled = await build({ entryPoints: ['apps/web/src/sync/mobile.ts'], bundle: true, write: false, format: 'esm' });
  const { acknowledgeLiveAudio, pushLiveAudio } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { account } = await cloud(t);
  const signed = await account('concurrent-receipts@example.test');
  const { vault, root } = await createVault();
  const signal = new AbortController().signal;
  assert.equal((await signed('/private-sync/vault', 'PUT', vault)).status, 201);
  const committed = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await signed(new URL(url, fixtureOrigin).pathname.slice(4), options.method, JSON.parse(options.body));
    if (++count === 1) {
      committed.resolve();
      await release.promise;
    }
    return Response.json(response.data, { status: response.status });
  });

  await acknowledgeLiveAudio(vault, root, randomUUID(), '正在接收');
  const uploading = pushLiveAudio(vault, 'desktop', signal);
  try {
    await Promise.race([committed.promise, uploading]);
    await acknowledgeLiveAudio(vault, root, randomUUID(), '录音已接收', true);
  } finally {
    release.resolve();
  }
  assert.equal((await uploading).length, 1);
  assert.equal((await pushLiveAudio(vault, 'desktop', signal)).length, 1);
  assert.equal((await signed('/private-sync/live-receipts?vault=' + vault.id)).data.cursor, 2);
});


test('numbered V2 sender retries its committed page after restart, replacement, shrink, reclaim and concurrent tabs', async t => {
  const bundled = await build({ entryPoints: ['apps/web/src/sync/mobile.ts'], bundle: true, write: false, format: 'esm' });
  const url = 'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64');
  const first = await import(url + '#numbered');
  const options = {offerOrderedAudio:false};
  const server = await cloud(t,'',options);
  const signed = await server.account('numbered-audio@example.test');
  const { vault, root } = await createVault();
  const id = randomUUID(), signal = new AbortController().signal;
  const path = '/private-sync/live-audio-v2';
  assert.equal((await signed('/private-sync/vault','PUT',vault)).status,201);
  assert.equal((await signed('/private-sync/vault?uploads=1')).data.orderedAudio,false);
  assert.equal((await signed('/private-sync/vault')).data.orderedAudio,undefined);
  options.offerOrderedAudio=true;
  await server.restart();
  assert.equal((await signed('/private-sync/vault?uploads=1')).data.orderedAudio,true);
  const pcm = {codec:'pcm', length:32000, bytes:new Uint8Array(32000).fill(89)};
  for(let sequence=0;sequence<26;sequence++) {
    await first.queueLiveAudio(vault,root,id,'测试录音',{kind:'pcm',sequence,offset:sequence*16000,pcm});
  }
  const posted=[];
  t.mock.method(globalThis,'fetch',async (_,options)=>{
    const input=JSON.parse(options.body);
    assert.ok(Buffer.byteLength(options.body)<=512*1024);
    assert.equal(input.operations,undefined);
    posted.push(input);
    const attempt=posted.length;
    const response=await signed(path,'POST',input);
    assert.equal(response.status,200);
    if(attempt===1)throw new TypeError('response lost');
    if(attempt===2)throw new DOMException('upload deadline expired','TimeoutError');
    return Response.json(response.data);
  });
  const send = mod=>mod.pushLiveAudio(vault,'phone-v2',signal,false,true);
  await assert.rejects(send(first),e=>e.status===0);
  const batch=posted[0].upload, n=batch.operations.length;
  assert.equal(batch.first,1);
  assert.ok(n>=4);
  const pull=await signed(path+'?vault='+vault.id);
  assert.equal(pull.data.operations.length,n);
  assert.equal((await signed(path+'?vault='+vault.id+'&before='+n,'DELETE')).status,200);
  assert.ok((await signed('/private-sync/usage/reclaim-audio','POST',{})).data.reclaimed>0);
  options.offerOrderedAudio=false;
  await server.restart();
  assert.equal((await signed('/private-sync/vault?uploads=1')).data.orderedAudio,false);
  const legacyRetry=await signed(path,'POST',{vault:vault.id,operations:batch.operations});
  assert.equal(legacyRetry.status,200);
  assert.deepEqual(legacyRetry.data.acknowledgements,batch.operations.map(({id},i)=>({id,seq:i+1})));
  const second=await import(url+'#restart');
  await assert.rejects(second.pushLiveAudio(vault,'phone-v2',signal,false,false),e=>e.cause?.name==='TimeoutError');
  assert.deepEqual(posted[1],posted[0]);
  const small=await send(second);
  assert.equal(small.length,Math.floor(n/2));
  assert.deepEqual(posted[2].upload.operations,batch.operations.slice(0,small.length));
  await Promise.all([send(first),send(second)]);
  for (let i=0;i<26;i++) if (!(await send(second)).length) break;
  assert.ok(posted.every(p=>p.upload.sender===batch.sender));
  assert.equal(await second.hasPendingPhoneAudio(vault,id),false);
  let cursor=n;
  const ids=new Set();
  for(;;) {
    const page=(await signed(path+'?vault='+vault.id+'&after='+cursor)).data;
    for(const operation of page.operations)ids.add(operation.id);
    cursor=page.cursor;
    if(!page.more)break;
  }
  assert.equal(cursor,26);
  assert.equal(ids.size,26-n);
  assert.equal((await signed(path,'POST',{...posted[0],operations:batch.operations})).status,413);
  const conflict=structuredClone(posted[0]);
  conflict.upload.operations[0].id=randomUUID();
  assert.equal((await signed(path,'POST',conflict)).status,409);
  assert.equal((await signed(path,'POST',{...posted[0],operations:[]})).status,400);
  assert.equal((await signed('/private-sync/delta','POST',posted[0])).status,400);
  assert.equal((await signed(path,'POST',{vault:vault.id,upload:{...batch,first:1000}})).status,409);
});

test('phone bounds V2 upload size, retries lost acknowledgements by ID, and reduces the batch on timeout', async t => {
  const bundled = await build({ entryPoints: ['apps/web/src/sync/mobile.ts'], bundle: true, write: false, format: 'esm' });
  const { queueLiveAudio, pushLiveAudio } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { account } = await cloud(t);
  const signed = await account('adaptive-audio@example.test');
  const { vault, root } = await createVault();
  const id = randomUUID(), signal = new AbortController().signal;
  assert.equal((await signed('/private-sync/vault', 'PUT', vault)).status, 201);
  const pcm = { codec: 'pcm', length: 32000, bytes: new Uint8Array(32000) };
  for (let sequence = 0; sequence < 25; sequence++) {
    await queueLiveAudio(vault, root, id, '录音', { kind: 'pcm', sequence, offset: sequence * 16000, pcm });
  }
  await queueLiveAudio(vault, root, id, '录音', { kind: 'finish', sequence: 25 });

  const posted = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(Buffer.byteLength(options.body) <= 512 * 1024);
    const input = JSON.parse(options.body);
    posted.push(input.operations.map(({ id }) => id));
    if (posted.length === 3) throw new DOMException('upload deadline expired', 'TimeoutError');
    const response = await signed(new URL(url, fixtureOrigin).pathname.slice(4), options.method, input);
    assert.equal(response.status, 200);
    if (posted.length === 1) throw new TypeError('response lost after commit');
    return Response.json(response.data);
  });

  await assert.rejects(pushLiveAudio(vault, 'phone-v2', signal), error => error.status === 0);
  const first = await pushLiveAudio(vault, 'phone-v2', signal);
  assert.ok(first.length > 8 && first.length < 25);
  assert.deepEqual(posted[1], posted[0]);
  await assert.rejects(pushLiveAudio(vault, 'phone-v2', signal), error => error.cause?.name === 'TimeoutError');
  const reduced = await pushLiveAudio(vault, 'phone-v2', signal);
  assert.ok(reduced.length > 0 && reduced.length < posted[2].length);
  assert.deepEqual(posted[3], posted[2].slice(0, reduced.length));
  while ((await pushLiveAudio(vault, 'phone-v2', signal)).length) { /* drain the remaining bounded batches */ }
  const operations = [posted[1], ...posted.slice(3)].flat();
  assert.equal(operations.length, 26);
  assert.equal(new Set(operations).size, 26);
});

test('a compressed phone recording beyond five minutes plays locally and seals on a desktop', async t => {
  const bundled = await build({
    stdin: { contents: ['mobile', 'mobile-desktop', 'mobile-library', 'mobile-pcm']
      .map(file => `export * from './apps/web/src/sync/${file}';`).join('\n'), resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm',
  });
  const mobile = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { account } = await cloud(t);
  const signed = await account('mobile-long@example.test');
  const { vault, root } = await createVault();
  assert.equal((await signed('/private-sync/vault', 'PUT', vault)).status, 201);
  const id = randomUUID(), signal = new AbortController().signal;
  const directory = await mkdtemp(join(tmpdir(), 'lingji-long-desktop-'));
  const { createRepository } = await import('../services/records/src/repository.mjs');
  const { preparePrivateRecording } = await import('../services/records/src/private-sync-restore.mjs');
  const { publicRecord, seal: sealCapture } = await import('../packages/records/src/record.mjs');
  const desktop = await createRepository({ root: directory, databaseUrl: '' });
  t.after(async () => { await desktop.close(); await rm(directory, { recursive: true, force: true }); });
  const plain = new Uint8Array(32_000);
  plain.fill(15, 200, 400);
  const pcm = await mobile.packMobilePcm(plain);
  assert.equal(pcm.codec, 'gzip');
  assert.ok(pcm.bytes.length < plain.length / 10);
  assert.deepEqual(await mobile.unpackMobilePcm(pcm), plain);
  await assert.rejects(mobile.unpackMobilePcm({ ...pcm, length: 256 }), /超出标记大小/);
  const entry = { id, title: '长录音', at: Date.now(), seconds: 302, marks: [] };
  for (let sequence = 0; sequence < entry.seconds; sequence++) {
    await mobile.appendMobileRecording(vault, root, { ...entry, seconds: sequence + 1 }, sequence, pcm);
    await mobile.queueLiveAudio(vault, root, id, entry.title, { kind: 'pcm', sequence, offset: sequence * 16_000, pcm });
  }
  await mobile.finishMobileRecording(vault, root, entry);
  await mobile.queueLiveAudio(vault, root, id, entry.title, { kind: 'finish', sequence: entry.seconds });
  let recordId, received = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url, fixtureOrigin), input = options.body ? JSON.parse(options.body) : undefined;
    if (target.pathname === '/api/private-sync/recording') {
      const record = await preparePrivateRecording(desktop, 'local', input);
      recordId = record.id;
      return Response.json(publicRecord(record));
    }
    if (target.pathname === '/api/records/' + recordId + '/audio') {
      const { pcm: encoded, ...chunk } = input;
      assert.equal(chunk.sequence, received++);
      assert.equal(chunk.sampleOffset, chunk.sequence * 16_000);
      const bytes = Buffer.from(encoded, 'base64');
      assert.deepEqual(bytes, Buffer.from(plain));
      return Response.json(await desktop.ingestAudio('local', recordId, chunk, bytes));
    }
    if (target.pathname === '/api/records/' + recordId + '/seal') {
      assert.equal(input.sources[0].lastSequence, 301);
      await desktop.change(recordId, record => sealCapture(record, input.sources));
      return Response.json({ ok: true });
    }
    const response = await signed(target.pathname.slice(4) + target.search, options.method, input);
    return Response.json(response.data, { status: response.status });
  });
  assert.equal((await mobile.pushLiveAudio(vault, 'phone-v2', signal)).length, 32, 'small compressed fragments share one bounded upload');
  while ((await mobile.pushLiveAudio(vault, 'phone-v2', signal)).length) { /* drain all durable batches */ }
  assert.deepEqual((await signed('/private-sync/live-audio?vault=' + vault.id)).data.operations, [], 'older desktops never see v2 packets');
  while (await mobile.receiveLiveAudio(vault, root, signal, () => {}, true)) { /* consume all pages */ }
  const stored = await desktop.get(recordId);
  assert.equal(stored.capture, 'sealed');
  assert.equal(stored.chunks.length, 302);
  assert.equal((await signed('/private-sync/live-audio-v2?vault=' + vault.id)).data.acknowledged, 303);
  const offsets = [];
  for (const [seek, start, end, more] of [[0,0,60,true],[60,60,120,true],[300.5,300,302,false],[12.25,12,72,true]]) {
    const part = await mobile.mobilePlaybackWindow(vault, root, id, signal, seek, offsets);
    assert.deepEqual([part.start, part.end, part.more], [start, end, more]);
    assert.equal(part.blob.size, 44 + (end - start) * 32_000);
    assert.deepEqual(Buffer.from(await part.blob.slice(-32_000).arrayBuffer()), Buffer.from(plain));
  }
  const data = await mobile.mobilePlayback(vault, root, id);
  assert.equal(data.size, 44 + entry.seconds * 32_000);
  assert.deepEqual(Buffer.from(await data.slice(-32_000).arrayBuffer()), Buffer.from(plain));
  await mobile.deleteMobileRecording(vault, id);
  assert.equal(await mobile.mobilePlayback(vault, root, id), null);
  assert.ok((await mobile.hiddenMobileRecordings(vault)).has(id));
  assert.deepEqual(await mobile.mobileRecordings(vault, root), []);
  const wave = new Uint8Array(32_000);
  const samples = new DataView(wave.buffer);
  for (let offset = 0; offset < wave.length; offset += 2) samples.setUint16(offset, 13 * offset, true);
  const wire = await mobile.packMobilePcm(wave);
  const compact = await mobile.packLocalMobilePcm(wave, wire);
  assert.equal(compact.codec, 'delta-gzip');
  assert.ok(compact.bytes.length < wire.bytes.length);
  const legacyEntry = { ...entry, id: randomUUID(), seconds: 1 };
  await mobile.appendMobileRecording(vault, root, legacyEntry, 0, compact);
  const playback = await mobile.mobilePlayback(vault, root, legacyEntry.id);
  assert.deepEqual(Buffer.from(await playback.slice(44).arrayBuffer()), Buffer.from(wave));
  await mobile.queueLiveAudio(vault, root, legacyEntry.id, legacyEntry.title, { kind: 'pcm', sequence: 0, offset: 0, pcm: wire, recordedAt: legacyEntry.at }, true);
  await mobile.queueLiveAudio(vault, root, legacyEntry.id, legacyEntry.title, { kind: 'finish', sequence: 1 }, true);
  assert.equal((await mobile.pushLiveAudio(vault, 'phone', signal)).length, 2);
  const receivedLegacy = [];
  await mobile.pullLiveAudio(vault, root, 'desktop', signal, frame => {
    assert.equal(frame.id, legacyEntry.id);
    receivedLegacy.push(frame.kind);
    if (frame.kind === 'pcm') {
      assert.equal(frame.recordedAt, legacyEntry.at);
      assert.equal(frame.offset, 0);
      assert.deepEqual(frame.pcm.bytes, wave);
    }
  });
  assert.deepEqual(receivedLegacy, ['pcm', 'finish']);
  await mobile.deleteMobileRecording(vault, legacyEntry.id, false);
  assert.equal(await mobile.mobilePlayback(vault, root, legacyEntry.id), null);
  assert.ok(!(await mobile.hiddenMobileRecordings(vault)).has(legacyEntry.id));
});

test('leaving mobile playback cancels decryption before decoding remaining frames', async t => {
  const bundled = await build({
    stdin: { contents: "export * from './apps/web/src/sync/mobile-library';", resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node',
  });
  const mobile = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { vault, root } = await createVault();
  t.after(() => root.fill(0));
  const entry = { id: randomUUID(), title: '手机录音', at: Date.now(), seconds: 3, marks: [] };
  const pcm = { codec: 'pcm', length: 32_000, bytes: new Uint8Array(32_000) };
  for (let sequence = 0; sequence < entry.seconds; sequence++) {
    await mobile.appendMobileRecording(vault, root, entry, sequence, pcm);
  }
  await mobile.finishMobileRecording(vault, root, entry);
  const controller = new AbortController();
  const decrypt = crypto.subtle.decrypt;
  const spy = t.mock.method(crypto.subtle, 'decrypt', function (...args) {
    controller.abort();
    return decrypt.apply(this, args);
  });
  await assert.rejects(mobile.mobilePlayback(vault, root, entry.id, controller.signal), { name: 'AbortError' });
  assert.equal(spy.mock.callCount(), 1);
});

test('legacy file upload derives a single key while preserving independent chunk envelopes', async t => {
  const bundle=await build({entryPoints:['apps/web/src/sync/mobile.ts'],bundle:true,write:false,format:'esm'});
  const sync=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const {vault,root}=await createVault();
  const spy=t.mock.method(crypto.subtle,'deriveKey');
  await sync.queueMobileRecording(vault,root,new Blob([new Uint8Array(sync.MOBILE_AUDIO_LIMIT)],{type:'audio/wav'}),'长录音');
  assert.equal(spy.mock.callCount(),1);
});

test('a crash between the two durable phone writes can retry without losing held audio or allowing deletion', async t => {
  const bundled=await build({stdin:{contents:['mobile-library','mobile','phone-writer'].map(file=>'export * from "./apps/web/src/sync/'+file+'";').join('\n'),resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm'});
  const url='data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64');
  const first=await import(url+'#firstWriter');
  const {IDBObjectStore}=await import('fake-indexeddb');
  const {vault,root}=await createVault();
  const entry={id:randomUUID(),title:'中断恢复',at:Date.now(),seconds:7,marks:[]};
  const frames=Array.from({length:8},(_,i)=>new Uint8Array(i===7?484:32000).fill(i+1));
  const add=IDBObjectStore.prototype.add;
  const fault=t.mock.method(IDBObjectStore.prototype,'add',function(...args){
    const req=add.apply(this,args);
    if(this.name==='live-outbox' && args[1]?.at(-1)===7)this.transaction.abort();
    return req;
  });
  try { await assert.rejects(first.phoneWriter(vault,false,true,false)(root,entry,0,0,frames)); }
  finally { fault.mock.restore(); }
  assert.equal(await first.heldAudio(vault,entry.id,0),undefined);
  const replay=await import(url+'#afterCrash');
  const write=replay.phoneWriter(vault,false,true,false);
  await write(root,entry,0,0,frames);
  const original=await replay.heldAudio(vault,entry.id,0);
  assert.ok(original?.operation.id);
  await write(root,entry,0,0,frames);
  assert.equal((await replay.heldAudio(vault,entry.id,0)).operation.id,original.operation.id);
  await replay.queueLiveAudio(vault,root,entry.id,entry.title,{kind:'finish',sequence:8},false,true);
  for (const hide of [false,true]) await assert.rejects(replay.deleteMobileRecording(vault,entry.id,hide),/录音尚未发送/);
  const wav=await replay.mobilePlayback(vault,root,entry.id);
  assert.deepEqual(Buffer.from(await wav.arrayBuffer()).subarray(44),Buffer.concat(frames));
  assert.ok(await replay.heldAudio(vault,entry.id,8));
  const finish=await replay.heldAudio(vault,entry.id,8);
  const proof={fallback:false,v2:true,sequence:8,operationId:finish.operation.id};
  await assert.rejects(replay.releaseHeldAudio(vault,entry.id,{...proof,operationId:randomUUID()}));
  assert.equal((await replay.heldAudio(vault,entry.id,0)).operation.id,original.operation.id);
  await replay.releaseHeldAudio(vault,entry.id,proof);
  await replay.deleteMobileRecording(vault,entry.id);
  assert.equal(await replay.mobilePlayback(vault,root,entry.id),null);
});

test('phone audio becomes a source-linked transcript and final minutes in its original vault', async t => {
  const { account } = await cloud(t);
  const signed = await account('phone-roundtrip@example.test');
  const { vault, root } = await createVault();
  assert.equal((await signed('/private-sync/vault', 'PUT', vault)).status, 201);
  const { build } = await import('esbuild');
  const { IDBFactory } = await import('fake-indexeddb');
  const browser = await build({
    stdin: { contents: ['sync/mobile', 'sync/mobile-desktop', 'sync/journal', 'sync/mobile-direct']
      .map(file => `export * from './apps/web/src/${file}';`).join('\n'), resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node',
  });
  const moduleURL = 'data:text/javascript;base64,' + Buffer.from(browser.outputFiles[0].text).toString('base64');
  const desktopJournal = await import(moduleURL + '#phone-roundtrip-desktop');
  const phoneJournal = await import(moduleURL + '#phone-roundtrip-phone');
  const mdns = 'a=candidate:1 1 udp 2122260223 test.local 12345 typ host';
  assert.equal(phoneJournal.withLanCandidates(mdns, ['8.8.8.8', '192.168.1.400', '192.168.1.5']),
    mdns + '\r\n' + mdns.replace('test.local', '192.168.1.5'));
  const desktopDb = new IDBFactory(), phoneDb = new IDBFactory();
  const { createRepository } = await import('../services/records/src/repository.mjs');
  const { preparePrivateRecording, privateRecordingResults } = await import('../services/records/src/private-sync-restore.mjs');
  const { publicRecord, seal: sealCapture } = await import('../packages/records/src/record.mjs');
  const { setAutomation, automaticMinutesAt } = await import('../packages/records/src/automation.mjs');
  const { runCycle } = await import('../services/records/src/worker.mjs');
  const { writeFile } = await import('node:fs/promises');
  const folder = await mkdtemp(join(tmpdir(), 'lingji-phone-roundtrip-'));
  const repo = await createRepository({ root: folder, databaseUrl: '' });
  t.after(async () => { await repo.close(); await rm(folder, { recursive: true, force: true }); });
  await writeFile(join(folder, 'providers.json'), JSON.stringify({
    LLM_API_URL: 'https://llm.example.test/v1/chat/completions', LLM_API_KEY: 'fixture-key', LLM_MODEL: 'fixture-model',
  }));
  const signal = new AbortController().signal;
  const sourceId = randomUUID(), title = '手机合成录音';
  const recordedAt = Date.parse('2026-09-03T08:15:00+08:00');
  const otherVault = randomUUID();
  let desktopId;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url, fixtureOrigin);
    const body = options.body ? JSON.parse(options.body) : undefined;
    const path = target.pathname.slice(4);
    if (path === '/private-sync/recording') {
      const record = await preparePrivateRecording(repo, 'local', body);
      desktopId = record.id;
      return Response.json(publicRecord(record));
    }
    if (path === `/records/${desktopId}/audio`) {
      const { pcm, ...chunk } = body;
      return Response.json(await repo.ingestAudio('local', desktopId, chunk, Buffer.from(pcm, 'base64')));
    }
    if (path === `/records/${desktopId}/seal`) {
      await repo.change(desktopId, record => sealCapture(record, body.sources));
      return Response.json({});
    }
    const reply = await signed(path + target.search, options.method, body);
    return Response.json(reply.data, { status: reply.status });
  });
  const originalIDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  t.after(() => Object.defineProperty(globalThis, 'indexedDB', originalIDB));
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: phoneDb });
  await phoneJournal.queueLiveAudio(vault, root, sourceId, title, { kind: 'pcm', sequence: 0, offset: 0, recordedAt,
    pcm: { codec: 'pcm', length: 32000, bytes: new Uint8Array(32000).fill(4) } }, false, true);
  await phoneJournal.queueLiveAudio(vault, root, sourceId, title, { kind: 'finish', sequence: 1 }, false, true);
  assert.deepEqual(await phoneJournal.pushLiveAudio(vault, 'phone-v2', signal), []);
  const packet = await phoneJournal.heldAudio(vault, sourceId, 0);
  const frame = await desktopJournal.openLiveAudio(vault, root, packet.operation, packet.v2);
  const receive = desktopJournal.createMobileAudioReceiver(vault, signal);
  assert.deepEqual(await receive(frame), {next: 1, done: false, stored: true});
  assert.equal((await signed('/private-sync/live-audio-v2?vault=' + vault.id)).data.operations.length, 0);
  await phoneJournal.releaseHeldAudio(vault, sourceId, { fallback:true, v2:true });
  assert.equal(await phoneJournal.heldAudio(vault, sourceId, 0), undefined);
  await phoneJournal.pushLiveAudio(vault, 'phone-v2', signal);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: desktopDb });
  const notified = [];
  await desktopJournal.receiveLiveAudio(vault, root, signal, () => notified.push('changed'), true);
  assert.equal(notified.length, 2, 'notify after both the first durable frame and finishing capture');
  assert.equal((await repo.get(desktopId)).capture, 'sealed');
  assert.equal((await repo.get(desktopId)).chunks.length, 1);
  await desktopJournal.pushLiveAudio(vault, 'desktop', signal);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: phoneDb });
  const receipts = [];
  await phoneJournal.pullLiveAudio(vault, root, 'phone', signal, receipt => { receipts.push(receipt); });
  assert.deepEqual(receipts, [
    { id: sourceId, title, kind: 'received' },
    { id: sourceId, title, kind: 'received', complete: true },
  ]);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: desktopDb });
  await runCycle(repo, { transcribe: async () => '决定周五进行发布评审' }, { lane: 'audio' });
  const finished = await repo.get(desktopId);
  assert.equal(finished.capture, 'completed');
  assert.equal(finished.realtimeAudioConsent, false);
  assert.equal(automaticMinutesAt(finished, 1234), 1234);
  await runCycle(repo, { minutes: async job => ({ title: '发布评审', sections: [{ heading: '决定', items: [{
    text: '周五进行发布评审', evidence: [{ segmentId: job.snapshot[0].id, revision: job.snapshot[0].revision }],
  }] }], actions: [] }) }, { lane: 'minutes' });
  const final = await repo.get(desktopId);
  assert.equal(final.minutes.title, '发布评审');
  assert.equal(final.minutes.transcriptRevision, final.transcriptRevision);
  assert.deepEqual(await privateRecordingResults(repo, 'local', { vault: otherVault, includeDesktop: true }), []);
  assert.deepEqual((await privateRecordingResults(repo, 'local', { vault: vault.id })).map(value => value.id), [desktopId]);
  await desktopJournal.queueMeeting(vault, root, publicRecord(final));
  await desktopJournal.syncMeetings(vault, root, signal);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: phoneDb });
  assert.equal((await phoneJournal.syncMeetings(vault, root, signal)).received, true);
  const [copy] = await phoneJournal.meetingCopies(vault, root);
  assert.equal(copy.hasMinutes, true);
  assert.equal(copy.sourceId, sourceId);
  assert.equal(copy.recordedAt, recordedAt);
  const opened = await phoneJournal.loadMeetingCopy(vault, root, copy.id);
  assert.equal(opened.recordedAt, recordedAt);
  assert.equal(opened.content.segments[0].text, '决定周五进行发布评审');
  assert.equal(opened.content.minutes.title, '发布评审');

  const oldDesktop = { ...publicRecord(final), id: randomUUID(), syncSourceId: undefined, syncRecording: false,
    createdAt: undefined, recordedAt: undefined, sessions: undefined };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: desktopDb });
  await desktopJournal.queueMeeting(vault, root, oldDesktop);
  await desktopJournal.syncMeetings(vault, root, signal);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: phoneDb });
  await phoneJournal.syncMeetings(vault, root, signal);
  const oldCopy = (await phoneJournal.meetingCopies(vault, root)).find(item => item.sourceId === oldDesktop.id);
  assert.equal(oldCopy.recordedAt, undefined);
  await phoneJournal.annotateMeeting(vault, root, oldCopy.id, { notes: '手机手记' });
  const annotated = (await phoneJournal.meetingCopies(vault, root)).find(item => item.sourceId === oldDesktop.id);
  assert.equal(annotated.firstSyncedAt, oldCopy.firstSyncedAt);
  assert.equal(await phoneJournal.annotateMeeting(vault, root, annotated.id, {notes: '手机手记'}), annotated.id);
  await phoneJournal.syncMeetings(vault, root, signal);

  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: desktopDb });
  await desktopJournal.syncMeetings(vault, root, signal);
  const desktopMeeting = { ...oldDesktop, createdAt: '2026-09-01T00:00:00Z', sessions: [{ startedAt: '2026-09-02T18:15:00Z' }] };
  await desktopJournal.queueMeeting(vault, root, desktopMeeting);
  await desktopJournal.queueMeeting(vault, root, desktopMeeting);
  await desktopJournal.syncMeetings(vault, root, signal);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: phoneDb });
  await phoneJournal.syncMeetings(vault, root, signal);
  const updated = (await phoneJournal.meetingCopies(vault, root)).filter(item => item.sourceId === oldDesktop.id);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].recordedAt, Date.parse('2026-09-02T18:15:00Z'));
  assert.equal((await phoneJournal.loadMeetingCopy(vault, root, updated[0].id)).notes, '手机手记');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: desktopDb });
  const later={...desktopMeeting,recordedAt:Date.parse('2026-09-03T18:15:00Z')};
  await desktopJournal.queueMeeting(vault,root,later);
  const latest=async()=> (await desktopJournal.meetingCopies(vault,root)).find(item=>item.sourceId===oldDesktop.id);
  const corrected=await latest();
  assert.equal(corrected.recordedAt,later.recordedAt);
  await desktopJournal.queueMeeting(vault,root,later);
  assert.equal((await latest()).id,corrected.id);
  await desktopJournal.queueMeeting(vault, root, { ...desktopMeeting, title: '电脑重命名' });
  const linked = (await desktopJournal.meetingCopies(vault, root)).filter(item => item.sourceId === oldDesktop.id);
  assert.equal(linked.length, 1);
  assert.equal((await desktopJournal.loadMeetingCopy(vault, root, linked[0].id)).notes, '手机手记');
  const long = { ...desktopMeeting, id: randomUUID(), minutes: null, title: '跨端长会',
    segments: Array.from({length:10001}, (_, i) => ({id:randomUUID(),revision:1,text:randomBytes(32).toString('hex'),speaker:'甲',startMs:1000*i,endMs:1000*i+1000})) };
  await desktopJournal.queueMeeting(vault, root, long);
  assert.equal((await desktopJournal.syncMeetings(vault, root, signal)).pending, 0);
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: phoneDb });
  await phoneJournal.syncMeetings(vault, root, signal);
  const longTip = (await phoneJournal.meetingCopies(vault, root)).find(item => item.sourceId === long.id);
  const longCopy = await phoneJournal.loadMeetingCopy(vault, root, longTip.id);
  assert.equal(longCopy.content.segments.length, 10001);
  assert.equal(longCopy.content.segments.at(-1).text, long.segments.at(-1).text);
  const compact = {...long,id:randomUUID(),segments:long.segments.map((s,i)=>({...s,id:String(i),text:'好'}))};
  await phoneJournal.queueMeeting(vault,root,compact);
  const beforeLarge = (await signed('/private-sync/delta?extended=1&vault='+vault.id)).data.largeHead;
  await phoneJournal.syncMeetings(vault,root,signal);
  assert.equal((await signed('/private-sync/delta?extended=1&vault='+vault.id)).data.largeHead, beforeLarge+1);
  const previous = (await phoneJournal.meetingCopies(vault, root)).filter(item => item.sourceId === oldDesktop.id);
  assert.equal(previous.length, 1);
  assert.equal(previous[0].title, '电脑重命名');
  const left = await phoneJournal.annotateMeeting(vault,root,previous[0].id,{notes:'同事甲'});
  const right = await phoneJournal.annotateMeeting(vault,root,previous[0].id,{notes:'同事乙'});
  const merged = await phoneJournal.annotateMeeting(vault,root,left,{notes:'同事甲',mergeParent:right});
  assert.equal((await phoneJournal.loadMeetingCopy(vault,root,merged)).notes, '同事甲\n\n同事乙');
  assert.equal((await phoneJournal.meetingCopies(vault,root)).filter(r=>r.sourceId===oldDesktop.id).length,1);
  await assert.rejects(phoneJournal.annotateMeeting(vault,root,left,{notes:'同事甲',mergeParent:right}),/版本已变化/);
  await repo.change(desktopId, record => { record.autoMinutes = { enabled: false, intervalSeconds: 90 }; });
  await privateRecordingResults(repo, 'local', { vault: vault.id });
  assert.equal((await repo.get(desktopId)).autoMinutes.enabled, true);
  await repo.change(desktopId, record => setAutomation(record, { enabled: false }));
  await privateRecordingResults(repo, 'local', { vault: vault.id });
  assert.equal((await repo.get(desktopId)).autoMinutes.enabled, false);
});

test('a direct room opens and observes cancellation and deadline without AbortSignal statics', async t => {
  const bundled = await build({
    stdin: { contents: "export * from './apps/web/src/sync/mobile-direct';", resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node',
  });
  const { createDirectRoom } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { vault, root } = await createVault();
  t.after(() => root.fill(0));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const name of ['any', 'timeout']) {
    const original = AbortSignal[name];
    AbortSignal[name] = undefined;
    t.after(() => { AbortSignal[name] = original; });
  }
  const fetcher = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(url, /\/private-sync\/pair\/start$/);
    assert.equal(init.method, 'POST');
    return Response.json({});
  });
  const opened = new AbortController();
  const { code } = await createDirectRoom(vault, root, opened.signal);
  assert.match(code, /^\d{8}$/);
  assert.equal(fetcher.mock.callCount(), 1);
  opened.abort();

  for (const name of ['AbortError', 'TimeoutError']) {
    let requestStarted;
    const started = new Promise(resolve => { requestStarted = resolve; });
    fetcher.mock.mockImplementationOnce(async (_url, { signal }) => {
      requestStarted();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const controller = new AbortController();
    const pending = createDirectRoom(vault, root, controller.signal);
    const rejected = assert.rejects(pending, { name });
    await started;
    if (name === 'AbortError') controller.abort();
    else t.mock.timers.tick(8000);
    await rejected;
  }
});

test('gather waits for a delayed TURN relay after an early STUN candidate',async()=>{
  const built=await build({entryPoints:['apps/web/src/sync/mobile-direct.ts'],bundle:true,write:false,format:'esm'});
  const {gather}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
  const peer={getConfiguration:()=>({iceServers:[{urls:['stun:example.test','turns:example.test']}]}),
    setLocalDescription:async()=>{},iceGatheringState:'gathering',localDescription:{sdp:'a=candidate:1 1 udp 1 192.0.2.1 12345 typ srflx'}};
  const timer=setTimeout(()=>{
    peer.localDescription.sdp+='\\r\\na=candidate:2 1 udp 1 192.0.2.2 12345 typ relay';
    peer.iceGatheringState='complete';peer.onicegatheringstatechange?.();
  },400);
  try{assert.match(await gather(peer,{},new AbortController().signal,Promise.resolve([])),/typ relay/);}
  finally{clearTimeout(timer);}
});

test('direct ICE credentials retain their room and role across renewal', async t => {
  const secret = randomBytes(32).toString('hex');
  const stun = 'stun:stun.example.test:3478, stun:[2001:db8::1]:3478';
  const turn = 'turn:turn.example.test:3478?transport=udp, turns:turn.example.test:443?transport=tcp';
  const { request, account } = await cloud(t, '', { syncIceEnv: {
    RECORD_SYNC_STUN_URLS: stun, RECORD_SYNC_TURN_URLS: turn, RECORD_SYNC_TURN_SECRET: secret,
  } });
  const owner = await account('ice-owner@example.test');
  const stranger = await account('ice-stranger@example.test');
  const { vault } = await createVault();
  assert.equal((await owner('/private-sync/vault', 'PUT', vault)).status, 201);
  // Exercise the same 160-request rate window without flooding the OS listen backlog.
  const usage = [];
  for (let batch = 0; batch < 5; batch++) {
    usage.push(...await Promise.all(Array.from({ length: 32 }, () => owner('/private-sync/usage'))));
  }
  assert.ok(usage.some(result => result.status === 429));
  const room = { id: randomUUID(), proof: newPairSecret() };
  const guest = { ...room, proof: newPairSecret() };
  const ice = (client, body) => client('/private-sync/direct/ice', 'POST', body);
  const exchange = (body, step, data) => owner('/private-sync/pair/exchange', 'POST', { ...body, frame: { step, data } });
  assert.equal((await owner('/private-sync/pair/start', 'POST', { ...room, direct: true })).status, 201);
  assert.equal((await ice(request, room)).status, 401);
  assert.equal((await ice(stranger, guest)).status, 404);
  assert.equal((await ice(owner, { ...guest, id: randomUUID() })).status, 404);
  // Issuance rounds the expiry up to a whole second. Hold that second
  // for the exact retry, then advance the clock for a real renewal.
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const issued = await ice(owner, guest);
  assert.equal(issued.status, 200);
  assert.deepEqual(await ice(owner, guest), issued);
  assert.equal((await ice(owner, { ...room, proof: newPairSecret() })).status, 404);
  const [discovery, credential] = issued.data.iceServers;
  assert.deepEqual(discovery.urls, stun.split(', '));
  assert.deepEqual(credential.urls, turn.split(', '));
  assert.equal(credential.credential, createHmac('sha1', secret).update(credential.username).digest('base64'));
  const host = await ice(owner, room);
  assert.notEqual(host.data.iceServers[1].username, credential.username);
  const [expiration, identity] = credential.username.split(':');
  const expires = Number(expiration);
  assert.ok(expires > Date.now() / 1000 + 890 && expires <= Date.now() / 1000 + 901);
  now += 2000;
  const renewed = await ice(owner, guest);
  assert.equal(renewed.status, 200);
  const [stunAgain, turnAgain] = renewed.data.iceServers;
  assert.deepEqual(stunAgain, discovery);
  assert.deepEqual(turnAgain.urls, credential.urls);
  assert.equal(turnAgain.username, `${expires+2}:${identity}`);
  assert.equal(turnAgain.credential, createHmac('sha1', secret).update(turnAgain.username).digest('base64'));
  assert.equal((await exchange(guest, 1, 'x'.repeat(12_000))).status, 200);
  assert.equal((await exchange(room, 2, 'y'.repeat(12_000))).status, 200);
  const reissued = Number((await ice(owner, guest)).data.iceServers[1].username.split(':')[0]);
  assert.ok(reissued > Date.now() / 1000 + 890 && reissued <= Date.now() / 1000 + 901);
  assert.equal((await exchange(guest, 3, 'z'.repeat(24_001))).status, 400);

  assert.equal((await owner('/private-sync/pair/close','POST',room)).status,200);
  assert.equal((await owner('/private-sync/pair/close','POST',room)).status,200);
  assert.equal((await ice(owner,room)).status,404);
  const legacy = { id: randomUUID(), proof: newPairSecret() };
  assert.equal((await owner('/private-sync/pair/start', 'POST', legacy)).status, 201);
  assert.deepEqual((await ice(owner, legacy)).data, { iceServers: [] });
  const legacyGuest = { ...legacy, proof: newPairSecret() };
  assert.equal((await exchange(legacyGuest, 1, 'x'.repeat(6001))).status, 400);
  assert.equal((await exchange(legacyGuest, 1, 'x'.repeat(6000))).status, 200);
});

test('selectDirectAddresses prioritizes physical interfaces, filters virtual adapters, and caps at four RFC1918 addresses', async () => {
  const { selectDirectAddresses } = await import('../services/records/src/server.mjs');
  const addresses = selectDirectAddresses({
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    utun0: [{ family: 'IPv4', internal: false, address: '10.8.0.2' }],
    awdl0: [{ family: 'IPv4', internal: false, address: '169.254.1.5' }],
    usb0: [{ family: 'IPv4', internal: false, address: '192.168.50.10' }],
    en0: [
      { family: 'IPv6', internal: false, address: 'fe80::1' },
      { family: 'IPv4', internal: false, address: '8.8.8.8' },
      { family: 'IPv4', internal: false, address: '192.168.1.25' },
    ],
    eth0: [{ family: 'IPv4', internal: false, address: '10.0.0.12' }],
    wlan0: [{ family: 'IPv4', internal: false, address: '172.16.4.8' }],
    en1: [
      { family: 'IPv4', internal: false, address: '192.168.1.25' },
      { family: 'IPv4', internal: false, address: '192.168.2.30' },
    ],
  });
  assert.deepEqual(addresses, ['192.168.1.25', '10.0.0.12', '172.16.4.8', '192.168.2.30']);
});

test('createMobileAudioReceiver fast-skips already-persisted duplicate chunks without re-uploading', async t => {
  const bundled = await build({
    stdin: { contents: "export * from './apps/web/src/sync/mobile-desktop';", resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node',
  });
  const { createMobileAudioReceiver } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const { vault } = await createVault();
  const id = randomUUID(), recordId = randomUUID(), sourceId = randomUUID(), sessionId = randomUUID(), epoch = randomUUID();
  const signal = new AbortController().signal;
  const audioUploads = [];
  let recordingCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url, fixtureOrigin);
    if (target.pathname === '/api/private-sync/recording') {
      recordingCalls += 1;
      return Response.json({
        id: recordId,
        capture: 'recording',
        sources: [{ kind: 'import', id: sourceId, sessionId, epoch, watermark: 1 }],
      });
    }
    if (target.pathname === `/api/records/${recordId}/audio`) {
      const body = JSON.parse(options.body);
      audioUploads.push(body.sequence);
      return Response.json({ durable: true, watermark: body.sequence });
    }
    throw new Error(`Unexpected fetch ${target.pathname}`);
  });

  const receive = createMobileAudioReceiver(vault, signal);
  const pcm = { codec: 'pcm', length: 32_000, bytes: new Uint8Array(32_000) };
  assert.deepEqual(await receive({ kind: 'pcm', id, title: '手机录音', sequence: 0, offset: 0, pcm }), { next: 2, done: false });
  assert.deepEqual(await receive({ kind: 'pcm', id, title: '手机录音', sequence: 1, offset: 16_000, pcm }), { next: 2, done: false });
  assert.equal(recordingCalls, 1);
  assert.deepEqual(audioUploads, []);

  assert.deepEqual(await receive({ kind: 'pcm', id, title: '手机录音', sequence: 2, offset: 32_000, pcm }), { next: 3, done: false, stored: true });
  assert.deepEqual(await receive({ kind: 'pcm', id, title: '手机录音', sequence: 2, offset: 32_000, pcm }), { next: 3, done: false });
  assert.deepEqual(audioUploads, [2]);
});
