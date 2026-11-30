import { useEffect, useId, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { ArrowLeft, X } from '@phosphor-icons/react';
import { createSpringDriver, createVelocityTracker, rubberBand, type SpringDriver } from '../fluid-physics';

export function MobileSheet({ title, close, children, showClose = true, closeDisabled = false, placement = 'bottom', back = false }: {
  title: string; close: () => void; children: ReactNode; showClose?: boolean; closeDisabled?: boolean; placement?: 'bottom' | 'center'; back?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const heading = useId();
  const drag = useRef<{ pointer: number; startY: number; height: number; offset: number; active: boolean } | undefined>(undefined);
  const velocity = useRef(createVelocityTracker(100));
  const springRef = useRef<SpringDriver | null>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  const dragHeight = useRef(360);

  useEffect(() => {
    const syncSheetProgress = (offset: number) => {
      const rootStyle = document.documentElement.style;
      if (placement !== 'bottom' || document.documentElement.dataset.glassTier === 'opaque') {
        rootStyle.removeProperty('--lg-sheet-progress');
        return;
      }
      const progress = Math.max(0, Math.min(1, 1 - Math.max(0, offset) / Math.max(120, dragHeight.current)));
      if (offset === 0) rootStyle.removeProperty('--lg-sheet-progress');
      else rootStyle.setProperty('--lg-sheet-progress', progress.toFixed(3));
    };
    const driver = createSpringDriver({
      initial: 0,
      stiffness: 300,
      damping: 30,
      onUpdate: offset => {
        const sheet = dialog.current;
        if (!sheet) return;
        sheet.style.transform = offset === 0 ? '' : `translate3d(0, ${offset.toFixed(1)}px, 0)`;
        syncSheetProgress(offset);
      },
    });
    springRef.current = driver;
    return () => {
      driver.cancel();
      springRef.current = null;
      document.documentElement.style.removeProperty('--lg-sheet-progress');
    };
  }, [placement]);

  useLayoutEffect(() => {
    const sheet = dialog.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheet.showModal();
    const initial = sheet.querySelector<HTMLElement>('[data-autofocus]:not(:disabled), [autofocus]:not(:disabled)') ?? titleRef.current;
    initial?.focus({ preventScroll: true });
    document.dispatchEvent(new Event('meeting:chrome'));
    return () => {
      sheet.close();
      if (opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
      document.dispatchEvent(new Event('meeting:chrome'));
    };
  }, []);

  function endDrag(event: PointerEvent<HTMLDialogElement>) {
    const point = drag.current;
    if (!point || point.pointer !== event.pointerId) return;
    drag.current = undefined;
    delete event.currentTarget.dataset.dragging;
    if (!point.active) return;
    const velPxPerMs = velocity.current.get();
    const shouldDismiss = event.type === 'pointerup' && (point.offset > point.height * 0.32 || (point.offset > 24 && velPxPerMs > 0.55));
    if (shouldDismiss) {
      closeRef.current();
    } else {
      springRef.current?.to(0, velPxPerMs * 400);
    }
  }

  const draggable = placement === 'bottom' && !closeDisabled;

  return <dialog ref={dialog} className="mobile-source-sheet" data-placement={placement} aria-labelledby={heading}
    onPointerDown={event => {
      if (!draggable || !event.isPrimary || event.button !== 0) return;
      const target = event.target as HTMLElement;
      if (target.closest('button, input, textarea, select, a')) return;
      const inBody = Boolean(bodyRef.current?.contains(target));
      if (inBody && (bodyRef.current?.scrollTop ?? 0) > 2) return;
      velocity.current.reset();
      const sheetHeight = Math.max(120, event.currentTarget.getBoundingClientRect().height);
      dragHeight.current = sheetHeight;
      drag.current = {
        pointer: event.pointerId,
        startY: event.clientY,
        height: sheetHeight,
        offset: springRef.current?.value() ?? 0,
        active: false,
      };
    }}
    onPointerMove={event => {
      const point = drag.current;
      if (!point || event.pointerId !== point.pointer) return;
      const dy = event.clientY - point.startY;
      if (!point.active) {
        if (dy < 8) return;
        point.active = true;
        event.currentTarget.dataset.dragging = 'true';
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      const next = rubberBand(dy, 0, point.height, 26);
      point.offset = next;
      velocity.current.push(next);
      springRef.current?.jump(next);
    }}
    onPointerUp={endDrag}
    onPointerCancel={endDrag}
    onCancel={event => {
      event.preventDefault();
      event.stopPropagation();
      if (!closeDisabled) close();
    }}
    onClick={event => {
      if (closeDisabled || event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientY < bounds.top || event.clientY > bounds.bottom || event.clientX < bounds.left || event.clientX > bounds.right) close();
    }}>
    {placement === 'bottom' && <span className="mobile-sheet-grabber" aria-hidden="true"/>}
    <header className="mobile-sheet-heading" data-back={back || undefined}>
      <h2 id={heading} ref={titleRef} tabIndex={-1}>{title}</h2>
      {showClose && <button type="button" className="mobile-sheet-close" aria-label={back ? '返回' : '关闭'} disabled={closeDisabled} onClick={close}>{back ? <ArrowLeft size={18}/> : <X size={18}/> }</button>}
    </header>
    <div ref={bodyRef} className="mobile-sheet-body">{children}</div>
  </dialog>;
}
