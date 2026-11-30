import { randomBytes, randomUUID, createHash, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { access, link, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

async function installOnce(file, contents) {
  const candidate = file + '.' + randomUUID();
  try {
    await writeFile(candidate, contents, { flag: 'wx', mode: 0o600, flush: true });
    try { await link(candidate, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { await unlink(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function readLocalKey(file, create) {
  try { return await readFile(file); } catch (error) {
    if (error.code !== 'ENOENT' || !create) throw error;
    await installOnce(file, randomBytes(32));
    return readFile(file);
  }
}

async function readManagedKey(file, previous) {
  if (!isAbsolute(file)) throw new Error('integrations_key_path_invalid');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== 32) throw new Error('integrations_key_invalid');
    const key = await handle.readFile();
    const old = await readFile(previous).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (old && (key.length !== old.length || !timingSafeEqual(key, old))) throw new Error('integrations_key_mismatch');
    return key;
  } finally { await handle.close(); }
}

let desktopKey;
export function useDesktopIntegrationKey(root, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('integrations_key_invalid');
  desktopKey = {root:resolve(root),key};
}

// Managed keys are supplied by the host and never copied into the data directory.
export async function createSecretStore(root, { create = true, keyFile = process.env.RECORD_INTEGRATIONS_KEY_FILE } = {}) {
  const file = join(root, 'integrations.key');
  const marker = join(root, 'integrations.key-id');
  const previous = await readFile(marker, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  // A crash during native migration can leave the OS pin before the fingerprint.
  if (previous === undefined && desktopKey?.root !== resolve(root)) {
    const pinned = await access(join(root, 'integrations.os-key-id')).then(() => true, error => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    if (pinned) throw new Error('integrations_key_unavailable');
  }
  let key;
  if (keyFile) key = await readManagedKey(keyFile,file);
  else if (desktopKey?.root === resolve(root)) key = desktopKey.key;
  else key = await readLocalKey(file, create && previous === undefined);
  if (key.length !== 32) throw new Error('integrations_key_invalid');
  const fingerprint = createHash('sha256').update(key).digest('hex');
  if (previous === undefined) await installOnce(marker, fingerprint);
  if ((previous ?? await readFile(marker, 'utf8')) !== fingerprint) throw new Error('integrations_key_mismatch');
  return {
    seal(scope, value) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(scope));
      const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
    },
    open(scope, value) {
      const bytes = Buffer.from(value, 'base64'), decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12));
      decipher.setAAD(Buffer.from(scope)); decipher.setAuthTag(bytes.subarray(12,28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    }
  };
}
