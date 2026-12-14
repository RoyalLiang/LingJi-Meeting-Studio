import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Segment } from '../model';
import { segmentRange } from '../virtual-segments';

export function VirtualSegments({ segments, children, className = '', selector = '[aria-label="会议内容滚动区"]', pinned = '', highlighted = '', resetKey = '', active = true }: {
  segments: Segment[]; children: (segment: Segment, index: number) => ReactNode; className?: string;
  selector?: string; pinned?: string; highlighted?: string; resetKey?: string; active?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null), [margin, setMargin] = useState(0);
  const pinnedIndex = pinned ? segments.findIndex(segment => segment.id === pinned) : -1;
  const getScrollElement = useCallback(() => root.current?.closest<HTMLElement>(selector) || null, [selector]);
  const getItemKey = useCallback((index: number) => segments[index].id, [segments]);
  const rangeExtractor = useCallback((range: {startIndex: number; endIndex: number; count: number}) =>
    segmentRange(range.startIndex, range.endIndex, range.count, pinnedIndex), [pinnedIndex]);
  const virtualizer = useVirtualizer({
    enabled: active, useFlushSync: false,
    count: segments.length, initialRect: {width:0,height:800}, getScrollElement,
    estimateSize: () => 160, getItemKey, scrollMargin: margin,
    rangeExtractor,
    anchorTo: 'end', followOnAppend: false,
  });
  const measureRow = useCallback((element: HTMLDivElement | null) => {
    if (!element || element.getClientRects().length) virtualizer.measureElement(element);
  }, [virtualizer]);
  useLayoutEffect(() => {
    if (!active) return;
    const element=root.current,container=element?.closest<HTMLElement>(selector);
    if(!element||!container)return;
    let frame=0;
    const measure=()=>{const next=container.scrollTop+element.getBoundingClientRect().top-container.getBoundingClientRect().top-container.clientTop;setMargin(previous=>Math.abs(next-previous)>0.5?next:previous);};
    const schedule=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(measure);};
    const resize=new ResizeObserver(schedule);
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
      if (node === container) { resize.observe(container); break; }
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) resize.observe(sibling);
    }
    measure();
    return()=>{cancelAnimationFrame(frame);resize.disconnect();};
  },[active,selector,resetKey]);
  const lastHighlight = useRef('');
  useLayoutEffect(() => {
    if (!active || !highlighted) { lastHighlight.current = ''; return; }
    const target = highlighted + ':' + margin;
    if (lastHighlight.current === target) return;
    const index = segments.findIndex(segment => segment.id === highlighted);
    if (index >= 0) { lastHighlight.current = target; virtualizer.scrollToIndex(index, { align: 'center', behavior: 'auto' }); }
  },[active,highlighted,margin,segments,virtualizer]);
  const previousReset = useRef(resetKey);
  useLayoutEffect(() => {
    if (active && previousReset.current !== resetKey) { previousReset.current = resetKey; if (!highlighted && segments.length) virtualizer.scrollToIndex(0, { align: 'start' }); }
  }, [active, highlighted, resetKey, virtualizer, segments.length]);
  return <div ref={root} className={`virtual-segments ${className}`} role="list" style={{ height: virtualizer.getTotalSize() }}>
    {virtualizer.getVirtualItems().map(item => <div key={item.key} data-index={item.index} data-segment-key={segments[item.index].id} ref={active ? measureRow : undefined} role="listitem" aria-posinset={item.index+1} aria-setsize={segments.length} className="virtual-segment-row" style={{ transform: `translateY(${item.start - margin}px)` }}>{children(segments[item.index], item.index)}</div>)}
  </div>;
}
