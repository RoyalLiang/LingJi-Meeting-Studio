import { DomainError, requireThat } from '../../../packages/records/src/record.mjs';
import { SYNC_PAGE_BYTES, LARGE_SYNC_BYTES } from './private-sync-store.mjs';
import { randomUUID } from 'node:crypto';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';

export const PRIVATE_SYNC_COMPANION = 'https://lingji.rookiehouse.com';
const routes = new Map([
  ['devices', new Set(['GET', 'DELETE'])],
  ['factor', new Set(['GET', 'POST', 'DELETE'])],
  ['factor/enroll', new Set(['POST'])],
  ['usage', new Set(['GET'])],
  ['usage/reclaim-audio', new Set(['POST'])],
  ['profile', new Set(['GET', 'PATCH'])],
  ['audio', new Set(['GET', 'POST', 'DELETE'])],
  ['live-audio', new Set(['GET', 'POST', 'DELETE'])],
  ['live-audio-v2', new Set(['GET', 'POST', 'DELETE'])],
  ['live-receipts', new Set(['GET', 'POST'])],
  ['vault', new Set(['GET', 'PUT'])],
  ['delta', new Set(['GET', 'POST'])],
  ['import-claim', new Set(['POST'])],
  ['delta-large', new Set(['GET', 'POST'])],
  ['pair/close', new Set(['POST'])],
  ['pair/start', new Set(['POST'])],
  ['pair/exchange', new Set(['POST'])],
  ['direct/ice', new Set(['POST'])],
]);

async function jsonResponse(response, limit = SYNC_PAGE_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    requireThat(size <= limit + 4096, 'sync_response_too_large', 502);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new DomainError('sync_server_unavailable', 502); }
}

