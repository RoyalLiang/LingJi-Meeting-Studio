import { createHash } from 'node:crypto';
import { createPublishedContent, ShareContentError } from '../../../packages/records/src/published-content.mjs';
import { encryptShare, shareFingerprint } from '../../../packages/records/src/encrypted-share.mjs';
import { createSecretStore } from './integrations/secret-store.mjs';
import { DomainError, requireThat } from '../../../packages/records/src/record.mjs';

const pendingDeadline = value => (value.lastAttemptAt ?? value.createdAt) + 86460000;
const activeShare = value => !value.revoked && (value.expires || pendingDeadline(value)) > Date.now();
// Expiry closes the upload window, but the user must still be able to retry
// an unconfirmed revocation when a relay's rolling quota opens again.
function cancelPendingUpload(current) {
  if (current.revoked || current.expires) return;
  current.cancellationPending = true;
  delete current.envelope;
}
const publicLink = value => ({ id: value.id, requestId: value.requestId, fingerprint: value.fingerprint, scope: value.scope, expires: value.expires, revoked: value.revoked, pending: !value.expires && !value.revoked && (Boolean(value.cancellationPending) || activeShare(value)), cancellationPending: Boolean(value.cancellationPending), ...(value.needsCheck && !value.revoked ? {
  verificationUrl: new URL('/share-check/' + createHash('sha256').update(value.requestId + ':' + value.token).digest('hex'), value.origin).href,
} : {}), url: value.expires && activeShare(value) && !value.cancellationPending ? `${value.origin}/s/${value.token}#${value.key}` : undefined });
export function createEncryptedSharing(repo, { fetcher = fetch, origin = 'https://rookiecode.com' } = {}) {
  const working = new Map();
  let secretStore;
  async function secrets() {
    return (secretStore ??= createSecretStore(repo.root).catch(error => { secretStore = undefined; throw error; }));
  }
  const scopeFor = value => JSON.stringify(['encrypted-share', value.owner, value.recordId, value.id]);
  async function readShare(value) {
    if (value.revoked) return value;
    const store = await secrets();
    if (!value.sealedKeys && value.key && value.revokeToken) {
      value = await repo.change(value.id, current => {
        if (current.revoked || current.sealedKeys) return;
        current.sealedKeys = store.seal(scopeFor(current), { key: current.key, revokeToken: current.revokeToken });
        delete current.key; delete current.revokeToken;
      });
    }
    return value.sealedKeys ? { ...value, ...store.open(scopeFor(value), value.sealedKeys) } : value;
  }
  async function request(path, body, method = 'POST') {
    let response;
    try { response = await fetcher(origin + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(25000), redirect: 'error' }); }
    catch { throw new DomainError('encrypted_share_unavailable', 503); }
    const value = await response.json().catch(() => ({}));
    if (response.status === 428 && value.error === 'share_check_required') throw new DomainError('encrypted_share_check_required', 428);
    if (!response.ok) throw new DomainError(response.status === 429 ? 'encrypted_share_limit' : response.status === 409 ? 'encrypted_share_conflict' : response.status === 404 ? 'encrypted_share_missing' : 'encrypted_share_unavailable', response.status === 429 ? 429 : 503);
    return value;
  }
  async function publishRequest(value, path, body, method) {
    try { return await request(path, body, method); }
    catch (error) {
      if (error.code === 'encrypted_share_check_required') {
        await repo.change(value.id, current => { if (!current.revoked) current.needsCheck = true; });
      } else if (method === 'DELETE' && value.needsCheck && !value.expires && error.code === 'encrypted_share_limit') {
        // A previous challenge may still be marked locally when the relay
        // has already accepted its proof and now rejects the tombstone.
        await repo.change(value.id, cancelPendingUpload);
      }
      throw error;
    }
  }
  async function owned(owner, recordId, id) {
    const value = await repo.get(id);
    requireThat(value?.kind === 'encrypted-share' && value.owner === owner && value.recordId === recordId, 'not_found', 404);
    return readShare(value);
  }
  return {
    async list(owner, recordId) { const rows = (await repo.list('encrypted-share', owner)).filter(value => value.owner === owner && value.recordId === recordId);
      return Promise.all(rows.map(async row => publicLink(activeShare(row) ? await readShare(row) : row))); },
    async create(owner, record, input) {
      requireThat(input.confirmed === true, 'share_confirmation_required', 400);
      requireThat(['minutes', 'full'].includes(input.scope) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.requestId), 'invalid_share_scope', 400);
      const id = `encrypted-share:${input.requestId}`;
      requireThat(typeof input.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(input.fingerprint), 'share_content_changed', 409);
      if (working.has(id)) { await working.get(id); const value = await owned(owner, record.id, id); requireThat(value.scope === input.scope && value.fingerprint === input.fingerprint, 'share_content_changed', 409); return publicLink(value); }
      const upload = (async () => {
        let value = await repo.get(id);
        if (value) { value = await owned(owner, record.id, id); requireThat(value.scope === input.scope && value.fingerprint === input.fingerprint, 'share_content_changed', 409); }
        else {
          const active = (await repo.list('encrypted-share', owner)).filter(item => item.owner === owner && activeShare(item) && !item.cancellationPending);
          if (active.length >= 20) {
            // A pending upload cannot be retried from a meeting that has been removed.
            // Retain its revocation credentials in case the relay already committed it.
            let used = active.length;
            const removed = new Map();
            for (const item of active) {
              if (item.expires || item.recordId === record.id || working.has(item.id)) continue;
              if (!removed.has(item.recordId)) {
                const meeting = await repo.get(item.recordId);
                removed.set(item.recordId, !meeting || meeting.deleted === true);
              }
              if (removed.get(item.recordId) && --used < 20) break;
            }
            requireThat(used < 20, 'share_limit', 429);
          }
          let encrypted;
          try { const content = createPublishedContent(record, input.scope); requireThat(await shareFingerprint(content) === input.fingerprint, 'share_content_changed', 409); encrypted = await encryptShare(content); }
          catch (error) { if (error instanceof ShareContentError) throw new DomainError(error.code, error.status); throw error; }
          const { key, revokeToken, ...payload } = encrypted;
          const identity = { id, owner, recordId: record.id };
          const sealedKeys = (await secrets()).seal(scopeFor(identity), { key, revokeToken });
          value = { ...await repo.insert({ ...identity, kind: 'encrypted-share', origin, scope: input.scope, fingerprint: input.fingerprint, ...payload, sealedKeys, requestId: input.requestId, createdAt: Date.now(), expires: 0, revoked: false }), key, revokeToken };
        }
        requireThat(activeShare(value) && !value.cancellationPending, 'share_expired_or_revoked', 410);
        if (value.expires) return publicLink(value);
        await repo.change(id, current => {
          requireThat(activeShare(current) && !current.cancellationPending, 'share_expired_or_revoked', 410);
          current.lastAttemptAt = Date.now();
        });
        const result = await publishRequest(value, '/api/encrypted-shares', { requestId: value.requestId, token: value.token, revokeToken: value.revokeToken, envelope: value.envelope });
        requireThat(result.path === `/s/${value.token}` && typeof result.id === 'string' && Number.isFinite(result.expires) && result.expires > Date.now() && result.expires <= Date.now() + 86460000, 'encrypted_share_unavailable', 503);
        const saved = await repo.change(id, current => { delete current.needsCheck; current.expires = result.expires; current.remoteId = result.id; delete current.envelope; });
        return publicLink({ ...saved, key: value.key });
      })();
      working.set(id, upload);
      try { return await upload; } finally { if (working.get(id) === upload) working.delete(id); }
    },
    async revoke(owner, recordId, id) {
      if (working.has(id)) await working.get(id).catch(() => {}); // An upload failure can still mean the relay committed.
      const value = await owned(owner, recordId, id);
      if (value.revoked) return { revoked: true };
      if (!value.expires && !value.needsCheck) await repo.change(id, cancelPendingUpload);
      const result = await publishRequest(value, `/api/encrypted-shares/${value.token}`, { requestId: value.requestId, revokeToken: value.revokeToken }, 'DELETE');
      requireThat(result.revoked === true, 'encrypted_share_unavailable', 503);
      await repo.change(id, current => { current.revoked = true; delete current.cancellationPending; delete current.needsCheck; delete current.envelope; delete current.sealedKeys; delete current.key; delete current.revokeToken; });
      return { revoked: true };
    }
  };
}
