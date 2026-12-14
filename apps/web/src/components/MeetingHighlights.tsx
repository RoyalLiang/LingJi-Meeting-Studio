import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { CaretDown, CaretUp, Sparkle, X } from '@phosphor-icons/react';
import type { Job, Minutes } from '../model';
import { Button } from './ui';

type DragOffset = { x: number; y: number };
type DragBounds = { minX: number; maxX: number; minY: number; maxY: number };

function measureDragBounds(card: HTMLElement, current: DragOffset): DragBounds {
  const container = card.closest<HTMLElement>('.workspace-reading-row');
  const bounds = container
    ? container.getBoundingClientRect()
    : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const cardRect = card.getBoundingClientRect();
  const baseLeft = cardRect.left - current.x;
  const baseTop = cardRect.top - current.y;
  const padX = 12;
  let safeTop = 12;
  const workspace = container?.closest<HTMLElement>('.workspace');
  if (workspace && workspace.dataset.inlineHeader !== 'true') {
    for (const el of workspace.querySelectorAll<HTMLElement>('.record-header-host .meeting-glass-topbar, .record-header-host .meeting-controls')) {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.width > 0 && rect.bottom > bounds.top) {
        safeTop = Math.max(safeTop, Math.ceil(rect.bottom - bounds.top + 8));
      }
    }
  }
  const topLimit = bounds.top + safeTop;
  let bottomLimit = bounds.bottom - 12;
  const usage = container?.querySelector<HTMLElement>(':scope > .minutes-usage');
  const usageRect = usage?.getBoundingClientRect();
  if (usageRect && usageRect.height > 0) {
    bottomLimit = Math.min(bottomLimit, Math.floor(usageRect.top - 8));
  }
  const minX = Math.round(bounds.left + padX - baseLeft);
  const maxX = Math.max(minX, Math.round(bounds.right - padX - (baseLeft + cardRect.width)));
  const minY = Math.round(topLimit - baseTop);
  const maxY = Math.max(minY, Math.round(bottomLimit - (baseTop + cardRect.height)));
  return { minX, maxX, minY, maxY };
}

