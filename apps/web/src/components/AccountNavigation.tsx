import { useEffect, useId, useRef, type CSSProperties, type PointerEvent } from 'react';
import { Desktop, HardDrive, SquaresFour } from '@phosphor-icons/react';
import { createSpringDriver, createVelocityTracker, rubberBand, type SpringDriver } from '../fluid-physics';
import rim from './account-navigation-rim.png?inline';
import './AccountNavigation.css';

const tabs = [
  { id: 'overview', label: '概览', Icon: SquaresFour },
  { id: 'devices', label: '设备', Icon: Desktop },
  { id: 'storage', label: '存储', Icon: HardDrive },
] as const;

export type AccountTab = typeof tabs[number]['id'];

export function AccountNavigation({ value, change }: { value: AccountTab; change: (tab: AccountTab) => void }) {
  const id = useId();
  const blink = /\b(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent);
  const navRef = useRef<HTMLElement>(null);
  const lensRef = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; startIndex: number; index: number; width: number; active: boolean } | undefined>(undefined);
  const velocity = useRef(createVelocityTracker(100));
  const springRef = useRef<SpringDriver | null>(null);
  const suppressClick = useRef(false);
  const index = Math.max(0, tabs.findIndex(tab => tab.id === value));

  const applyLensTransform = (pos: number, vel: number, lifted = false) => {
    const lens = lensRef.current;
    if (!lens) return;
    const stretch = Math.min(0.11, Math.abs(vel) * 0.012);
    const lift = lifted ? 1.04 : 1;
    const sx = (1 + stretch) * lift;
    const sy = (1 - stretch * 0.45) * lift;
    lens.style.transform = `translate3d(${(pos * 100).toFixed(2)}%, 0, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
  };

  useEffect(() => {
    const driver = createSpringDriver({
      initial: index,
      stiffness: 360,
      damping: 28,
      onUpdate: (pos, vel) => applyLensTransform(pos, vel, false),
    });
    springRef.current = driver;
    applyLensTransform(index, 0, false);
    return () => {
      driver.cancel();
      springRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (drag.current?.active) return;
    springRef.current?.to(index);
  }, [index]);

  function finishDrag(event: PointerEvent<HTMLElement>) {
    const point = drag.current;
    if (!point || point.pointer !== event.pointerId || (event.type === 'lostpointercapture' && event.target !== event.currentTarget)) return;
    drag.current = undefined;
    const element = event.currentTarget;
    delete element.dataset.dragging;
    delete element.dataset.lifting;
    if (point.active && event.type === 'pointerup') {
      suppressClick.current = true;
      const velPerSec = velocity.current.get() * 1000;
      let next = Math.round(point.index);
      if (Math.abs(velPerSec) > 1.8) {
        next = Math.round(point.index + Math.sign(velPerSec) * 0.65);
      }
      next = Math.max(0, Math.min(tabs.length - 1, next));
      springRef.current?.to(next, velPerSec * 0.45);
      change(tabs[next].id);
      element.querySelectorAll('button')[next]?.focus({ preventScroll: true });
    } else if (point.active) {
      springRef.current?.to(index);
    }
  }

  return <nav ref={navRef} className="account-navigation" aria-label="个人中心分类"
    style={{ '--account-nav-index': index, '--account-optics': blink ? `url("#${id}")` : undefined } as CSSProperties}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || !(event.target as Element).closest('button')) return;
      suppressClick.current = false;
      velocity.current.reset();
      event.currentTarget.dataset.lifting = 'true';
      const startIndex = springRef.current?.value() ?? index;
      drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, startIndex, index: startIndex, width: event.currentTarget.getBoundingClientRect().width, active: false };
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
      const raw = point.startIndex + dx * tabs.length / trackWidth;
      const damped = rubberBand(raw, 0, tabs.length - 1, 0.28);
      point.index = damped;
      velocity.current.push(damped);
      springRef.current?.jump(damped);
      const overstretch = Math.min(0.09, Math.abs(raw - damped) * 0.24);
      const lens = lensRef.current;
      if (lens) {
        lens.style.transform = `translate3d(${(damped * 100).toFixed(2)}%, 0, 0) scale(${(1.07 - overstretch).toFixed(4)}, ${(1.07 + overstretch * 0.35).toFixed(4)})`;
      }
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
        <feGaussianBlur in="SourceGraphic" stdDeviation="3" edgeMode="duplicate" result="scene"/>
        <feImage href={rim} width="100%" height="100%" preserveAspectRatio="none" result="rim"/>
        <feDisplacementMap in="scene" in2="rim" scale="14" xChannelSelector="R" yChannelSelector="G"/>
        <feColorMatrix type="saturate" values="1.16"/>
      </filter>
    </svg>
    <span ref={lensRef} className="account-navigation-lens" aria-hidden="true"/>
    {tabs.map(({ id: tab, label, Icon }) => <button type="button" key={tab} aria-current={value === tab ? 'page' : undefined}
      onClick={event => {
        if (!suppressClick.current || event.detail === 0) change(tab);
        suppressClick.current = false;
      }}><Icon size={17} aria-hidden="true"/><span>{label}</span></button>)}
  </nav>;
}
