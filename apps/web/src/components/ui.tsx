import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { X } from '@phosphor-icons/react';
import { fetchDownload } from '../downloads';
import { messageOf } from '../api';
import { Toast } from './Toast';
import './CloseButton.css';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
export function Button({ children, variant = 'secondary', className = '', title, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  const button=useRef<HTMLButtonElement>(null),id=useId();
  const tooltip=useRef<{enter:()=>void;focus:()=>void;hide:()=>void}|null>(null);
  const label=title || props['aria-label'];
  useEffect(()=>{
    const anchor=button.current;if(!anchor||!label||typeof document==='undefined'||props.disabled)return;
    if(typeof anchor.showPopover!=='function'||typeof anchor.hidePopover!=='function'){
      anchor.title=label;
      return ()=>{if(anchor.title===label)anchor.removeAttribute('title');};
    }
    let frame=0,timer:number|undefined,popup:HTMLSpanElement|null=null;
    const hide=()=>{if(frame)cancelAnimationFrame(frame);clearTimeout(timer);if(popup?.matches(':popover-open'))popup.hidePopover();removeEventListener('scroll',hide,true);removeEventListener('resize',hide);window.visualViewport?.removeEventListener('resize',hide);window.visualViewport?.removeEventListener('scroll',hide);document.removeEventListener('keydown',key,true);};
    const ensurePopup=()=>{
      if(popup)return popup;
      popup=document.createElement('span');popup.id=id;popup.setAttribute('role','tooltip');popup.setAttribute('popover','manual');popup.className='button-tooltip';popup.textContent=label;
      popup.addEventListener('toggle',toggled);document.body.appendChild(popup);
      const described=anchor.getAttribute('aria-describedby');
      if(!described?.split(/\s+/).includes(id))anchor.setAttribute('aria-describedby',[described,id].filter(Boolean).join(' '));
      return popup;
    };
    const show=()=>{
      clearTimeout(timer);
      if (!anchor.isConnected) return;
      const chunks:string[]=[];
      const text = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
      while (text.nextNode()) {
        const node = text.currentNode;
        const parent = node.parentElement;
        if (!node.textContent?.trim() || parent?.closest('svg,.sr-only,[hidden]')) continue;
        if (parent && (getComputedStyle(parent).display === 'none' || getComputedStyle(parent).visibility === 'hidden' || parent.getClientRects().length === 0)) continue;
        chunks.push(node.textContent.trim());
      }
      const visibleText = chunks.join(' ').trim();
      if (visibleText && (!title || visibleText === label)) return;
      const el=ensurePopup();el.textContent=label;
      document.querySelectorAll<HTMLElement>('.button-tooltip:popover-open').forEach(other=>{if(other!==el)other.hidePopover();});
      const a=anchor.getBoundingClientRect();
      const vv=window.visualViewport;
      const vLeft=vv?.offsetLeft??0,vTop=vv?.offsetTop??0,vWidth=vv?.width??innerWidth,vHeight=vv?.height??innerHeight;
      el.dataset.placement=a.top-vTop<56?'bottom':'top';
      el.style.left='0px';el.style.top='0px';
      if(!el.matches(':popover-open')){
        el.style.visibility='hidden';
        try{el.showPopover();}catch{el.remove();popup=null;return;}
      }
      if(frame)cancelAnimationFrame(frame);
      const place=()=>{
      if(!el.matches(':popover-open'))return;
      const p=el.getBoundingClientRect();
      const minLeft=vLeft+8,maxLeft=Math.max(minLeft,vLeft+vWidth-p.width-8);
      const minTop=vTop+8,maxTop=Math.max(minTop,vTop+vHeight-p.height-8);
      const above=a.top-p.height-8;
      const placement=above>=minTop?'top':'bottom';
      el.dataset.placement=placement;
      el.style.left=`${Math.max(minLeft,Math.min(maxLeft,a.left+(a.width-p.width)/2))}px`;
      el.style.top=`${Math.max(minTop,Math.min(maxTop,placement==='top'?above:a.bottom+8))}px`;
      el.style.visibility='';
      };
      frame=requestAnimationFrame(place);
      addEventListener('scroll',hide,true);addEventListener('resize',hide);vv?.addEventListener('resize',hide);vv?.addEventListener('scroll',hide);document.addEventListener('keydown',key,true);
    };
    const enter=()=>{timer=window.setTimeout(show,300);},key=(e:KeyboardEvent)=>{if(e.key==='Escape'&&popup?.matches(':popover-open')){hide();if(document.querySelector('dialog[open],.workbench-context.is-open,[popover]:popover-open:not([role=tooltip])'))return;e.preventDefault();e.stopPropagation();}};
    const focus=()=>{if(anchor.matches(':focus-visible'))show();};
    const toggled=()=>{if(popup&&!popup.matches(':popover-open'))hide();};
    tooltip.current={enter,focus,hide};
    return()=>{hide();if(popup){popup.removeEventListener('toggle',toggled);popup.remove();popup=null;}const described=anchor.getAttribute('aria-describedby')?.split(/\s+/).filter(token=>token&&token!==id)||[];if(described.length)anchor.setAttribute('aria-describedby',described.join(' '));else anchor.removeAttribute('aria-describedby');tooltip.current=null;};
  },[id,label,title,props.disabled]);
  return <button className={`button ${variant} ${className}`} data-tooltip={label} title={props.disabled ? label : undefined} {...props} ref={button}
    onPointerEnter={event=>{tooltip.current?.enter();props.onPointerEnter?.(event);}}
    onPointerLeave={event=>{tooltip.current?.hide();props.onPointerLeave?.(event);}}
    onFocus={event=>{tooltip.current?.focus();props.onFocus?.(event);}}
    onBlur={event=>{tooltip.current?.hide();props.onBlur?.(event);}}
    onClick={event=>{tooltip.current?.hide();props.onClick?.(event);}}
  >{children}</button>;
}
export function CloseButton({ label = '关闭', className = '', ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { label?: string }) {
  return <Button type="button" variant="ghost" className={`close-button ${className}`} aria-label={label} title={label} {...props}>
    <svg className="close-gear" width="44" height="44" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M24.66 11L25.61 13.24L28.72 13.3V18.7L25.61 18.76L24.66 21L23.19 22.95L24.7 25.66L20.02 28.36L18.42 25.7L16 26L13.58 25.7L11.98 28.36L7.3 25.66L8.81 22.95L7.34 21L6.39 18.76L3.28 18.7V13.3L6.39 13.24L7.34 11L8.81 9.05L7.3 6.34L11.98 3.64L13.58 6.3L16 6L18.42 6.3L20.02 3.64L24.7 6.34L23.19 9.05Z" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round"/></svg>
    <X className="close-symbol" size={20} weight="bold" aria-hidden="true"/>
  </Button>;
}
export function Modal({ title, children, onClose, wide = false, explicitCloseOnly = false, closeDisabled = false, initialFocus = 'heading', footer, headerActions, className = '' }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; explicitCloseOnly?: boolean; closeDisabled?: boolean; initialFocus?: 'heading' | 'field' | 'footer'; footer?: ReactNode; headerActions?: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const backdropDown = useRef(false);
  const closing=useRef<ReturnType<typeof setTimeout>|null>(null);
  const requestClose=()=>{if(closeDisabled||closing.current)return;if(matchMedia('(prefers-reduced-motion: reduce)').matches){onClose();return;}ref.current?.classList.add('is-closing');closing.current=setTimeout(onClose,140);};
  useLayoutEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const fallback = document.querySelector<HTMLElement>('.workspace .record-title button:not(:disabled), .workspace .topbar button:not(:disabled)');
    dialog?.showModal();
    const field = initialFocus === 'field' ? dialog?.querySelector<HTMLElement>('input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), select:not(:disabled)') : null;
    (field || (initialFocus === 'footer' && dialog?.querySelector<HTMLElement>('.modal-footer button:not(:disabled)')) || heading.current)?.focus({ preventScroll: true });
    return () => {
      if(closing.current)clearTimeout(closing.current);closing.current=null;dialog?.close();
      const target = opener?.isConnected && opener !== document.body && !opener.closest('[inert]') ? opener : fallback;
      if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true });
    };
  }, [initialFocus]);
  return <dialog className={`modal glass liquid-material liquid-sheet ${wide ? 'wide' : ''} ${className}`} ref={ref} onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!explicitCloseOnly) requestClose(); }} onPointerDown={event => { backdropDown.current = event.target === event.currentTarget; }} onClick={event => {
      const startedOnBackdrop = backdropDown.current; backdropDown.current = false;
      if (!explicitCloseOnly && startedOnBackdrop && event.target === event.currentTarget) requestClose();
    }} aria-labelledby={titleId}>
    <header className="modal-header"><h2 id={titleId} ref={heading} tabIndex={-1}>{title}</h2>{headerActions}<CloseButton className="modal-close" disabled={closeDisabled} onClick={requestClose}/></header><div className="modal-body">{children}</div>{footer && <footer className="modal-footer">{footer}</footer>}
  </dialog>;
}
export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return <div className="empty"><div className="empty-icon">{icon}</div><h3>{title}</h3><p>{children}</p></div>;
}
export function Status({ children, tone = '' }: { children: ReactNode; tone?: string }) { return <span className={`status ${tone}`}>{children}</span>; }
// The fallback belongs to the download, so closing a dialog does not truncate an active transfer.
export function downloadBlob(blob:Blob,native:boolean){
  const url=URL.createObjectURL(blob);
  const timer=window.setTimeout(()=>URL.revokeObjectURL(url),native?180_000:60_000);
  return {url,finish(){clearTimeout(timer);URL.revokeObjectURL(url);}};
}
export function Download({ href, children, iconLabel, disabled = false }: { href: string; children: ReactNode; iconLabel?: string; disabled?: boolean }) {
  const [busy,setBusy] = useState(false), [error,setError] = useState(''), [notice,setNotice] = useState('');
  const prepared=useRef<ReturnType<typeof downloadBlob>|null>(null), request = useRef<AbortController|null>(null);
  const dismiss = useCallback(() => { setNotice(''); setError(''); }, []);
  const native = isTauri(), [downloadReady, setDownloadReady] = useState(!native);
  const downloadUrl = useRef(''), timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!native) return;
    let active = true, stop: (() => void) | undefined;
    void listen<{url:string;success:boolean}>('client-download-finished', event => {
      if (!active || event.payload.url !== downloadUrl.current) return;
      if(prepared.current?.url===event.payload.url){prepared.current.finish();prepared.current=null;}
      downloadUrl.current = ''; clearTimeout(timer.current); setBusy(false);
      if (event.payload.success) setNotice('文件已保存至下载文件夹。');
      else setError('下载未完成，请再次点击下载。');
    }).then(unlisten => { if (active) { stop = unlisten; setDownloadReady(true); } else unlisten(); })
      .catch(() => { if (active) setError('无法接收下载结果，请重新打开导出窗口。'); });
    return () => { active = false; stop?.(); clearTimeout(timer.current); };
  }, [native]);
  useEffect(() => { setError(''); setNotice(''); setBusy(false); return () => { request.current?.abort(); request.current=null; downloadUrl.current=''; clearTimeout(timer.current); }; }, [href]);
  function beginSave(url: string) {
    if (!native) return;
    downloadUrl.current = url; setBusy(true); setError(''); setNotice(''); clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { downloadUrl.current = ''; setBusy(false); setError('未收到保存结果，请再次点击下载。'); }, 180_000);
  }
  async function download() {
    if (request.current || downloadUrl.current) return;
    // Native and browser download managers stream same-origin WAVs with the session cookie.
    if (/^\/api\/records\/[^/]+\/audio\/[^/?]+\?download=1$/.test(href)) {
      const link = document.createElement('a');
      link.href = href;
      link.download = '';
      beginSave(link.href);
      document.body.append(link); link.click(); link.remove();
      if (!native) setNotice('录音已交给浏览器下载。');
      return;
    }
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(''); setNotice('');
    try {
      const file = await fetchDownload(href, controller.signal); if (controller.signal.aborted) return;
      const {url} = prepared.current=downloadBlob(file.blob,native);
      beginSave(url);
      const link = document.createElement('a'); link.href=url; link.download=file.filename; document.body.append(link); link.click(); link.remove();
      if (!native) setNotice('文件已准备。若未保存，请再次点击下载。');
    } catch (error) { if (!controller.signal.aborted) setError(messageOf(error)); }
    finally { if (request.current === controller) request.current=null; if (!controller.signal.aborted && !downloadUrl.current) setBusy(false); }
  }
  return <span className="download-control"><Button variant={iconLabel ? 'ghost' : 'secondary'} aria-label={iconLabel} aria-busy={busy} disabled={disabled || busy || !downloadReady} onClick={() => void download()}>{iconLabel ? children : busy ? '正在准备…' : children}</Button>

    <Toast message={error || notice} error={Boolean(error)} dismiss={dismiss}/>
  </span>;
}
