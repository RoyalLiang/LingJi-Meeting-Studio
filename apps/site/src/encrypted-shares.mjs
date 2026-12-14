import { requestBudget } from './request-limit.mjs';
import { ShareContentError, MAX_PUBLISHED_BYTES } from '../../../packages/records/src/published-content.mjs';
import { normalizeEncryptedEnvelope, SHARE_TOKEN } from '../../../packages/records/src/encrypted-share.mjs';

const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff' };
const json = (value, status = 200) => Response.json(value, { status, headers });
const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, '0')).join('');
const upload = requestBudget(10000, 120), read = requestBudget(10000, 120), revoke = requestBudget(10000, 120), status = requestBudget(10000, 600);
function limit(request) {
  const reserve = request.method === 'DELETE' ? revoke : request.method === 'GET'
    ? (new URL(request.url).pathname.endsWith('/status') ? status : read) : upload;
  if (!reserve(request)) throw new ShareContentError('share_upload_limit', 429);
}
async function creator(request, env, db) {
  const secret = env.SHARE_RATE_SECRET || env.SHARE_TURNSTILE_SECRET_KEY || env.SITE_SESSION_SECRET ||
    (await db.prepare('SELECT salt FROM encrypted_share_salt WHERE id=?').bind(1).first())?.salt;
  requireThat(secret, 'sharing_not_configured', 503);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  // Count pre-migration uploads until their hourly window closes. Never persist the old IP hash again.
  const [creatorHash, legacyHash] = await Promise.all([hash(JSON.stringify(['lingji-creator/v1', secret, ip])), hash(ip)]);
  return { creatorHash, legacyHash };
}
const expireChecks = now => ({
  sql: 'DELETE FROM encrypted_share_checks WHERE id IN (SELECT id FROM encrypted_share_checks WHERE expires_at<=? ORDER BY expires_at LIMIT 128)',
  params: [now]
});
export function retentionQueries(now) {
  return [
    {sql:"UPDATE encrypted_shares SET payload=NULL WHERE id IN (SELECT id FROM encrypted_shares WHERE expires_at<=? AND payload IS NOT NULL ORDER BY expires_at LIMIT 64)", params:[now]},
    {sql:"UPDATE encrypted_shares SET creator_hash='' WHERE id IN (SELECT id FROM encrypted_shares WHERE created_at<=? AND creator_hash<>'' ORDER BY created_at LIMIT 128)", params:[now-3600000]},
    expireChecks(now)
  ];
}
async function expireShares(db, now) {
  for (const {sql, params} of retentionQueries(now)) await db.prepare(sql).bind(...params).run();
}
async function input(request, maxBytes = MAX_PUBLISHED_BYTES) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new ShareContentError('invalid_encrypted_share', 400);
  const reader = request.body?.getReader();
  if (!reader) throw new ShareContentError('invalid_encrypted_share', 400);
  const chunks = []; let size = 0;
  try {
    for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > maxBytes) throw new ShareContentError('share_too_large', 413); chunks.push(part.value); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new ShareContentError('invalid_encrypted_share', 400); }
  } finally { await reader.cancel().catch(() => {}); }
}
const requireThat = (condition, code = 'invalid_encrypted_share', status = 400) => { if (!condition) throw new ShareContentError(code, status); };
function insertShare(db, { id, requestId, tokenHash, revokeHash, creatorHash, legacyHash, payload, payloadHash, now, revoked = null }) {
  // A tombstone consumes the same durable upload quota as a new encrypted object.
  return db.prepare('INSERT INTO encrypted_shares (id,request_id,token_hash,revoke_hash,creator_hash,payload,payload_hash,created_at,expires_at,revoked_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM encrypted_shares WHERE creator_hash IN (?,?) AND created_at>?)<20 AND (SELECT COUNT(*) FROM encrypted_shares WHERE created_at>?)<2000').bind(id, requestId, tokenHash, revokeHash, creatorHash, payload, payloadHash, now, now + 86400000, revoked, creatorHash, legacyHash, now - 3600000, now - 86400000).run();
}

