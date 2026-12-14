import { useEffect, useRef, useState, type RefObject } from 'react';
import { closeDirectRoom, createDirectRoom, extractDirectCode, isDirectUnavailable, receiveDirectAudio, sendDirectAudio } from '../sync/mobile-direct';
import { heldAudio, releaseHeldAudio } from '../sync/mobile';
import type { Vault } from '../sync/vault';
import type { MobileRecording } from '../sync/mobile-library';
import { messageOf } from '../api';
import { MobileSheet } from './MobileSheet';
import { Button } from './ui';

type Account = { vault: Vault; secret: RefObject<Uint8Array<ArrayBuffer> | null> };

export function MobileDirectSend({ vault, secret, entry, online, cloud }: Account & {
  entry: MobileRecording; online: boolean; cloud: 'none' | 'legacy' | 'v2';
}) {
  const [v2, setV2] = useState(true);
  const canQueue = cloud === 'v2' || (cloud === 'legacy' && !v2);
  const supported = useRef(canQueue);
  useEffect(() => { supported.current = canQueue; }, [canQueue]);
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const job = useRef<AbortController | null>(null);
  const qrFile = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    let mounted = true;
    void heldAudio(vault, entry.id, 0).then(value => { if (mounted) {
      setAvailable(Boolean(value));
      setV2(value?.v2 ?? true);
    } }).catch(() => {});
    return () => { mounted = false; job.current?.abort(); };
  }, [vault, entry.id]);

  async function send(direct: boolean) {
    if (job.current || !secret.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const root = secret.current.slice();
    job.current = controller;
    setBusy(true);
    setNotice(direct ? '正在连接电脑…' : '正在排入加密同步队列…');
    try {
      if (direct) {
        try {
          await sendDirectAudio(vault, root, entry.id, code.trim(), signal, setNotice, v2);
          if (!signal.aborted) setAvailable(false);
          return;
        } catch (failure) {
          signal.throwIfAborted();
          if (!isDirectUnavailable(failure)) throw failure;
        }
      }
      signal.throwIfAborted();
      if (!supported.current) {
        setNotice('当前服务不支持这条录音的加密同步，已保留在手机，可重新直传');
        return;
      }
      const queued = await releaseHeldAudio(vault, entry.id, { fallback: true, v2, root, signal });
      if (queued === false) {
        if (!signal.aborted) {
          setAvailable(false);
          setNotice('直传队列已变更，请重新打开会议查看同步状态');
        }
        return;
      }
      dispatchEvent(new Event('lingji:live-audio-ready'));
      if (!signal.aborted) {
        setAvailable(false);
        setNotice(direct ? '直传未完成，已排入加密同步队列' : '已排入加密同步队列');
      }
    } catch (failure) {
      if (!signal.aborted) setNotice(messageOf(failure));
    } finally {
      root.fill(0);
      if (job.current === controller) job.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  function close() {
    job.current?.abort();
    job.current = null;
    setOpen(false);
    setBusy(false);
    setNotice('');
  }

  function handleCodeInput(raw: string) {
    const extracted = extractDirectCode(raw, vault.id);
    if (extracted) {
      setCode(extracted);
      return;
    }
    const trimmed = raw.trim();
    if (trimmed.startsWith('LJDIRECT1.')) {
      const parts = trimmed.split('.');
      if (parts.length >= 3 && parts[1] && parts[1] !== vault.id && /^\d{8}$/.test(parts[2].replace(/[\s-]+/g, ''))) {
        setNotice('接收码与当前账号不匹配');
        return;
      }
    }
    setCode(raw);
  }

  async function scanQr(file?: File) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { setNotice('请选择不超过 8 MB 的二维码图片'); return; }
    setNotice('正在识别二维码…');
    try {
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
      } finally {
        img.close();
      }
      const parsed = decoded?.data ? extractDirectCode(decoded.data, vault.id) : '';
      if (!parsed) {
        const trimmed = decoded?.data?.trim() ?? '';
        throw new Error(trimmed.startsWith('LJDIRECT1.') ? '接收码与当前账号不匹配' : '未识别到直传二维码');
      }
      setCode(parsed);
      setNotice('已识别接收码，点击「开始直传」即可发送');
    } catch (failure) {
      setNotice(messageOf(failure));
    }
  }

  return <>
    {available && <Button className="mobile-direct-button" onClick={() => setOpen(true)}>发送到电脑</Button>}
    {open && <MobileSheet title="发送到电脑" close={close}>
      {available && <form className="sync-form" onSubmit={event => { event.preventDefault(); void send(true); }}>
        <p>在电脑个人中心获取接收码或二维码。{canQueue ? '连不上时将改用加密同步。' : '当前服务仅支持直传，未传完的录音会保留在手机。'}</p>
        <label>8 位接收码<input value={code} onChange={event => handleCodeInput(event.target.value)} inputMode="numeric" maxLength={128} pattern="[0-9]{8}" required autoComplete="off" disabled={busy}/></label>
        <div className="mobile-sheet-actions">
          <input ref={qrFile} type="file" accept="image/*" hidden disabled={busy} onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void scanQr(file);
          }}/>
          <Button type="button" disabled={busy} onClick={() => qrFile.current?.click()}>识别二维码图片</Button>
          <Button type="submit" variant="primary" disabled={!online || busy || !/^\d{8}$/.test(code)}>开始直传</Button>
          {canQueue && <Button type="button" disabled={busy} onClick={() => void send(false)}>用加密同步发送</Button>}
        </div>
      </form>}
      {notice && <p role="status">{notice}</p>}
    </MobileSheet>}
  </>;
}

