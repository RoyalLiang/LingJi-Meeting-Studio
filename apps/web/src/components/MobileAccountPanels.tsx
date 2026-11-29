import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Desktop, DeviceMobile, Globe, Shield, ShieldCheck } from '@phosphor-icons/react';
import { api, ApiError, getAuthGeneration, messageOf } from '../api';
import { Button, Modal } from './ui';
import { MobileSheet } from './MobileSheet';

type Device = { id: string; name: string; issuedAt: number; current: boolean; platform?: string; systemVersion?: string };
type DeviceList = { current: boolean; items: Device[] };
type FactorStatus = { available: boolean; enabled: boolean; recent: boolean };

let deviceRequest: { generation: number; until: number; promise: Promise<DeviceList> } | undefined;
export function loadMobileDevices(force = false) {
  const generation = getAuthGeneration();
  if (!force && deviceRequest?.generation === generation && deviceRequest.until > Date.now()) return deviceRequest.promise;
  const promise = api<DeviceList>('/private-sync/devices').catch(error => {
    if (deviceRequest?.promise === promise) deviceRequest = undefined;
    throw error;
  });
  deviceRequest = { generation, until: Date.now() + 30_000, promise };
  return promise;
}

export function MobileAccountDevices({ desktop = false, summary = false }: { desktop?: boolean; summary?: boolean } = {}) {
  const [devices, setDevices] = useState<DeviceList>();
  const [error, setError] = useState('');
  const [revoke, setRevoke] = useState<Device>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const submitting = useRef(false);
  useEffect(() => {
    let active = true;
    void loadMobileDevices(desktop || retry > 0).then(value => { if (active) setDevices(value); })
      .catch(error => { if (active) setError(messageOf(error)); });
    return () => { active = false; };
  }, [desktop, retry]);
  async function remove() {
    if (!revoke || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await api('/private-sync/devices', 'DELETE', { id: revoke.id });
      deviceRequest = undefined;
      setDevices(items => items && { ...items, items: items.items.filter(item => item.id !== revoke.id) });
      setRevoke(undefined);
    } catch (failure) { setError(messageOf(failure)); }
    finally { submitting.current = false; setBusy(false); }
  }
  const cancel = () => { if (!submitting.current) { setError(''); setRevoke(undefined); } };
  const removalNote = revoke && <><p><strong>{revoke.name}</strong> 将退出账号，本机和云端的会议资料会保留。</p>{error && <p role="alert">{error}</p>}</>;
  const removalActions = <><Button data-autofocus disabled={busy} onClick={cancel}>取消</Button><Button variant="danger" disabled={busy} onClick={() => void remove()}>{busy ? '正在移除…' : '移除设备'}</Button></>;
  return <>
    {error && !revoke && <div role="alert"><p>{error}</p><Button onClick={() => { setError(''); setRetry(value => value + 1); }}>重试</Button></div>}
    {!devices && !error && <p role="status">正在加载设备…</p>}
    {devices && !devices.current && <p className="mobile-sheet-note">重新登录可登记当前设备。</p>}
    {devices && !devices.items.length && <p className="mobile-sheet-note">暂无已登录设备</p>}
    <ul className="mobile-record-list mobile-device-list">{(summary ? devices?.items.slice(0, 3) : devices?.items)?.map(device => {
      const platform = device.platform || (device.current ? /\bLingJi-(Android|iOS)\//.exec(navigator.userAgent)?.[1] : undefined);
      const name = device.name === '浏览器' ? '旧版登录记录' : device.name;
      const Icon = /Android|iPhone|iPad|iOS/.test(platform || name) ? DeviceMobile : device.name === '浏览器' ? Globe : Desktop;
      const system = [platform, device.systemVersion].filter(Boolean).join(' ');
      return <li className="mobile-device" data-current={device.current} key={device.id}>
        <span className="account-device-icon"><Icon size={18} aria-hidden="true"/></span>
        <div><strong title={name}>{name}</strong>{system && <small>{system}</small>}
          <time dateTime={new Date(device.issuedAt).toISOString()}>登录于 {new Date(device.issuedAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}</time></div>
        {device.current ? <small className="mobile-device-current">当前设备</small> : !summary &&
          <Button variant="ghost" disabled={!devices?.current} aria-label={'移除 ' + name} onClick={() => { setError(''); setRevoke({ ...device, name }); }}>移除</Button>}
      </li>;
    })}</ul>
    {revoke && (desktop ? <Modal title="移除设备？" className="account-confirmation device-removal" initialFocus="footer" closeDisabled={busy} onClose={cancel} footer={removalActions}>
      {removalNote}
    </Modal> : <MobileSheet title="移除设备？" placement="center" showClose={false} closeDisabled={busy} close={cancel}>
      {removalNote}<div className="mobile-sheet-actions mobile-sheet-paired">{removalActions}</div>
    </MobileSheet>)}
  </>;
}

let factorRequest: { generation: number; until: number; promise: Promise<FactorStatus> } | undefined;

export function loadMobileFactor(force = false) {
  const generation = getAuthGeneration();
  if (!force && factorRequest?.generation === generation && factorRequest.until > Date.now()) return factorRequest.promise;
  const promise = api<FactorStatus>('/private-sync/factor').catch(error => {
    if (factorRequest?.promise === promise) factorRequest = undefined;
    throw error;
  });
  factorRequest = { generation, until: Date.now() + 15_000, promise };
  return promise;
}

export function MobileAccountFactor({ email, legacy, onBusy, done, desktop = false }: {
  email: string; legacy: boolean; onBusy?: (busy: boolean) => void; done: () => void; desktop?: boolean;
}) {
  const [status, setStatus] = useState<FactorStatus>();
  const [setup, setSetup] = useState('');
  const [image, setImage] = useState('');
  const [copiedKey, setCopiedKey] = useState(false);
  const [disable, setDisable] = useState(false);
  const [recovery, setRecovery] = useState<string[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(false);

  useEffect(() => {
    let active = true;
    void loadMobileFactor(desktop).then(value => { if (active) setStatus(value); })
      .catch(failure => { if (active) setError(messageOf(failure)); });
    return () => { active = false; };
  }, [desktop]);
  useEffect(() => {
    if (!setup) return;
    let active = true;
    void import('qrcode').then(({ toDataURL }) => toDataURL(setup, { width: 152, margin: 2 }))
      .then(value => { if (active) setImage(value); }).catch(() => {});
    return () => { active = false; };
  }, [setup]);

  async function act(action: () => Promise<void>) {
    if (request.current) return;
    request.current = true;
    setBusy(true);
    onBusy?.(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'account_recent_login_required') {
        setStatus(current => current && { ...current, recent: false });
        setSetup('');
        setDisable(false);
      }
      setError(messageOf(failure));
    } finally {
      request.current = false;
      setBusy(false);
      onBusy?.(false);
    }
  }

  function restart() {
    setSetup('');
    setImage('');
    setCopiedKey(false);
    setDisable(false);
    setError('');
  }

  function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void act(async () => {
      const { authenticateAccount } = await import('../sync/account');
      const { material } = await authenticateAccount({
        email, password: String(fields.get('password')),
        factor: String(fields.get('factor') || '') || undefined, desktop,
      });
      material.fill(0);
      deviceRequest = undefined;
      form.reset();
      setStatus({ available: true, enabled: Boolean(status?.enabled), recent: true });
      void loadMobileFactor(true).then(setStatus).catch(() => {});
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get('code') || '').trim();
    void act(async () => {
      if (disable) {
        await api('/private-sync/factor', 'DELETE', { code });
        setDisable(false);
      } else {
        const result = await api<{ recovery: string[] }>('/private-sync/factor', 'POST', { code });
        setRecovery(result.recovery);
        setSetup('');
        setImage('');
      }
      factorRequest = undefined;
      deviceRequest = undefined;
      setStatus({ available: true, enabled: !disable, recent: true });
    });
  }

  return <div className="mobile-factor">
    {error && <p className="mobile-sheet-note mobile-form-error" role="alert">{error}</p>}
    {!status && (error
      ? <Button variant="secondary" disabled={busy} onClick={() => void act(async () => setStatus(await loadMobileFactor(true)))}>重试</Button>
      : <p className="mobile-sheet-note" role="status">正在检查验证状态…</p>)}
    {status && !setup && !disable && !recovery && <>
      <div className="mobile-factor-status" data-enabled={status.enabled}>
        <span className="mobile-factor-icon" aria-hidden="true">{status.enabled ? <ShieldCheck size={21}/> : <Shield size={21}/>}</span>
        <div>
          <strong>{status.enabled ? '已开启' : '未开启'}</strong>
          <p>{!status.available ? '当前同步服务未开放双重验证。' : legacy ? '升级账号后即可设置验证器。'
            : status.enabled ? '登录时使用验证器代码或备用码。' : '登录时增加验证器代码校验。'}</p>
        </div>
      </div>
      {status.available && !legacy && (status.recent
        ? <Button variant={status.enabled ? 'secondary' : 'primary'} disabled={busy} onClick={() => {
          if (status.enabled) { setError(''); setDisable(true); }
          else void act(async () => setSetup((await api<{ uri: string }>('/private-sync/factor/enroll', 'POST', {})).uri));
        }}>{busy ? '正在准备…' : status.enabled ? '关闭双重验证' : '设置 Microsoft Authenticator'}</Button>
        : <form className="mobile-security-form" onSubmit={verify}>
          <p className="mobile-sheet-note">修改设置前，请验证身份。</p>
          <label>当前密码<input name="password" type="password" autoComplete="current-password" minLength={10} maxLength={128} required/></label>
          {status.enabled && <label>验证器代码或备用码<input name="factor" autoComplete="one-time-code" maxLength={24} required spellCheck={false}/></label>}
          <Button type="submit" variant="primary" disabled={busy}>{busy ? '正在验证…' : '验证身份'}</Button>
        </form>)}
    </>}
    {setup && <div className="mobile-factor-setup">
      <div className="mobile-factor-qr">
        <strong>Microsoft Authenticator</strong>
        <p className="mobile-sheet-note">点「添加账户 → 其他账户」，扫描二维码。</p>
        {image && <img src={image} alt="Microsoft Authenticator 登记二维码" width={152} height={152}/>}
      </div>
      <details>
        <summary>在这部手机上用密钥设置</summary>
        <code tabIndex={0}>{new URL(setup).searchParams.get('secret')}</code>
        <Button variant="ghost" onClick={async () => {
          try {
            await navigator.clipboard.writeText(new URL(setup).searchParams.get('secret') || '');
            setCopiedKey(true);
          } catch { setError('无法复制密钥，请长按选中后复制'); }
        }}>{copiedKey ? '已复制密钥' : '复制密钥'}</Button>
      </details>
    </div>}
    {(setup || disable) && <form className="mobile-security-form" onSubmit={submit}>
      {disable && <p className="mobile-sheet-note">关闭后，其他设备需要重新登录。</p>}
      <label>{disable ? '验证器代码或备用码' : '六位验证码'}<input name="code" required maxLength={disable ? 24 : 6}
        pattern={disable ? undefined : '[0-9]{6}'} inputMode={disable ? 'text' : 'numeric'} autoComplete="one-time-code" spellCheck={false}/></label>
      {setup && <p className="mobile-sheet-note">开启后，其他设备需要重新登录。</p>}
      <div className="mobile-sheet-actions mobile-sheet-paired">
        <Button variant="secondary" disabled={busy} onClick={restart}>返回</Button>
        <Button type="submit" variant={disable ? 'danger' : 'primary'} disabled={busy}>{disable ? '确认关闭' : '确认开启'}</Button>
      </div>
    </form>}
    {recovery && <>
      <div className="mobile-factor-status" data-enabled="true">
        <span className="mobile-factor-icon" aria-hidden="true"><ShieldCheck size={21}/></span>
        <div><strong>双重验证已开启</strong><p>请保存备用码。每个代码可登录一次。</p></div>
      </div>
      <ul className="mobile-recovery-codes">{recovery.map(code => <li key={code}><code>{code}</code></li>)}</ul>
      <Button variant="primary" onClick={done}>已保存备用码</Button>
    </>}
  </div>;
}
