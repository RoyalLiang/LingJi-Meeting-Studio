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
    const diagnostic = (window as Window & {__lingjiRendererTrace?: (message: string) => void}).__lingjiRendererTrace;
    let delay = monitoring ? 1000 : 3000;
    let timer = window.setInterval(() => void publish(), delay);
    function schedule(next: number) {
      if (next === delay || !live) return;
      clearInterval(timer);
      delay = next;
      timer = window.setInterval(() => void publish(), delay);
    }
    const publish = async () => {
      if (!live || publishing) return;
      publishing = true;
      void appearance.current?.set(document.documentElement.dataset.theme).catch(()=>{});
      try {
        diagnostic?.('menu pending count starts; auth=' + latest.current.state.authenticated);
        const pending = await pendingCount(undefined, !monitoring);
        diagnostic?.('menu pending count finished; auth=' + latest.current.state.authenticated);
        if (live) {
          const {theme,...report}=latest.current.state;
          await invoke('client_status', { report: { ...report, pendingCount: pending } });
          // Only an empty, inactive report has a longer native display TTL.
          if (!monitoring) schedule(pending ? 3000 : 8000);
        }
      } catch { if (!monitoring) schedule(3000); }
      finally {
        publishing = false;
        if (changed && live) { changed = false; void publish(); }
      }
    };
    const queueChanged = () => { if (publishing) changed = true; else void publish(); };
    if (!monitoring) document.addEventListener('meeting:queue-changed', queueChanged);
    void publish();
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