export function MobileDirectReceive({ vault, secret, imported, online, importClaims }: Account & { imported: () => void; online: boolean; importClaims: boolean }) {
  const [code, setCode] = useState('');
  const [qr, setQr] = useState('');
  const [expires, setExpires] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  useEffect(() => {
    if (!expires) { setRemaining(0); return; }
    const update = () => setRemaining(Math.max(0, Math.ceil((expires - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [expires]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function start() {
    if (job.current || !secret.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const root = secret.current.slice();
    job.current = controller;
    setBusy(true);
    setNotice('正在生成接收码…');
    let invite: Awaited<ReturnType<typeof createDirectRoom>> | undefined;
    try {
      if (typeof RTCPeerConnection !== 'function') throw new Error('当前环境不支持录音直传');
      invite = await createDirectRoom(vault, root, signal);
      signal.throwIfAborted();
      setCode(invite.code);
      setExpires(invite.expires);
      setCopied(false);
      setNotice('手机端输入接收码或扫码直传，保持两端应用运行。');
      const payload = `LJDIRECT1.${vault.id}.${invite.code}`;
      void import('qrcode')
        .then(({ toDataURL }) => toDataURL(payload, { width: 200, margin: 2 }))
        .then(image => { if (!signal.aborted) setQr(image); })
        .catch(() => {});
      await receiveDirectAudio(vault, root, invite.room, signal, setNotice, importClaims);
      if (!signal.aborted) {
        imported();
      }
    } catch (failure) {
      if (!signal.aborted) setNotice(messageOf(failure));
    } finally {
      root.fill(0);
      if (invite) void closeDirectRoom(invite.room).catch(() => {}); // Offline invitations expire at the relay.
      if (job.current === controller) job.current = null;
      if (!signal.aborted) { setCode(''); setQr(''); setExpires(0); setCopied(false); setBusy(false); }
    }
  }

  const groupedCode = code ? `${code.slice(0, 4)} ${code.slice(4)}` : '';
  const countdown = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;

  return <div className="account-direct">
    <div className="sync-actions">
      {busy ? <Button type="button" onClick={() => {
        job.current?.abort();
        job.current = null;
        setBusy(false);
        setCode('');
        setQr('');
        setExpires(0);
        setCopied(false);
        setNotice('');
      }}>停止接收</Button> : <Button type="button" disabled={!online} onClick={() => void start()}>接收手机直传</Button>}
    </div>
    {code && <div className="account-direct-invite">
      {qr && <img className="account-direct-qr" src={qr} width={112} height={112} alt="手机直传二维码"/>}
      <div className="account-direct-details">
        <div className="account-direct-code-row">
          <output aria-label="直传接收码"><strong>{groupedCode}</strong></output>
          <Button type="button" onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => setCopied(true)).catch(() => {});
          }}>{copied ? '已复制' : '复制接收码'}</Button>
        </div>
        {expires > 0 && <span className="account-direct-timer" aria-label="接收码剩余时间">有效期 {countdown}</span>}
      </div>
    </div>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
