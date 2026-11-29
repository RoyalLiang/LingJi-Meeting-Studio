import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, messageOf, setCsrf } from './api';
import { Auth, type AccountLogin, type AuthSession } from './components/AccountLogin';
import { MobileEntryBoundary } from './components/MobileEntry';
import { FeedbackNotice } from './components/FeedbackNotice';
import { MobileSyncWorkspace } from './components/MobileSyncWorkspace';

const savedEmailKey = 'lingji:mobile-email';

export function MobileApp() {
  const [email, setEmail] = useState<string | null>(() => {
    try { return localStorage.getItem(savedEmailKey); } catch { return null; }
  });
  const [error, setError] = useState('');
  const [online, setOnline] = useState(() => navigator.onLine);
  const [recording, setRecording] = useState(false);
  const [login, setLogin] = useState<AccountLogin>();
  const boot = useRef<Promise<boolean> | null>(null);
  const captureActive = useRef(false);
  const loginExpired = useRef(false);
  const signingOut = useRef(false);

  const rememberEmail = useCallback((value: string | null) => {
    if (!value) setCsrf('');
    setEmail(value);
    try {
      if (value) localStorage.setItem(savedEmailKey, value);
      else localStorage.removeItem(savedEmailKey);
    } catch {}
  }, []);
  const storeLogin = useCallback((value?: AccountLogin) => {
    setLogin(previous => { previous?.material.fill(0); return value; });
  }, []);

  const sessionExpired = useCallback(() => {
    loginExpired.current = true;
    try { localStorage.removeItem(savedEmailKey); } catch {}
    if (!captureActive.current) {
      rememberEmail(null);
      storeLogin();
    }
  }, [rememberEmail, storeLogin]);
  const open = useCallback((direct?: AuthSession) => {
    if (signingOut.current) return Promise.resolve(false);
    // Skip redundant /mobile-session round-trip when login already returned email + csrf.
    if (direct?.email && direct.csrf) {
      loginExpired.current = false;
      setCsrf(direct.csrf);
      rememberEmail(direct.email);
      setError('');
      return Promise.resolve(true);
    }
    if (boot.current) return boot.current;
    const request = (async () => {
      try {
        if (!navigator.onLine) return false;
        type Session = { email: string; csrf: string; expiresAt?: number | null };
        const session = await api<Session>('/private-sync/mobile-session').catch(failure => {
          if (failure instanceof ApiError && failure.status === 404) return api<Session>('/bootstrap');
          throw failure;
        });
        setCsrf(session.csrf);
        rememberEmail(session.email);
        loginExpired.current = false;
        if (session.expiresAt && session.expiresAt - Date.now() < 2 * 24 * 60 * 60_000) {
          await api<Session>('/private-sync/mobile-session', 'POST');
        }
        setError('');
        return true;
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 401) {
          sessionExpired();
        } else if (navigator.onLine) {
          setError(messageOf(failure));
        }
        return false;
      }
    })();
    boot.current = request;
    void request.then(() => { if (boot.current === request) boot.current = null; });
    return request;
  }, [rememberEmail, sessionExpired]);

  useEffect(() => { void open(); }, [open]);
  useEffect(() => {
    const reconnect = () => {
      setOnline(navigator.onLine);
      void open();
    };
    const disconnect = () => setOnline(false);
    const onVisible = () => { if (!document.hidden) void open(); };
    const refresh = window.setInterval(() => { if (!document.hidden) void open(); }, 6 * 60 * 60_000);
    window.addEventListener('online', reconnect);
    window.addEventListener('lingji:network-changed', reconnect);
    window.addEventListener('offline', disconnect);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', reconnect);
      window.removeEventListener('lingji:network-changed', reconnect);
      window.removeEventListener('offline', disconnect);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(refresh);
    };
  }, [open]);
  const mobileActive = useCallback((active: boolean) => {
    captureActive.current = active;
    setRecording(active);
    if (!active && loginExpired.current) sessionExpired();
  }, [sessionExpired]);
  useEffect(() => {
    const updateChrome = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#1b2421' : '#edf2ee');
      document.title = dark ? '聆记 · 快记（深色）' : '聆记 · 快记';
    };
    updateChrome();
    document.addEventListener('meeting:theme', updateChrome);
    return () => document.removeEventListener('meeting:theme', updateChrome);
  }, []);

  const signOut = useCallback(async () => {
    if (signingOut.current || captureActive.current) throw new Error('请先结束并保存录音');
    signingOut.current = true;
    try {
      await boot.current;
      try { await api('/auth/logout', 'POST'); }
      catch (failure) { if (!(failure instanceof ApiError && failure.status === 401)) throw failure; }
      loginExpired.current = false;
      rememberEmail(null);
      storeLogin();
    } finally { signingOut.current = false; }
  }, [rememberEmail, storeLogin]);

  if (!email) return <Auth mobile ready={session => open(session)} accountLogin={storeLogin}/>;
  return <main className="sync-companion quick-mobile-app">
    {error && <FeedbackNotice message={error} error/>}
    <MobileEntryBoundary>
      <MobileSyncWorkspace key={email} email={email} accountLogin={login} signOut={signOut} sessionExpired={sessionExpired}
        mobileActive={mobileActive} recording={recording} online={online}/>
    </MobileEntryBoundary>
  </main>;
}