// Capacity is a rolling window, including revocation tombstones. A denied
// request can scrub stale rows, but must never release a live quota slot.
const nextMaintenance = new WeakMap();
async function capacityError(binding, db, identity, now) {
  const error = new ShareContentError('share_upload_limit', 429);
  if (now >= (nextMaintenance.get(binding) || 0)) {
    nextMaintenance.set(binding, now + 60000);
    await expireShares(db, now).catch(() => {});
  }
  try {
    const cutoff = await db.prepare(`SELECT
      (SELECT created_at FROM encrypted_shares WHERE creator_hash IN (?,?) AND created_at>? ORDER BY created_at DESC LIMIT 1 OFFSET 19) AS hourly,
      (SELECT created_at FROM encrypted_shares WHERE created_at>? ORDER BY created_at DESC LIMIT 1 OFFSET 1999) AS daily`)
      .bind(identity.creatorHash, identity.legacyHash, now - 3600000, now - 86400000).first();
    const next = Math.max((cutoff.hourly ?? 0) + 3600000, (cutoff.daily ?? 0) + 86400000);
    error.retryAfter = Math.max(1, Math.min(86400, Math.ceil((next - now) / 1000)));
  } catch { /* A retry estimate is optional. Keep the original quota decision. */ }
  return error;
}

