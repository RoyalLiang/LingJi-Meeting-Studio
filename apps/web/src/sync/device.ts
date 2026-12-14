import { databaseOpener } from '../local-database.ts';
import type { Vault } from './vault';

export type DeviceVault = { vault: Vault; root: Uint8Array<ArrayBuffer>; kit?: string };
type StoredVault = { vault: Vault; key: CryptoKey; nonce: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };

const encode = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });
const associatedData = (account: string, vault: Vault) =>
  encode.encode(JSON.stringify(['lingji-trusted-device/1', account, vault.id, vault.salt]));

const database = databaseOpener(() => {
  const request = indexedDB.open('lingji-trusted-device', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('vaults');
  return request;
});

const lockedAccounts = new Set<string>();
const lockKey = (account: string) => ['revoked', account];

export async function setDeviceVaultLocked(account: string, locked: boolean, signOut = false) {
  if (locked) lockedAccounts.add(account);
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('vaults', 'readwrite', {durability:'strict'});
    const store = tx.objectStore('vaults');
    if (locked && signOut) {
      // Legacy accounts may have no other path to recover a local recording key.
      const saved = store.get(account);
      saved.onsuccess = () => { if (saved.result?.vault?.account) store.delete(account); };
    }
    if (locked) store.put(true, lockKey(account));
    else store.delete(lockKey(account));
    tx.oncomplete = () => { if (!locked) lockedAccounts.delete(account); resolve(); };
    tx.onabort = () => reject(tx.error ?? new Error('本机资料库锁定状态保存失败'));
  });
}

export async function readDeviceVault(account: string, expected?: Vault): Promise<DeviceVault | null> {
  if (lockedAccounts.has(account)) return null;
  const db = await database();
  const saved = await new Promise<StoredVault | undefined>((resolve, reject) => {
    const tx = db.transaction('vaults');
    const store = tx.objectStore('vaults');
    const revoked = store.getKey(lockKey(account)), request = store.get(account);
    tx.oncomplete = () => resolve(revoked.result === undefined ? request.result : undefined);
    tx.onabort = () => reject(tx.error ?? new Error('本机资料库读取失败'));
  });
  if (!saved || (expected && (saved.vault.id !== expected.id || saved.vault.salt !== expected.salt))) return null;
  const bytes = new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: saved.nonce, additionalData: associatedData(account, saved.vault),
  }, saved.key, saved.ciphertext));
  try {
    if (lockedAccounts.has(account)) return null;
    if (bytes.length < 32) throw new Error('本机同步密钥无效');
    return { vault: saved.vault, root: bytes.slice(0, 32), kit: decode.decode(bytes.subarray(32)) || undefined };
  } finally { bytes.fill(0); }
}

export async function rememberDeviceVault(account: string, draft: DeviceVault, onlyIfAbsent = false) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const backup = encode.encode(draft.kit ?? '');
  const bytes = new Uint8Array(draft.root.length + backup.length);
  bytes.set(draft.root);
  bytes.set(backup, draft.root.length);
  backup.fill(0);
  let ciphertext: ArrayBuffer;
  try {
    ciphertext = await crypto.subtle.encrypt({
      name: 'AES-GCM', iv: nonce, additionalData: associatedData(account, draft.vault),
    }, key, bytes);
  } finally { bytes.fill(0); }
  const db = await database();
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction('vaults', 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve(true);
    tx.onabort = () => {
      if (onlyIfAbsent && tx.error?.name === 'ConstraintError') resolve(false);
      else reject(tx.error ?? new Error('本机同步密钥保存失败'));
    };
    const store = tx.objectStore('vaults');
    const record = { vault: draft.vault, key, nonce, ciphertext } satisfies StoredVault;
    const revoked = store.getKey(lockKey(account));
    revoked.onsuccess = () => {
      if (revoked.result !== undefined || lockedAccounts.has(account)) {
        tx.abort();
        return;
      }
      if (onlyIfAbsent) store.add(record, account);
      else store.put(record, account);
    };
  });
}
