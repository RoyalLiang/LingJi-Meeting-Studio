import {nativeThemeSync} from './native-theme';
import { useEffect, useRef } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { pendingCount } from './audio/queue';

type MenuState = { authenticated: boolean; recordTitle: string; capture: string; recording: boolean; busy: boolean; connection: string; theme?:string };
type Actions = { pause: () => void; resume: () => void; finish: () => void; settings: () => void; microphone: () => void };

export function useNativeMenuBar(state: MenuState, actions: Actions) {
  const monitoring=state.recording||state.busy||state.capture==='paused'||state.capture==='recording';
  const latest = useRef({ state, actions }); latest.current = { state, actions };
  const queue = useRef<{pending: number | null; reading: boolean; revision: number}>({
    pending: null, reading: false, revision: 0,
  });
  const appearance=useRef<ReturnType<typeof nativeThemeSync>|null>(null);
  if(!appearance.current)appearance.current=nativeThemeSync(theme=>invoke('client_theme',{theme}));
  useEffect(()=>{
    if(!isTauri())return;
    const apply=()=>{void appearance.current?.set(document.documentElement.dataset.theme).catch(()=>{});};
    apply();document.addEventListener('meeting:theme',apply);
    return()=>document.removeEventListener('meeting:theme',apply);
  },[]);
  useEffect(()=>()=>appearance.current?.stop(),[]);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true, publishing = false, changed = false;
    let delay = monitoring ? 1000 : 3000;
    let timer = window.setInterval(tick, delay);
    function schedule(next: number) {
      if (next === delay || !live) return;
      clearInterval(timer);
      delay = next;
      timer = window.setInterval(tick, delay);
    }
    const publish = async () => {
      if (!live) return;
      if (publishing) { changed = true; return; }
      publishing = true;
      void appearance.current?.set(document.documentElement.dataset.theme).catch(()=>{});
      try {
        const pending = queue.current.pending;
        const {theme,...report}=latest.current.state;
        await invoke('client_status', { report: { ...report, pendingCount: pending } });
        // Only an empty, inactive report has a longer native display TTL.
        if (!monitoring) schedule(pending === 0 ? 8000 : 3000);
      } catch { if (!monitoring) schedule(3000); }
      finally {
        publishing = false;
        if (changed && live) { changed = false; void publish(); }
      }
    };
    function tick() {
      if (!live) return;
      const snapshot = queue.current;
      if (!snapshot.reading) {
        snapshot.reading = true;
        const revision = snapshot.revision;
        // An IndexedDB read must never hold a recording-control update.
        void pendingCount(undefined, !monitoring).catch(() => null).then(pending => {
          snapshot.reading = false;
          if (revision !== snapshot.revision || pending === snapshot.pending) return;
          snapshot.pending = pending;
          if (live) void publish();
        });
      }
      void publish();
    }
    const queueChanged = () => {
      queue.current.revision++;
      queue.current.pending = null;
      if (!monitoring) tick();
    };
    document.addEventListener('meeting:queue-changed', queueChanged);
    tick();
    return()=>{live=false;clearInterval(timer);document.removeEventListener('meeting:queue-changed', queueChanged);};
  },[monitoring,state.authenticated,state.recordTitle,state.capture,state.connection,state.busy]);
  useEffect(()=>{
    if(!isTauri())return;
    let live=true,unlisten:(()=>void)|undefined;
    void listen<string>('client-menu-action', event => {
      if (!live) return;
      const { state, actions } = latest.current;
      if (state.busy || !state.authenticated) return;
      if (event.payload === 'status-settings') { actions.settings(); return; }
      if (event.payload === 'status-microphone' && (state.recording || state.capture === 'paused')) actions.microphone();
      if (event.payload === 'status-pause' && state.recording) actions.pause();
      if (event.payload === 'status-resume' && !state.recording && state.capture === 'paused') actions.resume();
      if (event.payload === 'status-finish' && (state.recording || state.capture === 'paused')) actions.finish();
    }).then(stop => { if (live) unlisten = stop; else stop(); }).catch(() => { /* A failed listener leaves actions unavailable. */ });
    return () => { live = false; unlisten?.(); };
  }, []);
}