export function MeetingHighlights({ minutes, ended, job, collapsed, toggleCollapsed, close, retry, busy, id }: { minutes: Minutes | null; ended: boolean; job?: Job; collapsed: boolean; toggleCollapsed: () => void; close: () => void; retry: () => void; busy: boolean; id: string }) {
  const waiting = ['queued','running'].includes(job?.status || '');
  const failed = job?.status === 'failed';
  const points = minutes?.highlights?.length ? minutes.highlights : (minutes?.topics || []).filter(topic => topic.summary?.trim()).map(topic => ({ text: topic.summary, evidence: topic.evidence }));
  const questions = minutes?.sections.flatMap(section => section.items.filter(item => item.kind === 'risk' || item.kind === 'question')) || [];
  const headline = minutes?.title?.trim() || minutes?.topics?.map(topic=>topic.title).filter(Boolean).slice(0,3).join(' · ') || '会议重点';
  const lead = failed ? '整理未完成，转录已保留' : minutes ? headline : waiting ? '正在整理会议重点…' : '重点速览';

  const cardRef = useRef<HTMLElement>(null);
  const offsetRef = useRef<DragOffset>({ x: 0, y: 0 });
  const [offset, setOffset] = useState<DragOffset>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    moved: boolean;
  } | null>(null);

  const applyOffset = useCallback((next: DragOffset, commit = true) => {
    offsetRef.current = next;
    const card = cardRef.current;
    if (card) {
      if (next.x === 0 && next.y === 0) {
        card.style.removeProperty('--highlights-x');
        card.style.removeProperty('--highlights-y');
      } else {
        card.style.setProperty('--highlights-x', `${next.x}px`);
        card.style.setProperty('--highlights-y', `${next.y}px`);
      }
    }
    if (commit) setOffset(next);
  }, []);

  const onHeaderPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if ((event.target as HTMLElement | null)?.closest('button, a, input, textarea, [role="button"]')) return;
    const card = cardRef.current;
    if (!card) return;
    const bounds = measureDragBounds(card, offsetRef.current);
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: offsetRef.current.x,
      startY: offsetRef.current.y,
      ...bounds,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onHeaderPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startClientX;
    const dy = event.clientY - active.startClientY;
    if (!active.moved && Math.hypot(dx, dy) < 3) return;
    const nx = Math.min(active.maxX, Math.max(active.minX, Math.round(active.startX + dx)));
    const ny = Math.min(active.maxY, Math.max(active.minY, Math.round(active.startY + dy)));
    if (!active.moved) {
      window.getSelection?.()?.removeAllRanges();
      active.moved = true;
      applyOffset({ x: nx, y: ny }, true);
      setDragging(true);
    } else {
      applyOffset({ x: nx, y: ny }, false);
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (active.moved) {
      applyOffset(offsetRef.current, true);
      setDragging(false);
    }
  };

  const onHeaderDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement | null)?.closest('button, a, input, textarea, [role="button"]')) return;
    applyOffset({ x: 0, y: 0 }, true);
  };

  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
      return;
    }
    if (!event.altKey) return;
    if (event.key === '0') {
      event.preventDefault();
      applyOffset({ x: 0, y: 0 }, true);
      return;
    }
    const step = event.shiftKey ? 64 : 24;
    const delta =
      event.key === 'ArrowLeft' ? { x: -step, y: 0 }
      : event.key === 'ArrowRight' ? { x: step, y: 0 }
      : event.key === 'ArrowUp' ? { x: 0, y: -step }
      : event.key === 'ArrowDown' ? { x: 0, y: step }
      : null;
    if (!delta) return;
    const card = cardRef.current;
    if (!card) return;
    event.preventDefault();
    const bounds = measureDragBounds(card, offsetRef.current);
    const nx = Math.min(bounds.maxX, Math.max(bounds.minX, offsetRef.current.x + delta.x));
    const ny = Math.min(bounds.maxY, Math.max(bounds.minY, offsetRef.current.y + delta.y));
    applyOffset({ x: nx, y: ny }, true);
  };

  useEffect(() => {
    applyOffset({ x: 0, y: 0 }, true);
  }, [applyOffset, id]);

  const clampCurrentOffset = useCallback(() => {
    if (typeof window === 'undefined') return;
    const current = offsetRef.current;
    if (current.x === 0 && current.y === 0) return;
    const card = cardRef.current;
    if (!card) return;
    const bounds = measureDragBounds(card, current);
    const nx = Math.min(bounds.maxX, Math.max(bounds.minX, current.x));
    const ny = Math.min(bounds.maxY, Math.max(bounds.minY, current.y));
    if (nx !== current.x || ny !== current.y) applyOffset({ x: nx, y: ny }, true);
  }, [applyOffset]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const raf = requestAnimationFrame(clampCurrentOffset);
    return () => cancelAnimationFrame(raf);
  }, [clampCurrentOffset, collapsed]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', clampCurrentOffset);
    const row = cardRef.current?.closest<HTMLElement>('.workspace-reading-row');
    const observer = row && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(clampCurrentOffset) : null;
    if (row && observer) observer.observe(row);
    return () => {
      window.removeEventListener('resize', clampCurrentOffset);
      observer?.disconnect();
    };
  }, [clampCurrentOffset]);

  const moved = offset.x !== 0 || offset.y !== 0;

  return <aside
    ref={cardRef}
    id={id}
    className={`meeting-highlights${collapsed ? ' is-collapsed' : ''}${dragging ? ' is-dragging' : ''}`}
    data-floating="true"
    data-draggable="true"
    data-dragging={dragging ? 'true' : undefined}
    data-moved={moved ? 'true' : undefined}
    style={moved ? ({ '--highlights-x': `${offset.x}px`, '--highlights-y': `${offset.y}px` } as CSSProperties) : undefined}
    aria-label="会议重点"
    onKeyDown={onCardKeyDown}
  >
    <header
      onPointerDown={onHeaderPointerDown}
      onPointerMove={onHeaderPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      onDoubleClick={onHeaderDoubleClick}
    ><div className="meeting-highlights-heading"><Sparkle size={20}/><h3>重点速览</h3>{((!ended && !collapsed) || waiting) && <span className="meeting-highlights-draft" role={waiting ? 'status' : undefined}>{waiting && ended ? '后台整理中' : '会中草稿'}</span>}{collapsed && <p className="meeting-highlights-inline-lead">{lead}</p>}</div><div className="meeting-highlights-tools"><Button type="button" variant="ghost" aria-label={collapsed ? '展开重点内容' : '收起为一行'} title={collapsed ? '展开重点内容' : '收起为一行'} aria-expanded={!collapsed} aria-controls={`${id}-content`} onClick={toggleCollapsed}>{collapsed ? <CaretDown size={17}/> : <CaretUp size={17}/>}</Button><Button type="button" variant="ghost" aria-label="收起会议重点" title="收起会议重点" onClick={close}><X size={17}/></Button></div></header>
    {!collapsed && <div id={`${id}-content`} className="meeting-highlights-content">

      {!minutes&&waiting&&<p className="meeting-highlights-state" role="status">{ended?'正在整理最终重点…':'正在整理会中重点…'}</p>}
      {!minutes ? !waiting && (failed ? <p className="meeting-highlights-state muted">尚无最终重点，可继续查看已保存的转录。</p> : <div className="meeting-highlights-state"><p>{ended ? '尚未生成最终纪要。' : '有纪要后，这里会显示会议重点。'}</p>{ended && <Button disabled={busy} onClick={retry}>整理会议重点</Button>}</div>) : <div className="meeting-highlights-grid">
        <section className="meeting-highlights-summary"><h4 className="sr-only">关键结论</h4>{points.length ? <><p className="meeting-highlights-lead">{headline}</p><ul>{points.map((point,index)=><li key={index}>{point.text}</li>)}</ul></> : <p className="muted">本版纪要尚未提供重点。</p>}</section>
        {questions.length > 0 && <section className="meeting-highlights-questions"><h4>待核实</h4><ul>{questions.map((item,index)=><li key={index}>{item.text}</li>)}</ul></section>}
      </div>}

    </div>}
  </aside>;
}
