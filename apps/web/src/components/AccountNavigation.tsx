import { useEffect, useId, useRef, type CSSProperties, type PointerEvent } from 'react';
import { Desktop, HardDrive, SquaresFour } from '@phosphor-icons/react';
import './AccountNavigation.css';

const tabs = [
  { id: 'overview', label: '概览', Icon: SquaresFour },
  { id: 'devices', label: '设备', Icon: Desktop },
  { id: 'storage', label: '存储', Icon: HardDrive },
] as const;

export type AccountTab = typeof tabs[number]['id'];

function rimMap(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width / 2);
  canvas.height = Math.ceil(height / 2);
  const context = canvas.getContext('2d');
  if (!context) return;
  const image = context.createImageData(canvas.width, canvas.height);
  const radius = height / 2;
  for (let y = 0; y < canvas.height; y++) {
    const dy = (y + .5) * height / canvas.height - radius;
    for (let x = 0; x < canvas.width; x++) {
      const px = (x + .5) * width / canvas.width - width / 2;
      const dx = Math.sign(px) * Math.max(0, Math.abs(px) - width / 2 + radius);
      const distance = Math.hypot(dx, dy);
      const depth = radius - distance;
      // Bend the background at the rim while leaving the center behind the labels undistorted.
      const strength = distance && depth > -1 && depth < 11 ? 125 * Math.sin(Math.PI * (depth + 1) / 12) ** 1.4 / distance : 0;
      const index = (y * canvas.width + x) * 4;
      image.data[index] = 128 - dx * strength;
      image.data[index + 1] = 128 - dy * strength;
      image.data[index + 2] = 128;
      image.data[index + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

export function AccountNavigation({ value, change }: { value: AccountTab; change: (tab: AccountTab) => void }) {
  const id = useId();
  const bar = useRef<HTMLElement>(null);
  const map = useRef<SVGFEImageElement>(null);
  const bounds = useRef({ left: 0, width: 0 });
  const highlightFrame = useRef<number | null>(null);
  const pendingHighlight = useRef<string | null>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; index: number; active: boolean } | undefined>(undefined);
  const suppressClick = useRef(false);
  const index = tabs.findIndex(tab => tab.id === value);

  useEffect(() => {
    const element = bar.current;
    const image = map.current;
    if (!element) return;
    const measureBounds = () => {
      const rect = element.getBoundingClientRect();
      bounds.current = { left: rect.left, width: rect.width };
    };
    const updateOptics = () => {
      measureBounds();
      const allowOptics = document.documentElement.dataset.glassTier === 'full' &&
        CSS.supports('backdrop-filter', 'url("#account-optics")');
      if (!image || !allowOptics) {
        element.style.removeProperty('--account-nav-filter');
        return;
      }
      const { offsetWidth: width, offsetHeight: height } = element;
      if (!width || !height || (image.getAttribute('width') === String(width) && image.getAttribute('height') === String(height))) {
        if (width && height && image.getAttribute('href')) element.style.setProperty('--account-nav-filter', `url("#${id}")`);
        return;
      }
      const texture = rimMap(width, height);
      if (!texture) return;
      image.setAttribute('width', String(width));
      image.setAttribute('height', String(height));
      image.setAttribute('href', texture);
      element.style.setProperty('--account-nav-filter', `url("#${id}")`);
    };
    const observer = new ResizeObserver(updateOptics);
    observer.observe(element);
    document.addEventListener('lingji:glass-tier', updateOptics);
    updateOptics();
    return () => {
      observer.disconnect();
      document.removeEventListener('lingji:glass-tier', updateOptics);
      if (highlightFrame.current !== null) cancelAnimationFrame(highlightFrame.current);
    };
  }, [id]);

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

  return <nav ref={bar} className="account-navigation" aria-label="个人中心分类"
    style={{ '--account-nav-index': index } as CSSProperties}
    onPointerEnter={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      bounds.current = { left: rect.left, width: rect.width };
    }}
    onPointerDown={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      bounds.current = { left: rect.left, width: rect.width };
      if (!event.isPrimary || event.button !== 0 || !(event.target as Element).closest('button')) return;
      suppressClick.current = false;
      drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, index, active: false };
    }}
    onPointerMove={event => {
      const element = event.currentTarget;
      const { left, width } = bounds.current;
      if (width > 0) {
        pendingHighlight.current = `${Math.min(100, Math.max(0, 100 * (event.clientX - left) / width)).toFixed(1)}%`;
        if (highlightFrame.current === null) {
          highlightFrame.current = requestAnimationFrame(() => {
            highlightFrame.current = null;
            if (bar.current && pendingHighlight.current !== null) {
              bar.current.style.setProperty('--account-nav-highlight', pendingHighlight.current);
            }
          });
        }
      }
      const point = drag.current;
      if (!point || event.pointerId !== point.pointer) return;
      const dx = event.clientX - point.x;
      if (!point.active && Math.abs(dx) < Math.max(7, Math.abs(event.clientY - point.y))) return;
      if (!point.active) {
        element.setPointerCapture(event.pointerId);
        element.dataset.dragging = 'true';
        point.active = true;
      }
      const trackWidth = Math.max(1, width - 8);
      const raw = index + dx * tabs.length / trackWidth;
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
        <feImage ref={map} width="1" height="1" preserveAspectRatio="none" result="rim"/>
        <feDisplacementMap in="scene" in2="rim" scale="20" xChannelSelector="R" yChannelSelector="G"/>
        <feColorMatrix type="saturate" values="1.24"/>
      </filter>
    </svg>
    <span className="account-navigation-lens" aria-hidden="true"/>
    {tabs.map(({ id: tab, label, Icon }) => <button type="button" key={tab} aria-current={value === tab ? 'page' : undefined}
      onClick={event => {
        if (!suppressClick.current || event.detail === 0) change(tab);
        suppressClick.current = false;
      }}><Icon size={17} aria-hidden="true"/><span>{label}</span></button>)}
  </nav>;
}
