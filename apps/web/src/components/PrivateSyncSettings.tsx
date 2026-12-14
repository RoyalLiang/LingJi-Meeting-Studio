import { memo, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowsClockwise, FileText, Phone, Shield, SignOut, User } from '@phosphor-icons/react';
import { api, ApiError, messageOf } from '../api';
import type { RecordDetail, RecordListItem } from '../model';
import { createVault, recoverVault, type Envelope, type Vault } from '../sync/vault';
import { authenticateAccount, openAccountVault, wrapAccountVault } from '../sync/account';
import { readDeviceVault, rememberDeviceVault, setDeviceVaultLocked, type DeviceVault } from '../sync/device';
import { clearJournalCache, loadMeetingCopy, meetingCopies, queueMeeting, syncMeetings, type CopySummary } from '../sync/journal';
import { copyMeetingTime } from '../sync/meeting-time';
import type { WorkspaceDirectory } from '../workspace-model';
import { LIVE_AUDIO_FLUSH_THRESHOLD, acknowledgeMobileRecording, nextMobileRecording, pushLiveAudio, receiveMobileRecordings } from '../sync/mobile';
import { claimRecording, createMobileAudioReceiver, importGuard, receiveLiveAudio, recoverMobileSeals } from '../sync/mobile-desktop';
import { Button, Modal } from './ui';
import { AccountStorageUsageView, storageSize, type AccountStorageUsage } from './AccountStorage';
import { AccountNavigation } from './AccountNavigation';
import { FeedbackNotice } from './FeedbackNotice';
import { MobileDirectReceive } from './MobileDirectAudio';
import { MobileAccountDevices, MobileAccountFactor } from './MobileAccountPanels';
import './PrivateSyncSettings.css';

type Session = { email: string | null; companion: string };
type Invitation = Awaited<ReturnType<typeof import('../sync/pairing').createInvitation>>;

export type AccountOverview = {
  status: 'local' | 'offline' | 'connecting' | 'locked' | 'unlocked';
  automatic: boolean;
  copies: number;
  retrying: boolean;
  displayName: string;
};

const accountTabs = [
  ['account', '账号与同步'], ['security', '设备与安全'],
  ['phone', '手机记录'], ['space', '空间与权益'],
] as const;

type DesktopAccountTab = 'overview' | 'account' | 'sync' | 'devices' | 'security' | 'space';

function AccountSection({ title, plain = false, children }: { title: string; plain?: boolean; children: ReactNode }) {
  return <section className="account-section">
    <header><h2>{title}</h2></header>
    <div className={plain ? 'account-panel is-plain' : 'account-panel'}>{children}</div>
  </section>;
}

function downloadKit(text: string) {
  const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'LingJi-Recovery-Kit.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function syncError(error: unknown) {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      sync_invalid_operations: '会议超过本次同步上限',
      sync_quota_exceeded: '云端资料库空间已满',
      sync_server_unavailable: '暂时无法连接同步服务，已排队的内容会保留在本机',
      sync_sign_in_required: '请重新登录同步账号',
      sync_vault_exists: '该账号已创建加密资料库，请刷新后解锁',
      invalid_credentials: '邮箱或密码有误',
      already_exists: '该邮箱已注册，请登录',
      sync_pair_unavailable: '配对已过期或已被另一台设备领取',
      sync_restore_conflict: '先前恢复的副本已删除或过期',
    };
    if (messages[error.code]) return messages[error.code];
  }
  if (error instanceof DOMException && error.name === 'OperationError') return '无法解密同步资料，请核对恢复密钥。';
  return messageOf(error);
}

function readSeenMap(storageKey?: string) {
  const map = new Map<string, string>();
  if (!storageKey) return map;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') map.set(key, value);
      }
    }
  } catch {}
  return map;
}

function writeSeenMap(storageKey: string | undefined, map: Map<string, string>) {
  if (!storageKey) return;
  try {
    const obj: Record<string, string> = {};
    for (const [key, value] of map) obj[key] = value;
    localStorage.setItem(storageKey, JSON.stringify(obj));
  } catch {}
}

