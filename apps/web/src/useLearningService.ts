import { useEffect, useState } from 'react';
import { api } from './api';
export type LearningService = { available: boolean; status: string; checkedAt?: number | null };
export function useLearningService(enabled: boolean) {
  const [service, setService] = useState<LearningService>({ available:false, status:'checking' });
  useEffect(() => {
    if (!enabled) { setService({ available:false, status:'disabled' }); return; }
    const controller = new AbortController(); let timer: number | undefined, pending = false;
    const load = async () => {
      if (pending || document.hidden || controller.signal.aborted) return;
      clearTimeout(timer); pending = true; let delay = 30000;
      try {
        const next = await api<LearningService>('/learning/status', 'GET', undefined, controller.signal);
        if (!controller.signal.aborted) { if (next.status === 'checking') delay = 1500;
          setService(previous => next.status === 'checking' && previous.checkedAt ? previous : next); }
      } catch { if (!controller.signal.aborted) setService({ available:false, status:'unavailable' }); }
      finally { pending = false; if (!controller.signal.aborted && !document.hidden) timer = window.setTimeout(load, delay); }
    };
    const focus = () => { if (document.hidden) clearTimeout(timer); else void load(); };
    focus(); document.addEventListener('visibilitychange', focus); window.addEventListener('focus', focus);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', focus); window.removeEventListener('focus', focus); };
  }, [enabled]);
  return service;
}
