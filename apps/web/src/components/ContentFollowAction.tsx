import { useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown } from '@phosphor-icons/react';
import { Button } from './ui';

const followCounts = new WeakMap<HTMLElement, number>();

export function ContentFollowAction({ anchor, visible, resume, label = '回到最新纪要' }: { anchor: RefObject<HTMLElement | null>; visible: boolean; resume: () => void; label?: string }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(anchor.current?.closest('.workspace-body')?.querySelector<HTMLElement>('[data-content-follow-actions]') || null);
  }, [anchor, visible]);
  useEffect(() => {
    if (!visible) return;
    const shell = (host || anchor.current)?.closest<HTMLElement>('.app-shell');
    if (!shell) return;
    followCounts.set(shell, (followCounts.get(shell) || 0) + 1);
    shell.dataset.hasFollowActions = 'true';
    return () => {
      const next = Math.max(0, (followCounts.get(shell) || 1) - 1);
      if (next === 0) { followCounts.delete(shell); delete shell.dataset.hasFollowActions; }
      else followCounts.set(shell, next);
    };
  }, [visible, host, anchor]);
  if (!visible) return null;
  const action = <Button className="minutes-follow" aria-label={label} title={label} onClick={resume}><ArrowDown size={23} weight="bold" aria-hidden="true"/></Button>;
  return host ? createPortal(action, host) : <div className="content-follow-actions">{action}</div>;
}
