import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpenText } from '@phosphor-icons/react';
import { api, messageOf } from '../api';
import { timecode, type RecordDetail } from '../model';
import { Button } from './ui';
import { Toast } from './Toast';

type Candidate = { segmentId: string; revision: number; start: number; original: string; replacement: string; method: string; reason?: string; source?: string };
type Review = { candidates: Candidate[]; fingerprint: string; reviewedSegments: number; totalSegments: number; phoneticReview?: { available: boolean; reviewedSegments: number; totalSegments: number; limited?: boolean }; modelReview?: { requested: boolean; reviewedSegments: number; totalSegments: number } };
export function CorrectionSuggestions({ record, changed, active: visible = true }: { record: RecordDetail; changed: () => void; active?:boolean }) {
  const [review, setReview] = useState<Review | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const pending = useRef(false), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function check(model: boolean) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setMessage('');
    try { const result = await api<Review>(`/records/${record.id}/corrections${model ? '/model' : ''}`, model ? 'POST' : 'GET'); if (active.current) setReview(result); }
    catch (e) { if (active.current) setMessage(messageOf(e)); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  async function accept(candidate: Candidate, changes?: Candidate[]) {
    if (!review || pending.current) return;
    pending.current = true; setBusy(true); setMessage('');
    try {
      const result = await api<RecordDetail>(`/records/${record.id}/corrections`, 'POST', {...candidate,changes,fingerprint:review.fingerprint});
      if (active.current) {
        const segment = result.segments.find(s => s.id === candidate.segmentId)!, applied = changes || [candidate];
        setReview(current => current ? {...current,candidates:current.candidates.flatMap(c => {
          if (c.segmentId !== candidate.segmentId) return [c];
          if (applied.some(a => c.start < a.start+a.original.length && a.start < c.start+c.original.length)) return [];
          const start = c.start+applied.filter(a => a.start < c.start).reduce((n,a) => n+a.replacement.length-a.original.length,0);
          return segment.text.slice(start,start+c.original.length) === c.original ? [{...c,start,revision:segment.revision}] : [];
        })} : current); changed();
      }
    } catch (e) { if (active.current) setMessage(messageOf(e)); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  const needsIndex = visible && Boolean(review?.candidates.length);
  const segments = useMemo(() => {
    const index = new Map<string, RecordDetail['segments'][number]>();
    if (needsIndex) for (const segment of record.segments) index.set(segment.id, segment);
    return index;
  }, [record.segments, needsIndex]);
  const {groups, candidates} = useMemo(() => {
    const groups = new Map<string,Candidate[]>();
    const candidates = review?.candidates.filter(c => {
      const s = segments.get(c.segmentId);
      if (!s || s.revision !== c.revision || (s.edited && s.correction?.revision !== s.revision)) return false;
      const group = groups.get(c.segmentId) || [];
      group.push(c); groups.set(c.segmentId, group);
      return true;
    }) || [];
    for (const group of groups.values()) group.sort((a,b) => a.start-b.start);
    return {groups, candidates};
  }, [review, segments]);
  if (!visible) return null;
  return <section className="correction-review" aria-label="词表辅助纠错"><div className="actions"><span className="correction-review-icon" aria-hidden="true"><BookOpenText size={16}/></span><Button disabled={busy} onClick={() => void check(false)}>检查词表纠错</Button><Button variant="ghost" className="correction-model-check" disabled={busy} onClick={() => void check(true)}>使用模型检查（发送原文与词表）</Button><span className="correction-status" role="status">{busy ? '正在检查…' : ''}</span></div>
    <Toast message={message} error={Boolean(message)} dismiss={()=>setMessage('')}/>
    {review && !candidates.length && <p role="status">没有待确认候选。可在设置中补充词语、名称和误识别写法。</p>}
    {review && review.totalSegments > review.reviewedSegments && <p>别名检查覆盖最近 {review.reviewedSegments} 段，共 {review.totalSegments} 段。</p>}
    {review?.phoneticReview && <p>{review.phoneticReview.available ? `普通话同音检查：完整核对 ${review.phoneticReview.reviewedSegments} 段，共 ${review.phoneticReview.totalSegments} 段。${review.phoneticReview.limited ? '本次范围有限，其余内容请分段核对。' : ''}` : '同音词库暂不可用，原始转录与别名检查仍可使用。'}</p>}
    {review?.modelReview?.requested && <p>模型检查 {review.modelReview.reviewedSegments} 段，共 {review.modelReview.totalSegments} 段。</p>}
    {candidates.map((candidate,index) => {
      const segment = segments.get(candidate.segmentId)!;
      const group = groups.get(candidate.segmentId)!;
      const canGroup = group.length > 1 && group[0] === candidate && group.every((c,i) => !i || c.start >= group[i-1].start+group[i-1].original.length);
      return <article className="correction-candidate" key={`${candidate.segmentId}:${candidate.start}:${candidate.replacement}`}><div><span className="muted">{timecode(segment.startMs)} · {candidate.method === 'model' ? '模型候选' : candidate.method === 'phonetic' ? '同音候选 · 需核对' : '词表候选'}</span><p>{segment.text.slice(Math.max(0,candidate.start-24),candidate.start)}<del>{candidate.original}</del> → <strong>{candidate.replacement}</strong>{segment.text.slice(candidate.start+candidate.original.length,candidate.start+candidate.original.length+24)}</p>{candidate.reason && <p className="muted">{candidate.reason}{candidate.source === 'common' ? ' · 通用场景词' : ' · 本场词表'}</p>}</div><div className="actions">{canGroup && <Button disabled={busy} onClick={() => void accept(candidate,group)}>确认本段全部 {group.length} 处</Button>}<Button disabled={busy} onClick={() => void accept(candidate)}>确认替换</Button><Button variant="ghost" disabled={busy} onClick={() => setReview(current => current ? {...current,candidates:current.candidates.filter(c => c !== candidate)} : current)} aria-label={`忽略候选 ${index+1}`}>忽略</Button></div></article>;
    })}
  </section>;
}
