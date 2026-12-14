import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ClientUpdates, defaultUpdatePreferences, normalizeUpdatePreferences, type UpdateActivity, type UpdatePreferences, type UpdateStatus } from './client-updates';
import { updateQueueState } from './audio/queue';

const preferenceKey = 'meeting-client-updates-v1';
function preferences(): UpdatePreferences {
  try {
    const value = JSON.parse(localStorage.getItem(preferenceKey) || '{}');
    return normalizeUpdatePreferences(value);
  } catch { return defaultUpdatePreferences; }
}
export function useClientUpdates(activity: Omit<UpdateActivity, 'queueBusy' | 'pendingBytes' | 'pendingCount'>) {
  const latest = useRef(activity); latest.current = activity;
  const [status, setStatus] = useState<UpdateStatus>({ phase: 'idle', currentVersion: '', downloaded: 0 });
  const [installReason, setInstallReason] = useState('正在确认录音与补传状态…');
  const [settings, setSettings] = useState(preferences), settingsRef = useRef(settings); settingsRef.current = settings;
  const controller = useRef<ClientUpdates | null>(null);
  const saveSettings = useCallback((next: UpdatePreferences) => { const normalized = normalizeUpdatePreferences(next); settingsRef.current = normalized; setSettings(normalized); void controller.current?.preferencesChanged(Date.now()); try { localStorage.setItem(preferenceKey, JSON.stringify(normalized)); } catch { /* Preferences still apply to this window. */ } }, []);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true; const listeners: (() => void)[] = [];
    const engine = new ClientUpdates({ invoke, activity: () => latest.current, queue: updateQueueState,
      preferences: () => settingsRef.current, preferencesChanged: saveSettings, changed: state => { if (live) setStatus(state); },
      freeze: frozen => { document.getElementById('root')?.toggleAttribute('inert', frozen); } });
    controller.current = engine;
    const attach = (stop: () => void) => { if (live) listeners.push(stop); else stop(); };
    void listen<UpdateStatus>('client-update-state', event => { if (live) engine.apply(event.payload); }).then(attach);
    void listen<string>('client-menu-action', event => { if (live) void engine.menuAction(event.payload).catch(error => engine.apply({ ...engine.status, error: String(error) })); }).then(attach);
    void engine.initialize().catch(error => engine.apply({ ...engine.status, phase: 'error', error: String(error) }));
    return () => { live = false; listeners.forEach(stop => stop()); controller.current = null; document.getElementById('root')?.removeAttribute('inert'); };
  }, []);
  useEffect(() => {
    const engine = controller.current;
    if (!engine || !settings.autoCheck || status.phase === 'disabled') return;
    let live = true, timer: number | undefined;
    const schedule = () => {
      if (!live) return;
      clearTimeout(timer);
      const delay = engine.nextTickDelay(Date.now());
      if (delay !== null) timer = window.setTimeout(() => {
        if (live) void engine.tick(Date.now()).finally(schedule);
      }, delay);
    };
    const online = () => { void engine.preferencesChanged(Date.now()).finally(schedule); };
    schedule();
    addEventListener('online', online);
    return () => { live = false; clearTimeout(timer); removeEventListener('online', online); };
  }, [settings, status.phase]);
  useEffect(() => {
    const engine = controller.current;
    if (!engine || status.phase === 'disabled') return;
    let live = true, reporting = false, pending = false, timer: number | undefined;
    // A normal menu heartbeat suffices for check/download controls. Keep
    // the independent 4 s installation gate current only while applicable.
    // Installation still takes a fresh, unfiltered queue snapshot itself.
    const installing = ['ready', 'preparing', 'installing'].includes(status.phase);
    const report = async () => {
      if (!live) return;
      if (reporting) { pending = true; return; }
      reporting = true;
      try { const reason = await engine.activityChanged(() => live); if (live) setInstallReason(reason); }
      catch { if (live) setInstallReason('无法确认录音与补传状态，请稍后重试'); }
      finally {
        reporting = false;
        if (pending && live) { pending = false; void report(); }
      }
    };
    const visible = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      if (document.visibilityState === 'hidden') return;
      void report();
      if (installing) timer = window.setInterval(() => void report(), 1000);
    };
    const changed = () => { if (document.visibilityState !== 'hidden') void report(); };
    document.addEventListener('visibilitychange', visible);
    if (!installing && !activity.recording && !activity.paused && !activity.busy) document.addEventListener('meeting:queue-changed', changed);
    if (document.visibilityState === 'hidden') void report();
    else visible();
    return () => {
      live = false;
      if (timer !== undefined) clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      document.removeEventListener('meeting:queue-changed', changed);
    };
  }, [activity.authenticated, activity.recording, activity.paused, activity.busy, settings, status.phase]);
  const check = useCallback(() => controller.current?.check(), []);
  const download = useCallback(() => controller.current?.download(), []);
  const install = useCallback(() => controller.current?.install(), []);
  const update = useCallback(() => controller.current?.downloadAndInstall(), []);
  const native = isTauri();
  return useMemo(() => ({ native, status, settings, installReason, saveSettings, check, download, install, update }), [native, status, settings, installReason, saveSettings, check, download, install, update]);
}
