import { useId, useRef, type CSSProperties, type PointerEvent } from 'react';
import { Desktop, HardDrive, SquaresFour } from '@phosphor-icons/react';
import rim from './account-navigation-rim.png?url';
import './AccountNavigation.css';

const tabs = [
  { id: 'overview', label: '概览', Icon: SquaresFour },
  { id: 'devices', label: '设备', Icon: Desktop },
  { id: 'storage', label: '存储', Icon: HardDrive },
] as const;

export type AccountTab = typeof tabs[number]['id'];

export function AccountNavigation({ value, change }: { value: AccountTab; change: (tab: AccountTab) => void }) {
  return <GlassNavigation tabs={tabs} value={value} change={change} label="个人中心分类"/>;
}

type GlassTab<T extends string> = { id: T; label: string; Icon?: typeof Desktop };

export function GlassNavigation<T extends string>({ tabs, value, change, label, className = '' }: {
  tabs: readonly GlassTab<T>[];
  value: T;
  change: (tab: T) => void;
  label: string;
  className?: string;
}) {
  const id = useId();
  const blink = /\b(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent);
  const drag = useRef<{ pointer: number; x: number; y: number; start: number; index: number; width: number; active: boolean } | undefined>(undefined);
  const suppressClick = useRef(false);
  const index = tabs.findIndex(tab => tab.id === value);

  function finishDrag(event: PointerEvent<HTMLElement>) {
    const point = drag.current;
    if (!point || point.pointer !== event.pointerId || (event.type === 'lostpointercapture' && event.target !== event.currentTarget)) return;
    drag.current = undefined;
    const element = event.currentTarget;
    delete element.dataset.dragging;
    element.style.removeProperty('--account-nav-drag');
    element.style.removeProperty('--account-nav-compression');
    if (point.active && event.type === 'pointerup') {
      suppressClick.current = true;
      const next = Math.round(point.index);
      change(tabs[next].id);
      element.querySelectorAll('button')[next]?.focus({ preventScroll: true });
    }
  }

  return <nav className={`account-navigation liquid-material ${className}`.trim()} role="tablist" aria-label={label} data-tauri-drag-region="false"
    style={{ '--account-nav-index': index, '--account-nav-count': tabs.length, '--account-nav-filter': blink ? `url("#${id}")` : undefined } as CSSProperties}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return;
        const pressed = (event.target as Element).closest('button');
        if (!pressed) return;
        const start = Array.from(event.currentTarget.querySelectorAll('button')).indexOf(pressed);
        suppressClick.current = false;
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start, index: start,
          width: event.currentTarget.getBoundingClientRect().width, active: false };
    }}
    onPointerMove={event => {
      const element = event.currentTarget;
      const point = drag.current;
      if (!point || event.pointerId !== point.pointer) return;
      const dx = event.clientX - point.x;
      if (!point.active && Math.abs(dx) < Math.max(7, Math.abs(event.clientY - point.y))) return;
      if (!point.active) {
        element.setPointerCapture(event.pointerId);
        element.dataset.dragging = 'true';
        point.active = true;
      }
      const trackWidth = Math.max(1, point.width - 8);
      const raw = point.start + dx * tabs.length / trackWidth;
      point.index = Math.max(0, Math.min(tabs.length - 1, raw));
      element.style.setProperty('--account-nav-drag', String(point.index));
      element.style.setProperty('--account-nav-compression', String(1.04 - Math.min(.10, Math.abs(raw - point.index) * .17)));
    }}
    onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
    onPointerLeave={event => { if (!drag.current?.active) finishDrag(event); }}
    onKeyDown={event => {
      const buttons = [...event.currentTarget.querySelectorAll('button')];
      const focused = buttons.indexOf(event.target as HTMLButtonElement);
      if (focused < 0) return;
      let next: number;
      switch (event.key) {
        case 'ArrowLeft': next = (focused + tabs.length - 1) % tabs.length; break;
        case 'ArrowRight': next = (focused + 1) % tabs.length; break;
        case 'Home': next = 0; break;
        case 'End': next = tabs.length - 1; break;
        default: return;
      }
      event.preventDefault();
      change(tabs[next].id);
      buttons[next].focus();
    }}>
    <svg width="0" height="0" className="account-navigation-filter" aria-hidden="true">
      <filter id={id} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
        <feGaussianBlur in="SourceGraphic" stdDeviation="4.6" edgeMode="duplicate" result="scene"/>
        <feImage href={rim} width="100%" height="100%" preserveAspectRatio="none" result="rim"/>
        <feDisplacementMap in="scene" in2="rim" scale="20" xChannelSelector="R" yChannelSelector="G"/>
        <feColorMatrix type="saturate" values="1.24"/>
      </filter>
    </svg>
    <span className="account-navigation-lens" aria-hidden="true"/>
    {tabs.map(({ id: tab, label, Icon }) => <button type="button" role="tab" aria-selected={value===tab} key={tab} tabIndex={value===tab?0:-1} aria-current={value === tab ? 'page' : undefined}
      onClick={event => {
        if (!suppressClick.current || event.detail === 0) change(tab);
        suppressClick.current = false;
      }}>{Icon&&<Icon size={17} aria-hidden="true"/>}<span>{label}</span></button>)}
  </nav>;
}