export const PrivateSyncSettings = memo(function PrivateSyncSettings({ desktop, email, accountLogin, accountChanged, record, restored, imported, overviewChanged, onCopies, copyOpener, localRecords, directories, online = true, visible = true, recording = false }: {
  desktop: boolean;
  email?: string;
  accountLogin?: { email: string; material: Uint8Array<ArrayBuffer> };
  accountChanged?: (email: string | null) => void;
  overviewChanged?: (overview: AccountOverview) => void;
  onCopies?: (copies: CopySummary[]) => void;
  copyOpener?: { current: ((copy: CopySummary, onFailure: (error: string) => void) => void) | null };
  localRecords?: RecordListItem[];
  directories?: WorkspaceDirectory[];
  record?: RecordDetail | null;
  restored?: (id: string) => void;
  imported?: () => void;
  online?: boolean;
  visible?: boolean;
  recording?: boolean;
}) {
  const [tab, setTab] = useState<typeof accountTabs[number][0] | DesktopAccountTab>(desktop ? 'overview' : 'account');
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const scroller = rootRef.current?.closest?.<HTMLElement>('.settings-pages');
    if (scroller) scroller.scrollTop = 0;
  }, [tab]);
  const [storage, setStorage] = useState<{ email: string; usage: AccountStorageUsage | null }>();
  const [storageRefresh, refreshStorage] = useState(0);
  const [reclaimOpen, setReclaimOpen] = useState(false);
  const [reclaimBusy, setReclaimBusy] = useState(false);
  const [reclaimError, setReclaimError] = useState('');
  const reclaiming = useRef(false);
  const [session, setSession] = useState<Session | null>(null);
  const [register, setRegister] = useState(false);
  const [legacyPrompt, setLegacyPrompt] = useState(false);
  const [factorRequired, setFactorRequired] = useState(false);
  const [legacyAccount, setLegacyAccount] = useState(false);
  const [newLoginNeeded, setNewLoginNeeded] = useState(false);
  const [emptyUpgrade, setEmptyUpgrade] = useState(false);
  const [showLogin, setShowLogin] = useState(false);
  const [vault, setVault] = useState<Vault>();
  const [liveAudio, setLiveAudio] = useState(false);
  const [importClaims, setImportClaims] = useState(false);
  const [liveAudioV2, setLiveAudioV2] = useState(false);
  const [backup, setBackup] = useState<string>();
  const [unlocked, setUnlocked] = useState(false);
  const [copies, setCopies] = useState<CopySummary[]>([]);
  const [busy, setBusy] = useState(false), [ready, setReady] = useState(false);
  const [notice, setNotice] = useState(''), [error, setError] = useState('');
  const [profile, setProfile] = useState(''), [name, setName] = useState('');
  const [automatic, setAutomatic] = useState(false);
  const seen = useRef(new Map<string, string>());
  const [oversized, setOversized] = useState(0);
  const importedCallback = useRef(imported);
  importedCallback.current = imported;
  const [backgroundIssue, setBackgroundIssue] = useState('');
  const [invitation, setInvitation] = useState<Invitation | null>(null), [qr, setQr] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [approve, setApprove] = useState<(() => void) | null>(null);
  const secret = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const pending = useRef<AbortController | null>(null);
  const background = useRef<Promise<void> | null>(null);
  const workspaceDirectories = useRef(directories);
  workspaceDirectories.current = directories;
  const accountEmail = desktop ? session?.email : email;
  useEffect(() => {
    if (!desktop || !visible || !online || !accountEmail || !unlocked || (tab !== 'overview' && tab !== 'space')) return;
    const controller = new AbortController();
    void api<AccountStorageUsage>(tab === 'space' ? '/private-sync/usage?manage=1' : '/private-sync/usage', 'GET', undefined, controller.signal).then(usage => {
      if (!controller.signal.aborted) setStorage({ email: accountEmail, usage });
    }).catch(() => {
      if (!controller.signal.aborted) setStorage({ email: accountEmail, usage: null });
    });
    return () => controller.abort();
  }, [desktop, visible, online, accountEmail, unlocked, tab, storageRefresh]);
  useEffect(() => {
    onCopies?.(unlocked && accountEmail ? copies : []);
  }, [onCopies, unlocked, accountEmail, copies]);
  useEffect(() => {
    if (!copyOpener || !unlocked || !accountEmail) return;
    copyOpener.current = restoreCopy;
    return () => { copyOpener.current = null; };
  });
  const automationKey = vault ? 'lingji:auto-sync:' + vault.id : undefined;
  const seenStorageKey = vault ? 'lingji:seen-records:' + vault.id : undefined;

  useEffect(() => {
    if (!visible) return;
    const status = !online ? 'offline' : !accountEmail ? 'local'
      : unlocked ? 'unlocked' : (vault || newLoginNeeded) ? 'locked' : 'connecting';
    overviewChanged?.({ status, automatic, copies: copies.length, retrying: Boolean(backgroundIssue), displayName: profile });
  }, [overviewChanged, visible, online, accountEmail, unlocked, vault, automatic, copies.length, backgroundIssue, newLoginNeeded, profile]);

  useEffect(() => {
    seen.current = readSeenMap(seenStorageKey);
    setOversized([...seen.current.values()].filter(value => value.startsWith('oversized:')).length);
    try { setAutomatic(Boolean(automationKey && localStorage.getItem(automationKey) === '1')); }
    catch { setAutomatic(false); }
  }, [automationKey, seenStorageKey]);

  useEffect(() => {
    if (!visible || !online || !accountEmail) return;
    const controller = new AbortController();
    void api<{ name: string }>('/private-sync/profile', 'GET', undefined, controller.signal)
      .then(({ name: nextName }) => { if (!controller.signal.aborted) { setProfile(nextName); setName(nextName); } })
      .catch(() => {});
    return () => controller.abort();
  }, [visible, online, accountEmail]);

  function forget() {
    pending.current?.abort();
    pending.current = null;
    secret.current?.fill(0);
    secret.current = null;
    clearJournalCache();
  }

  async function connectAccount(account: string, signal: AbortSignal, material?: Uint8Array<ArrayBuffer>) {
    let local: DeviceVault | null = null;
    setLiveAudio(false);
    try {
      const getVault = () => api<{ vault: Vault | null; account?: Envelope; legacy: boolean; emptyUpgrade?: boolean; liveAudio?: boolean; liveAudioV2?: boolean; importClaims?: boolean }>('/private-sync/vault?claims=1', 'GET', undefined, signal);
      let remote = await getVault();
      let cloud = remote.vault;
      signal.throwIfAborted();
      setNewLoginNeeded(false);
      local = await readDeviceVault(account, cloud ?? undefined);

      if (!cloud && !local) {
        if (!remote.legacy && !material) { setNewLoginNeeded(true); return; }
        local = await createVault();
        if (material) local.vault.account = await wrapAccountVault(material, local.vault, local.root);
        signal.throwIfAborted();
        if (!await rememberDeviceVault(account, local, true)) {
          local.root.fill(0);
          local = await readDeviceVault(account);
        }
      }
      signal.throwIfAborted();
      if (!cloud && local) {
        try {
          await api('/private-sync/vault', 'PUT', local.vault, signal);
          cloud = local.vault;
        } catch (failure) {
          if (!(failure instanceof ApiError) || failure.code !== 'sync_vault_exists') throw failure;
          remote = await getVault();
          cloud = remote.vault;
          if (!cloud) throw failure;
        }
      }
      if (!cloud) return;
      signal.throwIfAborted();
      setLiveAudio(remote.liveAudio === true);
      setImportClaims(remote.importClaims === true);
      setLiveAudioV2(remote.liveAudioV2 === true);
      setLegacyAccount(remote.legacy);
      setEmptyUpgrade(remote.emptyUpgrade === true);
      setVault(cloud);
      if (local?.vault.id === cloud.id && local.vault.salt === cloud.salt) {
        await enter({ ...local, vault: cloud }, signal);
      } else if (material && remote.account) {
        local?.root.fill(0);
        local = { vault: cloud, root: await openAccountVault(material, cloud, remote.account) };
        signal.throwIfAborted();
        await rememberDeviceVault(account, local);
        await enter(local, signal);
      } else {
        setNewLoginNeeded(!remote.legacy);
      }
    } finally {
      if (local && local.root !== secret.current) local.root.fill(0);
      material?.fill(0);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const account = desktop ? await api<Session>('/private-sync/session', 'GET', undefined, controller.signal) : null;
      controller.signal.throwIfAborted();
      if (account) { setSession(account); accountChanged?.(account.email); }
      const owner = desktop ? account?.email : email;
      if (owner) {
        const material = accountLogin?.email === owner ? accountLogin.material : undefined;
        await connectAccount(owner, controller.signal, material);
      }
      setError('');
      setReady(true);
    }
    void load().catch(failure => { if (!controller.signal.aborted) { setError(syncError(failure)); setReady(true); } });
    return () => { controller.abort(); forget(); };
  }, [desktop, email, accountChanged, accountLogin]);

  function run(action: (signal: AbortSignal) => Promise<void>, onFailure: (error: string) => void = setError) {
    if (pending.current) return onFailure('等待当前同步操作完成后重试');
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setError(''); setNotice('');
    const start = async () => {
      await background.current;
      controller.signal.throwIfAborted();
      await action(controller.signal);
    };
    void start().catch(failure => {
      if (!controller.signal.aborted) onFailure(syncError(failure));
    }).finally(() => {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    });
  }

  function restoreCopy(copy: CopySummary, onFailure: (error: string) => void = setError) {
    if (!vault || !secret.current) return onFailure('请先解锁会议同步');
    run(async signal => {
      const revision = await loadMeetingCopy(vault, secret.current!, copy.id);
      signal.throwIfAborted();
      const result = await api<{ id: string }>('/private-sync/restore', 'POST', {
        id: revision.id, content: revision.content, notes: revision.notes,
        workspaceId: revision.workspace?.id, completed: revision.completed, recreate: true, recordedAt: copy.recordedAt, firstSyncedAt: copy.firstSyncedAt ?? copy.at,
      }, signal);
      signal.throwIfAborted();
      setNotice('本机副本已就绪');
      restored?.(result.id);
    }, onFailure);
  }

  async function update(localVault: Vault, key: Uint8Array<ArrayBuffer>, signal: AbortSignal, explicit = true) {
    const result = await syncMeetings(localVault, key, signal);
    signal.throwIfAborted();
    if (result.received || explicit) {
      const next = await meetingCopies(localVault, key);
      signal.throwIfAborted();
      setCopies(next);
    }
    if (result.needsUpgrade) setNotice('长会议已保存在本机，同步服务升级后将继续上传');
    else if (explicit) setNotice(result.pending ? '仍有会议待传，可继续同步' : '同步完成');
  }

  useEffect(() => {
    if (!ready || !online || !unlocked || !vault || !accountEmail || !desktop || recording) return;
    const localVault = vault, owner = accountEmail, seenKey = seenStorageKey;
    const controller = new AbortController(), signal = controller.signal;
    const sealRetryAfter = new Map<string, number>();
    let active = false, failures = 0, retryAt = 0, retrySealsAt = 0, sealIssue = '';
    async function cycle() {
      if (active || pending.current || !secret.current || signal.aborted || Date.now() < retryAt) return;
      active = true;
      const key = secret.current.slice();
      try {
        if (importClaims && Date.now() >= retrySealsAt) {
          retrySealsAt = Date.now() + 30000;
          try {
            await recoverMobileSeals(localVault, signal, sealRetryAfter);
            sealIssue = '';
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ApiError && (error.status === 401 || error.status === 429 || error.status >= 500)) throw error;
            // One damaged local recording must not prevent unrelated meetings from syncing.
            sealIssue = syncError(error);
          }
        }
        const { records } = await api<{ records: RecordListItem[] }>('/private-sync/mobile-results', 'POST', {
          vault: localVault.id, includeDesktop: automatic,
        }, signal);
        const liveIds = new Set(records.map(item => item.id));
        let seenDirty = false;
        for (const id of seen.current.keys()) if (!liveIds.has(id)) { seen.current.delete(id); seenDirty = true; }
        const stamp = (item: RecordListItem) => JSON.stringify(['sync-v3', item.updatedAt, item.transcriptRevision, item.minutesRevision]);
        const changed = records.filter(item => item.capture === 'completed' && item.segments > 0
          && seen.current.get(item.id) !== stamp(item) && seen.current.get(item.id) !== 'oversized:' + stamp(item)).slice(0, 6);
        for (const item of changed) {
          const detail = await api<RecordDetail>('/records/' + item.id, 'GET', undefined, signal);
          signal.throwIfAborted();
          if (!detail.segments.length) continue;
          try {
            await queueMeeting(localVault, key, detail, workspaceDirectories.current?.find(dir => dir.id === detail.workspaceId));
            seen.current.set(item.id, stamp(item));
          } catch (failure) {
            if (!(failure instanceof Error) || !['会议超过同步大小上限', 'invalid_share_content'].includes(failure.message)) throw failure;
            seen.current.set(item.id, 'oversized:' + stamp(item));
          }
          seenDirty = true;
        }
        if (seenDirty) writeSeenMap(seenKey, seen.current);
        setOversized([...seen.current.values()].filter(value => value.startsWith('oversized:')).length);
        await update(localVault, key, signal, false);
        await receiveMobileRecordings(localVault, key, signal);
        const acquiredAt = Date.now();
        const next = await nextMobileRecording(localVault, key,
          importClaims ? id => claimRecording(localVault, id, signal) : undefined);
        if (next) {
          signal.throwIfAborted();
          if (next.claim === 'complete') {
            await acknowledgeMobileRecording(localVault, next.id, next.confirmedOps, signal);
            if (!signal.aborted) setBackgroundIssue(sealIssue);
            failures = 0;
            return;
          }
          const created = await api<RecordDetail>('/private-sync/recording', 'POST', { vault: localVault.id, id: next.id, title: next.title }, signal);
          if (!created.deleted && !['sealed', 'completed'].includes(created.capture)) {
            const { permitQueueRecord, localManifests } = await import('../audio/queue');
            permitQueueRecord(created.id);
            const { importAudio } = await import('../audio/capture');
            const guard = importClaims ? importGuard(localVault, next.id, signal, acquiredAt) : undefined;
            await importAudio(next.file, created, () => {}, signal, created.sources.find(source => source.kind === 'import'), guard);
            const [item, manifests] = await Promise.all([api<RecordDetail>('/records/' + created.id, 'GET', undefined, signal), localManifests(created.id)]);
            const sources = item.sources.map(source => ({ sourceId: source.id, sessionId: source.sessionId, epoch: source.epoch,
              lastSequence: source.lastSequence ?? manifests.find(manifest => manifest.sourceId === source.id && manifest.epoch === source.epoch)?.lastSequence ?? source.watermark }));
            if (guard && (!sources.length || sources.some((source, index) => source.lastSequence < 0 || source.lastSequence !== item.sources[index].watermark))) {
              throw new Error('录音片段仍在保存，请稍后重试');
            }
            await guard?.(true);
            await api('/records/' + created.id + '/seal', 'POST', { sources }, signal);
          }
          if (importClaims && !created.deleted && ['sealed', 'completed'].includes(created.capture)
            && (!created.sources.length || created.sources.some(source => source.watermark !== source.lastSequence))) {
            throw new Error('录音片段仍在保存，请稍后重试');
          }
          if (importClaims && await claimRecording(localVault, next.id, signal, 'finish') !== 'owned') {
            throw new Error('录音接收归属已变更');
          }
          await acknowledgeMobileRecording(localVault, next.id, next.confirmedOps, signal);
          if (!signal.aborted) importedCallback.current?.();
        }
        if (!signal.aborted) setBackgroundIssue(sealIssue);
        failures = 0;
      } catch (failure) {
        if (signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) {
          lock();
          void setDeviceVaultLocked(owner, true).catch(()=>{});
          setSession(current => current?.email === owner ? { ...current, email: null } : current);
          accountChanged?.(null);
        } else {
          retryAt = Date.now() + Math.min(120_000, 8_000 * 2 ** Math.min(++failures, 4));
          setBackgroundIssue(syncError(failure));
        }
      } finally {
        key.fill(0);
        active = false;
      }
    }
    const runCycle = () => {
      if (background.current) return;
      const work = cycle();
      background.current = work;
      void work.finally(() => { if (background.current === work) background.current = null; });
    };
    const timer = setInterval(runCycle, automatic ? 10000 : 15000);
    addEventListener('lingji:sync-wakeup', runCycle);
    runCycle();
    return () => {
      clearInterval(timer);
      removeEventListener('lingji:sync-wakeup', runCycle);
      controller.abort();
    };
  }, [ready, online, accountEmail, unlocked, vault, desktop, automatic, recording, accountChanged, seenStorageKey, importClaims]);

  useEffect(() => {
    if (!ready || !online || !unlocked || !accountEmail || !vault || !liveAudio || !desktop) return;
    const controller = new AbortController();
    const { signal } = controller;
    const localVault = vault;
    const receivePair = () => [createMobileAudioReceiver(localVault, signal, importClaims), createMobileAudioReceiver(localVault, signal, importClaims)];
    let receivers = receivePair();
    let timer = 0, running = false, woken = false, failures = 0, retryAt = 0, idlePolls = 0, firstRun = true;
    function schedule(delay: number) {
      window.clearTimeout(timer);
      if (!signal.aborted) timer = window.setTimeout(() => void cycle(), Math.max(delay, retryAt - Date.now()));
    }
    function wakeup() {
      idlePolls = 0;
      if (running) woken = true;
      else schedule(0);
    }
    async function cycle() {
      if (signal.aborted || !secret.current) return;
      running = true;
      woken = false;
      let more = false;
      let receivedAny = false;
      const key = secret.current.slice();
      try {
        try {
          const notify = () => {
            receivedAny = true;
            if (!signal.aborted) importedCallback.current?.();
          };
          const [legacy, current] = await Promise.allSettled([
            receiveLiveAudio(localVault, key, signal, notify, false, receivers[0], importClaims),
            liveAudioV2 ? receiveLiveAudio(localVault, key, signal, notify, true, receivers[1], importClaims) : false,
          ]);
          if (current.status === 'rejected') throw current.reason;
          if (legacy.status === 'rejected' && (!liveAudioV2 || (legacy.reason instanceof ApiError && legacy.reason.status === 429))) {
            throw legacy.reason;
          }
          more = current.value || (legacy.status === 'fulfilled' && legacy.value);
        } finally {
          const sent = await pushLiveAudio(localVault, 'desktop', signal, firstRun);
          more ||= sent.length >= LIVE_AUDIO_FLUSH_THRESHOLD;
          firstRun = false;
        }
        failures = 0;
        retryAt = 0;
        if (!more && idlePolls === 1 && !receivedAny) receivers = receivePair();
        idlePolls = (more || receivedAny) ? 0 : Math.min(idlePolls + 1, 2);
      } catch (failure) {
        if (signal.aborted) return;
        receivers = receivePair();
        retryAt = Date.now() + (failure instanceof ApiError && failure.status === 429
          ? 15_000 : Math.min(12_000, 1500 * 2 ** Math.min(failures++, 3)));
        setBackgroundIssue(syncError(failure));
      } finally {
        key.fill(0);
        running = false;
        const idleDelay = idlePolls === 0 ? 1500 : document.hidden ? 8000 : idlePolls === 1 ? 1800 : 8000;
        schedule(woken || more ? 0 : idleDelay);
      }
    }
    addEventListener('lingji:live-audio-ready', wakeup);
    const onVisible = () => { if (!document.hidden) wakeup(); };
    document.addEventListener('visibilitychange', onVisible);
    wakeup();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      removeEventListener('lingji:live-audio-ready', wakeup);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [ready, online, unlocked, accountEmail, vault, liveAudio, liveAudioV2, desktop, importClaims]);

  async function enter(device: DeviceVault, signal: AbortSignal, remember = false) {
    const { vault: localVault, root: key } = device;
    let kit = device.kit;
    try {
      signal.throwIfAborted();
      if (remember && accountEmail) {
        if (!kit) {
          const previous = await readDeviceVault(accountEmail, localVault).catch(() => null);
          kit = previous?.kit;
          previous?.root.fill(0);
        }
        signal.throwIfAborted();
        await rememberDeviceVault(accountEmail, { ...device, kit });
      }
      signal.throwIfAborted();
      secret.current?.fill(0);
      secret.current = key;
      setUnlocked(true);
      setVault(localVault);
      setBackup(kit);
      setPairCode('');
      setReady(true);
      const copyKey = key.slice();
      const prior = background.current;
      const work = (async () => {
        try {
          await prior;
          signal.throwIfAborted();
          const local = await meetingCopies(localVault, copyKey);
          if (!signal.aborted) setCopies(local);
          if (navigator.onLine) await update(localVault, copyKey, signal, false);
        } catch (failure) {
          if (!signal.aborted) setBackgroundIssue(syncError(failure));
        } finally {
          copyKey.fill(0);
        }
      })();
      background.current = work;
      void work.finally(() => { if (background.current === work) background.current = null; });
    } finally {
      if (secret.current !== key) key.fill(0);
    }
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const inputEmail = String(fields.get('email')), password = String(fields.get('password'));
    run(async signal => {
      const result = legacyPrompt
        ? { user: await api<Session>('/private-sync/session', 'POST', { email: inputEmail, password }, signal), material: undefined }
        : await authenticateAccount({ email: inputEmail, password, register, desktop: true, factor: String(fields.get('factor') || ''), signal }).catch(failure => {
            if (failure instanceof ApiError && failure.code === 'account_legacy') setLegacyPrompt(true);
            if (failure instanceof ApiError && failure.code === 'account_factor_required') setFactorRequired(true);
            throw failure;
          });
      const { user, material } = result;
      try {
        signal.throwIfAborted();
        setRegister(false); setLegacyPrompt(false);
        form.reset();
        if (user.email) await setDeviceVaultLocked(user.email, false);
        signal.throwIfAborted();
        setSession({ email: user.email, companion: user.companion || '' });
        accountChanged?.(user.email);
        setVault(undefined);
        if (user.email) await connectAccount(user.email, signal, material);
      } finally { material?.fill(0); }
    });
  }

  function upgradeAccount(event: FormEvent<HTMLFormElement>, replaceEmpty = false) {
    event.preventDefault();
    if (!vault || !accountEmail || (!secret.current && !(replaceEmpty && emptyUpgrade))) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    run(async signal => {
      const draft = replaceEmpty ? await createVault() : undefined;
      const root = draft?.root ?? secret.current;
      if (!root) return;
      let material: Uint8Array<ArrayBuffer> | undefined;
      try {
        ({ material } = await authenticateAccount({
          email: accountEmail, password: String(fields.get('newPassword')), desktop, signal,
          upgrade: { currentPassword: String(fields.get('currentPassword')), vault: draft?.vault ?? vault, root, replaceEmpty },
        }));
        signal.throwIfAborted();
        if (draft) {
          await rememberDeviceVault(accountEmail, draft);
          await connectAccount(accountEmail, signal, material);
        }
        form.reset();
        setLegacyAccount(false);
        setEmptyUpgrade(false);
        setNotice('账号已升级，新设备登录后会自动解锁');
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'sync_legacy_history') setEmptyUpgrade(false);
        throw failure;
      } finally {
        material?.fill(0);
        draft?.root.fill(0);
      }
    });
  }

  function recover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = String(new FormData(form).get('kit'));
    form.reset();
    if (vault) run(async signal => enter({ vault, root: await recoverVault(vault, code), kit: code.trim() }, signal, true));
  }

  function lock() {
    forget();
    setNewLoginNeeded(!legacyAccount);
    setUnlocked(false); setBackup(undefined); setInvitation(null); setApprove(null); setCopies([]); setQr(''); setPairCode(''); setBusy(false);
    setBackgroundIssue(''); setNotice('当前会话已锁定');
  }

  const relay = desktop ? session?.companion || 'https://lingji.rookiehouse.com' : location.origin;

  function pair() {
    if (!vault || !secret.current) return;
    const key = secret.current;
    run(async signal => {
      const { createInvitation, authorizeInvite } = await import('../sync/pairing');
      const { toDataURL } = await import('qrcode');
      const offer = await createInvitation(vault, relay);
      signal.throwIfAborted();
      const image = await toDataURL(offer.code, { width: 264, margin: 2 });
      setQr(image); setInvitation(offer);
      try {
        await authorizeInvite(vault, key, offer, relay, signal, () => new Promise<void>((resolve, reject) => {
          if (signal.aborted) { reject(signal.reason); return; }
          const remaining = Math.max(0, offer.expires - Date.now());
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
          };
          const cancel = () => { finish(); reject(new Error('配对已取消')); };
          const timer = setTimeout(() => { finish(); reject(new Error('配对已过期')); }, remaining);
          signal.addEventListener('abort', cancel, { once: true });
          setApprove(() => () => { finish(); setApprove(null); resolve(); });
        }));
        setNotice('新设备已配对');
      } finally {
        setInvitation(null); setApprove(null); setQr('');
      }
    });
  }

  function cancelPair() {
    pending.current?.abort();
    pending.current = null;
    setInvitation(null); setApprove(null); setQr(''); setBusy(false);
  }

  function useInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (vault) run(async signal => {
      const { joinInvite } = await import('../sync/pairing');
      await enter({ vault, root: await joinInvite(vault, pairCode, relay, signal) }, signal, true);
    });
  }

  function scan(file?: File) {
    if (!file || file.size > 8 * 1024 * 1024) { setError('请选择不超过 8 MB 的二维码图片'); return; }
    run(async signal => {
      const { default: jsQR } = await import('jsqr');
      const img = await createImageBitmap(file);
      let decoded;
      try {
        const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('无法读取二维码图片');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        decoded = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
      } finally { img.close(); }
      signal.throwIfAborted();
      if (!decoded?.data?.startsWith('LJPAIR1.')) throw new Error('未识别到聆记配对码');
      setPairCode(decoded.data);
    });
  }

  const feedback = error ? <FeedbackNotice key={error} message={error} error/> : notice ? <FeedbackNotice key={notice} message={notice} warning={false}/> : null;
  const localSpace = localRecords && <AccountSection title="本机资料" plain>
    <dl className="account-metrics">
      <div><dt>当前范围会议</dt><dd>{localRecords.length}</dd></div>
      <div><dt>工作空间</dt><dd>{directories?.length || 0}</dd></div>
      <div><dt>可同步的已完成会议</dt><dd>{localRecords.filter(item => item.capture === 'completed').length}</dd></div>
    </dl>
  </AccountSection>;
  const protection = <dl className="account-scope">
    <div><dt>已完成会议的转录、纪要和手记</dt><dd>加密同步</dd></div>
    <div><dt>桌面会议原音、声纹、截图和模型密钥</dt><dd>仅在本机</dd></div>
  </dl>;
  if (!ready) return <div ref={rootRef} className="sync-settings"><p role="status" className="account-muted">正在加载账号…</p></div>;
  if (desktop && !session?.email) return <div ref={rootRef} className="sync-settings account-desktop account-access" aria-label="本地空间">
    <div className="account-sticky-header">
      <section className="account-overview-banner is-local" aria-label="本地空间概览">
        <div className="account-identity">
          <span className="account-avatar is-local" aria-hidden="true"><Shield size={24}/></span>
          <div className="sync-intro">
            <div className="account-name-row">
              <h2>本地空间</h2>
              <span className="account-status-pill"><i className="account-status-dot" aria-hidden="true"/>{online ? '离线优先' : '当前离线'}</span>
            </div>
            <span>{online ? '登录后可同步会议和接收手机 App 录音。' : '当前离线，可以继续在本机记录和查看会议。'}</span>
          </div>
        </div>
        {online && <div className="account-hero-right">
          {!showLogin
            ? <Button variant="primary" onClick={() => { setTab('overview'); setShowLogin(true); }}>登录在线账号</Button>
            : <Button variant="ghost" onClick={() => { setShowLogin(false); setRegister(false); setLegacyPrompt(false); setError(''); }}>返回本地空间</Button>}
        </div>}
      </section>
      <div className="account-navigation-row">
        <AccountNavigation value={tab==='space'?'storage':tab==='devices'?'devices':'overview'} change={next=>{setTab(next==='storage'?'space':next);setShowLogin(false);}}/>
      </div>
    </div>
    {tab==='devices'?<AccountSection title="设备">
      <div className="account-scope"><div><strong>当前设备</strong><span>本地记录</span></div><div><strong>手机录音</strong><span>{online?'登录后配对':'离线'}</span></div></div>
      {online&&<div className="sync-actions"><Button onClick={()=>{setTab('overview');setShowLogin(true);}}>登录在线账号</Button></div>}
    </AccountSection>:tab==='space'?localSpace:<>
      {online && showLogin && <AccountSection title={register ? '注册账号' : '账号登录'}>
        <form onSubmit={signIn} className="sync-form">
          <label>邮箱<input type="email" name="email" autoComplete="username" required onChange={()=>{setFactorRequired(false);if(legacyPrompt){setLegacyPrompt(false);setError('');}}}/></label>
          <label>密码<input key={register ? 'new' : 'existing'} type="password" name="password" autoComplete={register ? 'new-password' : 'current-password'} required minLength={10} maxLength={128}/></label>
          {factorRequired && !register && <label>验证器代码或备用码<input name="factor" autoComplete="one-time-code" maxLength={24} required autoFocus spellCheck={false}/></label>}
          <div className="sync-actions">
            <Button variant="primary" type="submit" disabled={busy}>{busy ? '请稍候…' : register ? '注册并登录' : legacyPrompt ? '使用旧账号登录' : '登录'}</Button>
            {!register && !factorRequired && (error || legacyPrompt) && <Button type="button" variant="ghost" disabled={busy}
              onClick={() => { setLegacyPrompt(!legacyPrompt); setError(''); }}>{legacyPrompt ? '返回常规登录' : '切换到旧账号登录'}</Button>}
            <Button type="button" variant="ghost" disabled={busy} onClick={() => { setRegister(!register); setLegacyPrompt(false); setError(''); setNotice(''); }}>{register ? '返回登录' : '注册账号'}</Button>
          </div>
          {feedback}
        </form>
      </AccountSection>}
      {localSpace}
    </>}
  </div>;

  const upgradingHere = legacyAccount && (unlocked || emptyUpgrade);
  const upgradeForm = upgradingHere && <AccountSection title="升级账号">
    <p>{unlocked ? '设置新密码，保留历史会议。' : '暂无云端会议或录音，可在此设备设置新密码。其他设备上尚未同步的资料仍保存在原设备。'}</p>
    <form className="sync-form" onSubmit={event => upgradeAccount(event, !unlocked)}>
      <label>当前密码<input type="password" name="currentPassword" required minLength={10} maxLength={128} autoComplete="current-password"/></label>
      <label>新密码<input type="password" name="newPassword" required minLength={10} maxLength={128} autoComplete="new-password"/></label>
      <Button type="submit" variant="primary" disabled={busy || !online}>升级账号</Button>
    </form>
  </AccountSection>;
  const canSync = Boolean(vault && unlocked);
  const recoverAccess = vault && !unlocked && <AccountSection title="恢复访问">
    <p>{newLoginNeeded ? '退出账号再登录，即可解锁同步。' : '可用恢复文件解锁，也可请另一台已解锁的设备协助配对。'}</p>
    <details className="sync-options">
      <summary>其他恢复方式</summary>
      <details className="sync-options">
        <summary>从旧设备配对</summary>
        <form className="sync-form" onSubmit={useInvitation}>
          <label>配对码<input value={pairCode} onChange={event => setPairCode(event.target.value)} required autoComplete="off" spellCheck={false}/></label>
          <label>或读取二维码图片<input type="file" accept="image/*" disabled={busy} onChange={event => { const file=event.currentTarget.files?.[0]; if(file)scan(file); event.currentTarget.value = ''; }}/></label>
          <Button type="submit" disabled={busy}>连接设备</Button>
        </form>
      </details>
      <details className="sync-options">
        <summary>恢复资料库</summary>
        <form className="sync-form" onSubmit={recover}>
          <label>恢复密钥<input type="password" name="kit" required autoComplete="off" spellCheck={false}/></label>
          <Button type="submit" disabled={busy}>恢复资料库</Button>
        </form>
      </details>
    </details>
  </AccountSection>;

  function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    run(async signal => {
      const data = await api<{ name: string }>('/private-sync/profile', 'PATCH', { name }, signal);
      signal.throwIfAborted();
      setName(data.name);
      setProfile(data.name);
      setNotice('个人设置已保存');
    });
  }

  const usage = storage?.email === accountEmail ? storage?.usage : undefined;
  const usageStatus = <small role="status">{!online ? '联网后查看用量' : !unlocked ? '解锁后查看用量' : usage === null ? '暂时无法读取用量' : '正在读取用量…'}</small>;
  const signOut = () => run(async signal => {
    if (!session) return;
    await api('/private-sync/session', 'DELETE', undefined, signal);
    lock();
    if (session.email) await setDeviceVaultLocked(session.email, true, true).catch(()=>{}); setNotice(''); setSession({ ...session, email: null }); accountChanged?.(null);
    setVault(undefined); setLegacyAccount(false); setNewLoginNeeded(false); setProfile(''); setName(''); setShowLogin(false); setTab('overview');
  });
  async function reclaimAudio() {
    if (reclaiming.current) return;
    reclaiming.current = true;
    setReclaimBusy(true); setReclaimError('');
    try {
      const result = await api<{ reclaimed: number }>('/private-sync/usage/reclaim-audio', 'POST', {});
      setReclaimOpen(false);
      setNotice(result.reclaimed ? '已释放 ' + storageSize(result.reclaimed) : '暂无可清理的录音传输副本');
      refreshStorage(value => value + 1);
    } catch (failure) { setReclaimError(syncError(failure)); }
    finally { reclaiming.current = false; setReclaimBusy(false); }
  }
  const syncStatusLabel = !online ? '离线' : unlocked ? (automatic ? '端到端同步中' : '端到端已解锁') : (vault || newLoginNeeded) ? '未解锁' : '连接中';
  const syncStatusTone = !online ? 'muted' : unlocked ? 'ok' : 'warn';

  return <div ref={rootRef} className={desktop ? 'sync-settings account-desktop' : 'sync-settings'} aria-label="个人中心">
    {desktop ? <div className="account-sticky-header">
      <section className="account-overview-banner" aria-label="账号概览">
        <div className="account-identity">
          <span className="account-avatar" aria-hidden="true">{(profile.trim() || accountEmail || '').slice(0, 1).toUpperCase() || <User size={22}/>}</span>
          <div className="sync-intro">
            <div className="account-name-row">
              <h2>{profile || '个人账号'}</h2>
              <span className={`account-status-pill is-${syncStatusTone}`}><i className="account-status-dot" aria-hidden="true"/>{syncStatusLabel}</span>
            </div>
            <span title={accountEmail ?? undefined}>{accountEmail}</span>
          </div>
        </div>
        <div className="account-hero-right">
          <button className="account-usage account-banner-storage" type="button" onClick={() => setTab('space')} aria-label="查看同步存储">
            {usage && usage.quota > 0 ? <AccountStorageUsageView usage={usage} compact/> : <><strong>同步存储</strong>{usageStatus}</>}
          </button>
          <div className="account-overview-actions">
            <Button className="account-profile-action" onClick={() => setTab('account')}>编辑资料</Button>
            <Button className="account-profile-action" variant="ghost" disabled={!online || busy} onClick={signOut}><SignOut size={16}/>退出账号</Button>
          </div>
        </div>
      </section>
      <div className="account-navigation-row">
        <AccountNavigation value={tab === 'space' ? 'storage' : tab === 'devices' ? 'devices' : 'overview'}
          change={next => setTab(next === 'storage' ? 'space' : next)}/>
      </div>
    </div> : <nav className="surface-tabs account-tabs" aria-label="个人中心分类">
      {accountTabs.map(([id, label]) => <button type="button" key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>{label}</button>)}
    </nav>}

    {desktop && tab === 'overview' && <div className="account-overview-grid">
      <section className="account-overview-card">
        <header><h2>最近同步</h2><Button variant="ghost" onClick={() => setTab('sync')}>会议同步</Button></header>
        {unlocked && copies.length > 0 ? <ul className="sync-copies">
          {copies.slice(0, 3).map(copy => <li key={copy.id}>
            <div className="account-copy">
              <span className="account-row-icon"><FileText size={16}/></span>
              <div><strong>{copy.title}</strong><time>{new Date(copyMeetingTime(copy)).toLocaleString('zh-CN')}</time></div>
            </div>
            <span className="account-sync-label">{copy.pending ? '待同步' : copy.hasMinutes ? '纪要已同步' : '已同步'}</span>
          </li>)}
        </ul> : <p className="account-card-empty">{unlocked ? '暂无已同步会议' : '解锁后查看已同步会议'}</p>}
      </section>
      <section className="account-overview-card">
        <header><h2>已登录设备</h2><Button variant="ghost" onClick={() => setTab('devices')}>管理设备</Button></header>
        {visible && online ? <MobileAccountDevices key={accountEmail} desktop summary/> : <p className="account-card-empty">联网后查看设备</p>}
      </section>
      {vault && unlocked && <section className="account-overview-card account-overview-direct">
        <header><h2>跨端直传</h2><Button variant="ghost" onClick={() => setTab('sync')}>会议同步</Button></header>
        <MobileDirectReceive importClaims={importClaims} key={vault.id} vault={vault} secret={secret} online={online} imported={() => importedCallback.current?.()}/>
      </section>}
      <section className="account-overview-card account-overview-security">
        <header><h2>账号安全</h2><Button variant="ghost" onClick={() => setTab('security')}>安全设置</Button></header>
        <p className="account-card-empty">{unlocked ? '端到端加密已解锁' : '解锁后管理恢复密钥与验证'}</p>
      </section>
    </div>}
    {feedback}
    {oversized > 0 && <p className="account-feedback" role="status">{oversized} 场会议的大小或内容不符合同步要求，仅保存在本机。</p>}
      {backgroundIssue && <p className="account-feedback" role="status">{backgroundIssue}。将自动重试。</p>}
    <div hidden={tab !== 'account'}>
      {desktop && <div className="account-subpage-back"><Button variant="ghost" onClick={() => setTab('overview')}><ArrowLeft size={15}/>返回概览</Button></div>}
      <AccountSection title="账号资料">
        <div className="sync-account">
          <div className="account-identity">
            <span className="account-avatar" aria-hidden="true">{(profile.trim() || accountEmail || '').slice(0,1).toUpperCase() || <User size={18}/>}</span>
            <div className="sync-intro"><strong>{profile || '个人账号'}</strong><span className="account-muted" title={accountEmail ?? undefined}>{accountEmail}</span></div>
          </div>
        </div>
        <form className="sync-form profile-settings" onSubmit={saveProfile}>
          <label>显示名称<input autoComplete="nickname" maxLength={60} value={name} disabled={!online || busy} onChange={event => setName(event.target.value)}/></label>
          <Button type="submit" disabled={!online || busy || name.trim() === profile}>保存</Button>
        </form>

      </AccountSection>
    </div>
    <div hidden={tab !== (desktop ? 'sync' : 'account')}>
      {desktop && <div className="account-subpage-back"><Button variant="ghost" onClick={() => setTab('overview')}><ArrowLeft size={15}/>返回概览</Button></div>}
      {upgradeForm}
      {!upgradingHere && recoverAccess}
      {!vault && <AccountSection title="会议同步">
        {!online ? <p role="status">联网后可继续同步。</p> : newLoginNeeded ? <p role="status">退出账号再登录，即可解锁同步。</p> : error && accountEmail ? <Button disabled={busy} onClick={() => run(signal => connectAccount(accountEmail, signal))}>重新连接</Button> : <p role="status">正在准备会议同步…</p>}
      </AccountSection>}
      {canSync && desktop && <AccountSection title="自动同步">
        <label className="account-switch">
          <span>自动同步本机已完成的会议</span>
          <input className="capability-toggle" role="switch" type="checkbox" checked={automatic} onChange={event => {
            if (!automationKey) return;
            const enabled = event.target.checked;
            try {
              localStorage.setItem(automationKey, enabled ? '1' : '0');
              seen.current.clear();
              writeSeenMap(seenStorageKey, seen.current);
              setAutomatic(enabled);
            } catch { setError('无法在本机保存同步设置'); }
          }}/>
        </label>
      </AccountSection>}
      {vault && unlocked && <AccountSection title="已同步记录">
        <div className="sync-actions">
          {record?.capture === 'completed' && <Button variant="primary" disabled={busy} onClick={() => run(async signal => {
            const key = secret.current!;
            await queueMeeting(vault, key, record, directories?.find(item => item.id === record.workspaceId));
            setNotice('会议已存入本机待传队列');
            await update(vault, key, signal);
          })}>同步当前会议</Button>}
          <Button disabled={busy} onClick={() => run(signal => update(vault, secret.current!, signal))}>获取云端更新</Button>
        </div>
        {copies.length ? <ul className="sync-copies">
          {copies.map(copy => <li key={copy.id}>
        <div className="account-copy"><span className="account-row-icon"><FileText size={16}/></span><div><strong>{copy.title}</strong><time dateTime={new Date(copyMeetingTime(copy)).toISOString()}>{new Date(copyMeetingTime(copy)).toLocaleString()}</time></div></div>
            {desktop && <Button disabled={busy} onClick={() => restoreCopy(copy)}>恢复到本机</Button>}
          </li>)}
        </ul> : <p className="account-muted">暂无已同步会议</p>}
      </AccountSection>}
    </div>
    {desktop && tab === 'devices' && <>
      <AccountSection title="已登录设备">
        {visible && online ? <MobileAccountDevices key={accountEmail} desktop/> : <p className="account-muted">联网后查看设备。</p>}
        {unlocked && <div className="sync-actions">
          {!invitation && <Button disabled={busy || !online} onClick={pair}>配对新设备</Button>}
          {backup && <Button variant="ghost" onClick={() => downloadKit(backup)}>下载恢复文件</Button>}
        </div>}
        {invitation && <div className="sync-invitation">
          <img src={qr} width={220} height={220} alt="新设备配对二维码"/>
          <div className="sync-stack">
            <p>在新设备登录同一账号后，读取二维码图片或粘贴配对码。邀请五分钟内有效。</p>
            <label>配对码<input value={invitation.code} readOnly onFocus={event => event.currentTarget.select()}/></label>
            {approve && <Button variant="primary" onClick={approve}>确认允许新设备访问会议</Button>}
            <Button onClick={cancelPair}>取消配对</Button>
          </div>
        </div>}
      </AccountSection>
      {vault && unlocked && <AccountSection title="手机录音直传">
        <MobileDirectReceive importClaims={importClaims} key={vault.id} vault={vault} secret={secret} online={online} imported={() => importedCallback.current?.()}/>
      </AccountSection>}
    </>}
    <div hidden={tab !== 'security'}>
      {desktop && <div className="account-subpage-back"><Button variant="ghost" onClick={() => setTab('overview')}><ArrowLeft size={15}/>返回概览</Button></div>}
      {desktop && tab === 'security' && visible && online && accountEmail && <AccountSection title="双重验证">
        <MobileAccountFactor email={accountEmail} desktop legacy={legacyAccount} done={() => setNotice('双重验证设置已更新')}/>
      </AccountSection>}
      {vault && !unlocked && tab === 'security' && <AccountSection title="恢复资料库">
        <Button type="button" onClick={() => setTab(desktop ? 'sync' : 'account')}>查看解锁方式</Button>
      </AccountSection>}
    </div>
    <div hidden={tab !== (desktop ? 'sync' : 'phone')}>
      {desktop && vault && unlocked && <AccountSection title="手机录音直传">
        <MobileDirectReceive importClaims={importClaims} key={vault.id} vault={vault} secret={secret} online={online} imported={() => importedCallback.current?.()}/>
      </AccountSection>}
      <AccountSection title="手机 App 记录">
        <div className="account-entry">
          <span className="account-row-icon"><Phone size={18}/></span>
          <div>
            <strong>通过手机 App 快速记录</strong>
            <p className="account-muted">手机录音会加密同步到登录同一账号的电脑。电脑转录并用已配置的模型生成纪要，结果自动回到手机。</p>
          </div>
        </div>
      </AccountSection>
    </div>
    {tab === 'space' && <div>
      {desktop && <AccountSection title="云端存储">
        {usage && usage.quota > 0 ? <AccountStorageUsageView usage={usage}/> : usageStatus}
        <div className={`storage-management${usage?.reclaimableAudio != null ? ' has-reclaim' : ''}`}>
          {usage?.reclaimableAudio != null && <span>可清理的传输副本 {storageSize(usage.reclaimableAudio)}</span>}
          <div className="sync-actions">
            <Button disabled={!online || !unlocked || reclaimBusy} onClick={() => refreshStorage(value => value + 1)}><ArrowsClockwise size={14}/>刷新用量</Button>
            {usage?.reclaimableAudio != null && <Button disabled={!online || !unlocked || busy || reclaimBusy || usage.reclaimableAudio === 0}
              onClick={() => { setReclaimError(''); setReclaimOpen(true); }}>清理传输副本</Button>}
          </div>
        </div>
      </AccountSection>}
      {localSpace}
      <AccountSection title="同步范围">{protection}</AccountSection>
    </div>}
    {reclaimOpen && <Modal title="清理已接收的传输副本？" className="account-confirmation" initialFocus="footer" closeDisabled={reclaimBusy}
      onClose={() => setReclaimOpen(false)} footer={<>
        <Button disabled={reclaimBusy} onClick={() => setReclaimOpen(false)}>取消</Button>
        <Button variant="danger" disabled={reclaimBusy || !online} onClick={() => void reclaimAudio()}>{reclaimBusy ? '正在清理…' : '清理传输副本'}</Button>
      </>}>
      <p>每次清理至多约 32 MiB 已由电脑接收的云端录音传输副本。会议、纪要和各设备上的录音会保留。尚未接收的其他电脑可能无法从云端获得这些副本。</p>
      {reclaimError && <p role="alert">{reclaimError}</p>}
    </Modal>}
  </div>;
});
