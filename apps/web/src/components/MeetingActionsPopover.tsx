import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { DotsThree } from '@phosphor-icons/react';
import { Button } from './ui';

export function MeetingActionsPopover({ children }: { children: ReactNode }) {
  const triggerId = useId();
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const panel = popup.current;
    const trigger = document.getElementById(triggerId);
    if (!panel || !trigger) return;

    const viewport = window.visualViewport;
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const left = viewport?.offsetLeft || 0;
      const top = viewport?.offsetTop || 0;
      const width = viewport?.width || window.innerWidth;
      const bottom = top + (viewport?.height || window.innerHeight);
      const edge = 8;
      const gap = 6;
      const panelWidth = Math.min(228, width - edge * 2);
      const below = bottom - anchor.bottom - gap - edge;
      const above = anchor.top - top - gap - edge;
      const flip = below < panel.childElementCount * 42 + 12 && above > below;

      Object.assign(panel.style, {
        left: `${Math.max(left + edge, Math.min(anchor.right - panelWidth, left + width - panelWidth - edge))}px`,
        right: 'auto',
        top: flip ? 'auto' : `${anchor.bottom + gap}px`,
        bottom: flip ? `${window.innerHeight - anchor.top + gap}px` : 'auto',
        width: `${panelWidth}px`,
        height: 'auto',
        maxHeight: `${Math.max(0, flip ? above : below)}px`,
      });
    };
    const update = () => { if (panel.matches(':popover-open')) place(); };
    const onToggle = (event: Event) => {
      const state = (event as ToggleEvent).newState;
      setOpen(state === 'open');
    };
    panel.addEventListener('beforetoggle', place);
    panel.addEventListener('toggle', onToggle);
    window.addEventListener('resize', update);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    return () => {
      panel.removeEventListener('beforetoggle', place);
      panel.removeEventListener('toggle', onToggle);
      window.removeEventListener('resize', update);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
    };
  }, [triggerId]);

  return <>
    <Button id={triggerId} className="meeting-icon" aria-label="更多操作" aria-expanded={open} popoverTarget="meeting-more-actions">
      <DotsThree size={20} aria-hidden="true"/>
    </Button>
    <div id="meeting-more-actions" ref={popup} className="meeting-more-actions liquid-material" popover="auto"
      role="group" aria-label="更多会议操作" onClick={event => {
        if ((event.target as Element).closest('button:not(:disabled)')) event.currentTarget.hidePopover();
      }}>{children}</div>
  </>;
}