async function installationId(root) {
  const path = join(root, 'private-sync-device.id');
  try { return (await readFile(path, 'utf8')).trim(); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = randomUUID(), temporary = path + '.' + id;
  await writeFile(temporary, id, { mode: 0o600, flag: 'wx' });
  try {
    await link(temporary, path);
    return id;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return (await readFile(path, 'utf8')).trim();
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export function createDesktopPrivateSync({ origin = PRIVATE_SYNC_COMPANION, fetcher = fetch, root, deviceName = hostname() } = {}) {
  const platform = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform];
  const name = [...deviceName.replace(/\.local$/i, '').trim()].slice(0, 80).join('').toWellFormed();
  let session, deviceId, systemVersion, generation = 0;
  function readSystemVersion() {
    if (platform === 'macOS') return promisify(execFile)('/usr/bin/sw_vers', ['-productVersion'], { timeout: 1500 })
      .then(result => result.stdout.trim(), () => '');
    return Promise.resolve(platform === 'Windows' ? release() : platform === 'Linux' ? '内核 ' + release() : '');
  }
  function startSession(upstream, data, current) {
    const cookie = upstream.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value.startsWith('record_session='));
    requireThat(cookie && typeof data.csrf === 'string' && typeof data.email === 'string', 'sync_sign_in_failed', 502);
    requireThat(generation === current, 'sync_account_changed', 409);
    session = { cookie, csrf: data.csrf, email: data.email, renewAt: Date.now() + 86400000 };
    return { email: data.email, companion: origin };
  }
  async function remote(path, method, body, auth, traceId) {
    try {
      const target = new URL(path, origin);
      const large = target.pathname === '/api/private-sync/delta-large' || target.pathname === '/api/private-sync/usage/reclaim-audio';
      return await fetcher(target, {
        method, redirect: 'error', signal: AbortSignal.timeout(large ? 90000 : 15000),
        headers: {
          Origin: origin,
          ...(traceId ? { 'X-Record-Trace': traceId } : {}),
          ...(platform ? { 'User-Agent': 'LingJi-Desktop-' + platform } : {}),
          ...(root && platform ? {
            'X-LingJi-Device-ID': await (deviceId ??= installationId(root).catch(error => {
              deviceId = undefined;
              throw error;
            })),
            'X-LingJi-Device-Name': encodeURIComponent(name),
            'X-LingJi-Device-OS': encodeURIComponent(await (systemVersion ??= readSystemVersion())),
          } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(auth ? { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new DomainError('sync_server_unavailable', 502);
    }
  }
  return async ({ req, res, path, url, readBody, send, limit }) => {
    const route = path.slice('/api/private-sync/'.length);
    requireThat(req.method === 'GET' || req.headers.origin, 'origin_rejected', 403);
    if (route === 'session' && req.method === 'GET') {
      send(res, 200, { email: session?.email ?? null, companion: origin });
    } else if (route === 'session' && req.method === 'POST') {
      await limit('private-sync-login', 10);
      const body = await readBody(req, 8192);
      const current = body.step && body.step !== 'finish' ? generation : ++generation;
      const upstream = body.step
        ? await remote('/api/auth/account', 'POST', body)
        : await remote(body.register === true ? '/api/auth/register' : '/api/auth/login', 'POST', { email: body.email, password: body.password });
      const data = await jsonResponse(upstream);
      if (!upstream.ok) return send(res, upstream.status, { error: data.error || 'sync_sign_in_failed' });
      requireThat(generation === current, 'sync_account_changed', 409);
      send(res, 200, body.step && body.step !== 'finish' ? data : startSession(upstream, data, current));
    } else if (route === 'session' && req.method === 'DELETE') {
      const previous = session;
      const current = ++generation;
      if (previous) {
        const upstream = await remote('/api/auth/logout', 'POST', null, previous);
        requireThat(upstream.ok || upstream.status === 401, 'sync_sign_out_failed', 502);
      }
      requireThat(generation === current, 'sync_account_changed', 409);
      session = undefined;
      send(res, 200, { ok: true });
    } else {
      const upgrade = route === 'account-upgrade' && req.method === 'POST';
      requireThat(upgrade || routes.get(route)?.has(req.method), 'not_found', 404);
      const auth = session;
      requireThat(auth, 'sync_sign_in_required', 401);
      if (Date.now() >= auth.renewAt && !upgrade) {
        auth.refresh ??= (async () => {
          const response = await remote('/api/private-sync/mobile-session', 'POST', {}, auth);
          if (session !== auth) throw new DomainError('sync_account_changed', 409);
          if (response.status === 401) session = undefined;
          const fresh = await jsonResponse(response);
          const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value.startsWith('record_session='));
          requireThat(response.ok && cookie && fresh.email === auth.email && typeof fresh.csrf === 'string',
            'sync_sign_in_required', response.status === 401 ? 401 : 502);
          if (session !== auth) throw new DomainError('sync_account_changed', 409);
          Object.assign(auth, {cookie, csrf:fresh.csrf, renewAt:Date.now()+86400000});
        })().finally(() => { auth.refresh = null; });
        await auth.refresh;
      }
      const pageLimit = route === 'delta-large' ? LARGE_SYNC_BYTES : SYNC_PAGE_BYTES;
      const body = req.method === 'GET' || (req.method === 'DELETE' && (route === 'audio' || route.startsWith('live-audio')))
        ? null : await readBody(req, upgrade ? 8192 : pageLimit);
      const current = generation;
      const upstream = await remote(path + url.search, req.method, body, auth, res?.getHeader?.('X-Record-Trace'));
      if (session !== auth) throw new DomainError('sync_account_changed', 409);
      if (upstream.status === 401 && !upgrade) session = undefined;
      const data = await jsonResponse(upstream, pageLimit);
      if (upstream.ok && upgrade && body.step === 'finish') {
        send(res, 200, startSession(upstream, data, current));
        return;
      }
      send(res, upstream.status, upstream.ok ? data : { error: data.error || 'sync_request_failed' });
    }
  };
}