function checkEnabled(env) {
  if (!env.SHARE_TURNSTILE_SITE_KEY && !env.SHARE_TURNSTILE_SECRET_KEY) return false;
  requireThat(/^[a-zA-Z0-9_-]{1,100}$/.test(env.SHARE_TURNSTILE_SITE_KEY || '') && env.SHARE_TURNSTILE_SECRET_KEY, 'share_check_unavailable', 503);
  return true;
}
async function requireCheck(env, db, requestId, token, now) {
  if (!checkEnabled(env)) return;
  const id = await hash(requestId + ':' + token);
  const grant = await db.prepare('SELECT 1 FROM encrypted_share_checks WHERE id=? AND expires_at>?').bind(id, now).first();
  requireThat(grant, 'share_check_required', 428);
}
async function checkPage(request, env, id) {
  requireThat(checkEnabled(env) && env.DB, 'not_found', 404);
  if (request.method === 'GET') {
    const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>验证分享 · 聆记</title><style>html{color-scheme:light dark}body{max-width:28rem;margin:12vh auto;padding:1.25rem;font:1rem/1.55 system-ui}button{font:inherit;padding:.5rem 1rem}</style><main><h1>验证分享</h1><div id="verification" data-sitekey="${env.SHARE_TURNSTILE_SITE_KEY}"></div><p role="status" aria-live="polite"></p><button hidden>重新验证</button><noscript>请启用 JavaScript 后重试。</noscript></main><script src="/share-check.js"></script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=showShareCheck&amp;render=explicit" defer></script></html>`;
    return new Response(body, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" } });
  }
  requireThat(request.method === 'POST', 'not_found', 404);
  limit(request);
  const token = (await input(request, 4096))?.token;
  requireThat(typeof token === 'string' && token.length > 0 && token.length <= 2048);
  let result;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret: env.SHARE_TURNSTILE_SECRET_KEY, response: token, ...(request.headers.get('cf-connecting-ip') ? {remoteip:request.headers.get('cf-connecting-ip')} : {}) }),
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) result = await response.json();
  } catch { /* Never grant a check when verification is unavailable. */ }
  requireThat(result, 'share_check_unavailable', 503);
  requireThat(result.success === true && result.hostname === new URL(request.url).hostname &&
    result.action === 'encrypted_share' && result.cdata === id, 'share_check_failed', 403);
  const db = env.DB.withSession('first-primary'), now = Date.now();
  const expired = expireChecks(now);
  await db.prepare(expired.sql).bind(...expired.params).run();
  await db.prepare('INSERT INTO encrypted_share_checks(id,expires_at) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at').bind(id, now + 300000).run();
  return json({ verified: true });
}
export async function encryptedShareRoute(request, env) {
  const path = new URL(request.url).pathname;
  const check = /^\/share-check\/([a-f0-9]{64})$/.exec(path);
  if (check) return checkPage(request, env, check[1]);
  if (/^\/s\/[A-Za-z0-9_-]{43}$/.test(path) && request.method === 'GET') {
    const asset = await env.ASSETS.fetch(new Request(new URL('/encrypted.html', request.url)));
    return new Response(asset.body, { status: asset.status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'Permissions-Policy': 'microphone=(), camera=()' } });
  }
  if (!path.startsWith('/api/encrypted-shares')) return null;
  limit(request);
  requireThat(env.DB, 'sharing_not_configured', 503);
  const db = env.DB.withSession('first-primary'), now = Date.now();
  if (path === '/api/encrypted-shares' && request.method === 'POST') {
    const value = await input(request);
    requireThat(value && SHARE_TOKEN.test(value.token) && SHARE_TOKEN.test(value.revokeToken) && value.token !== value.revokeToken && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.requestId));
    requireThat(Object.keys(value).sort().join(',') === 'envelope,requestId,revokeToken,token');
    const envelope = normalizeEncryptedEnvelope(value.envelope), payload = JSON.stringify(envelope);
    const [tokenHash, revokeHash, payloadHash] = await Promise.all([hash(value.token), hash(value.revokeToken), hash(payload)]);
    const find = () => db.prepare('SELECT id,request_id,revoke_hash,payload_hash,expires_at,revoked_at FROM encrypted_shares WHERE token_hash=?').bind(tokenHash).first();
    const reply = row => {
      requireThat(row.request_id === value.requestId && row.revoke_hash === revokeHash, 'publish_request_conflict', 409);
      requireThat(!row.revoked_at && row.expires_at > now, 'share_expired_or_revoked', 410);
      requireThat(row.payload_hash === payloadHash, 'publish_request_conflict', 409);
      return json({ id: row.id, path: `/s/${value.token}`, expires: row.expires_at });
    };
    const existing = await find(); if (existing) return reply(existing);
    await requireCheck(env, db, value.requestId, value.token, now);
    const id = crypto.randomUUID(), expires = now + 86400000;
    const identity = await creator(request, env, db);
    // Quotas and insertion share one SQLite statement, including across Worker instances.
    try {
      const result = await insertShare(db, { id, requestId: value.requestId, tokenHash, revokeHash, ...identity, payload, payloadHash, now });
      requireThat(result.meta.changes, 'share_upload_limit', 429);
    } catch (error) {
      let committed; try { committed = await find(); } catch { throw new ShareContentError('publish_retry_required', 503); }
      if (committed) return reply(committed);
      if (error.code === 'share_upload_limit') throw await capacityError(env.DB, db, identity, now);
      if (error instanceof ShareContentError) throw error;
      throw new ShareContentError('publish_retry_required', 503);
    }
    await expireShares(db, now).catch(() => {});
    return json({ id, path: `/s/${value.token}`, expires }, 201);
  }
  const match = path.match(/^\/api\/encrypted-shares\/([A-Za-z0-9_-]{43})(\/status)?$/);
  requireThat(match, 'not_found', 404);
  const tokenHash = await hash(match[1]);
  const fields = match[2] ? 'revoked_at,expires_at,payload IS NOT NULL AS present'
    : request.method === 'DELETE' ? 'id,request_id,revoke_hash,revoked_at,payload IS NOT NULL AS present' : 'expires_at,revoked_at,payload,payload_hash';
  const find = () => db.prepare('SELECT ' + fields + ' FROM encrypted_shares WHERE token_hash=?').bind(tokenHash).first();
  let row = await find();
  if (request.method === 'DELETE' && !match[2]) {
    const value = await input(request);
    requireThat(value && SHARE_TOKEN.test(value.revokeToken) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.requestId), 'not_found', 404);
    const revokeHash = await hash(value.revokeToken);
    if (!row) {
      await requireCheck(env, db, value.requestId, match[1], now);
      const identity = await creator(request, env, db);
      let limited = false;
      try { const result = await insertShare(db, { id: crypto.randomUUID(), requestId: value.requestId, tokenHash, revokeHash, ...identity, payload: null, payloadHash: '', now, revoked: now }); limited = !result.meta.changes; } catch { /* Reconcile a racing create or a committed tombstone before reporting success. */ }
      row = await find();
      if (!row && limited) throw await capacityError(env.DB, db, identity, now);
      requireThat(row, 'publish_retry_required', 503);
    }
    requireThat(revokeHash === row.revoke_hash && value.requestId === row.request_id, 'not_found', 404);
    if (!row.revoked_at || row.present) await db.prepare('UPDATE encrypted_shares SET revoked_at=COALESCE(revoked_at,?),payload=NULL WHERE id=?').bind(now, row.id).run();
    return json({ revoked: true });
  }
  requireThat(request.method === 'GET', 'method_not_allowed', 405);
  requireThat(row && !row.revoked_at && row.expires_at > now && (match[2] ? row.present : row.payload), 'share_expired_or_revoked', 404);
  if (match[2]) return json({ valid: true, expires: row.expires_at });
  requireThat(await hash(row.payload) === row.payload_hash, 'shared_content_unavailable', 503);
  return json({ envelope: JSON.parse(row.payload), expires: row.expires_at });
}
