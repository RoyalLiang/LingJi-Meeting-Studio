import {placeMeetingImages,otherMeetingImages} from '../../../../packages/records/src/minutes-images.mjs';
import {MinutesScreenshots} from './MinutesScreenshots';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { CheckCircle, TreeStructure, UsersThree } from '@phosphor-icons/react';
import { timecode, type Evidence, type MeetingScreenshot, type Minutes, type MinutesItem, type Segment } from '../model';
import { decisionItems, speakerViews, topicTableLayout, speakerLabels } from '../minutes-views';
import { SummaryTables } from './SummaryTables';
import { MinutesVisuals } from './MinutesVisuals';
import './minutes-tree.css';
import { Button, Empty } from './ui';
import { MinuteSpeakers } from './MinuteSpeakers';
import { CitationSources } from './CitationSources';

type TreeCitationRenderer = (refs:Evidence[],row:string)=>ReactNode;
type Props = { openTranscript?: (segment:Segment)=>void; seekSource?: (segment:Segment)=>void; frames?: readonly MeetingScreenshot[]; showHighlights?: boolean; speakerMap?: Map<string,string>; minutes: Minutes; cite?: (evidence: Evidence) => void };
import { minutesKindLabels as kindLabels, minutesStateLabel } from '../../../../packages/records/src/minutes-quality.mjs';
export { MinuteSpeakers } from './MinuteSpeakers';

function Point({ item, speakers, citations, row }: { item: MinutesItem; speakers: Map<string,string>; citations:TreeCitationRenderer; row:string }) {
  const state=minutesStateLabel(item),labels=[state,item.label||(!state&&item.kind&&item.kind!=='fact'?kindLabels[item.kind]:undefined)].filter(Boolean);
  const label=[...new Set(labels)].join(' · ');
  return <div className="branch-point" data-kind={item.kind || 'fact'}><MinuteSpeakers evidence={item.evidence} speakers={speakers}/><p>{label && <strong className="point-label">{label}<span aria-hidden="true"> · </span></strong>}{item.text}</p>{citations(item.evidence,row)}</div>;
}
function Branch({ branch, index, minutes, citations, speakers, frames,cite }: { cite?:Props['cite']; frames:readonly MeetingScreenshot[]; branch: ReturnType<typeof topicTableLayout>['branches'][number]; index: number; minutes: Minutes; citations:TreeCitationRenderer; speakers: Map<string,string> }) {
  const groups = new Map<string, MinutesItem[]>();
  for (const item of branch.items) {
    const key = item.kind || 'fact';
    const group=groups.get(key) || []; group.push(item); groups.set(key,group);
  }
  const visuals = (minutes.visuals || []).filter(visual => branch.id && visual.topicId === branch.id);
  return <section className="minutes-branch" data-tone={index % 4}>
    <h4><span>{branch.title}</span><small>{String(index + 1).padStart(2, '0')}</small></h4>
    <div className="branch-children">{branch.summary && <div className="branch-node branch-summary"><MinuteSpeakers evidence={branch.evidence} speakers={speakers}/><p>{branch.summary}</p>{citations(branch.evidence,`${index}:summary`)}</div>}
      {[...groups].map(([kind,items]) => <div className="branch-node branch-points" key={kind} data-kind={kind}>{items.map((item,point)=><Point key={point} item={item} speakers={speakers} citations={citations} row={`${index}:${kind}:${point}`}/>)}</div>)}
    </div>
    {(frames.length > 0 || visuals.length > 0 || branch.tables.length > 0) && <div className="branch-content"><MinutesScreenshots frames={frames}/><MinutesVisuals cite={cite} visuals={visuals}/>{branch.tables.length > 0 && <SummaryTables cite={cite} minutes={minutes} tables={branch.tables} speakerMap={speakers}/>}</div>}
  </section>;
}
export const MinutesTree=memo(function MinutesTree({ minutes, cite, openTranscript, seekSource, speakerMap, frames, showHighlights = true }: Props) {
  const speakers=useMemo(()=>speakerMap || speakerLabels(minutes.evidenceSnapshot || []),[minutes,speakerMap]);
  const [preview,setPreview]=useState<{row:string;ref:Evidence;snapshot:Minutes['evidenceSnapshot']}|null>(null);
  const snapshot=minutes.evidenceSnapshot;
  const sources=useMemo(()=>new Map((snapshot||[]).map(segment=>[`${segment.id}:${segment.revision}`,segment])),[snapshot]);
  const timestamps=useMemo(()=>new Map([...sources].map(([key,segment])=>[key,segment.startMs])),[sources]);
  const citations:TreeCitationRenderer=(refs,row)=>{
    if(!cite||!refs?.length)return null;
    const active=preview?.row===row&&preview.snapshot===snapshot?preview.ref:null;
    const quote=active?sources.get(`${active.segmentId}:${active.revision}`):undefined;
    return <>
      <CitationSources evidence={refs} timestamps={timestamps} active={openTranscript?active:undefined} cite={ref=>{
        const source=sources.get(`${ref.segmentId}:${ref.revision}`);
        if(!source||!openTranscript){cite(ref);return;}
        if(active?.segmentId===ref.segmentId&&active.revision===ref.revision){setPreview(null);return;}
        setPreview({row,ref,snapshot});
        seekSource?.(source);
      }}/>
      {quote&&active&&<aside className="studio-inline-quote" aria-label="引用原文">
        <blockquote>{quote.text}</blockquote>
        <span>{[quote.speaker,timecode(quote.startMs)].filter(Boolean).join(' · ')}</span>
        <Button variant="ghost" onClick={()=>openTranscript?.(quote)}>逐字稿</Button>
        <Button variant="ghost" onClick={()=>cite(active)}>上下文</Button>
      </aside>}
    </>;
  };
  const branches = useMemo(() => {
    const layout = topicTableLayout(minutes);
    const list = layout.unassigned.length ? [...layout.branches, { title: '补充表格', summary: '', evidence: [], items: [], tables: layout.unassigned }] : layout.branches;
    return list.filter(branch=>Boolean(branch.summary?.trim() || branch.items.length || branch.tables.length || (minutes.visuals||[]).some(visual=>branch.id&&visual.topicId===branch.id)));
  }, [minutes]);
  const {placed,other}=useMemo(()=>placeMeetingImages(minutes,branches,frames || []),[minutes,branches,frames]);
  const unassignedVisuals = useMemo(() => (minutes.visuals || []).filter(visual => !visual.topicId || !branches.some(branch => branch.id === visual.topicId)), [minutes.visuals, branches]);
  return branches.length || minutes.highlights?.length || unassignedVisuals.length || other.length ? <div className="minutes-reading">
    {Boolean(showHighlights && minutes.highlights?.length) && <section className="minutes-highlights" aria-label="重点速览"><h4>重点速览</h4><ul>{minutes.highlights!.map((item, index) => <li key={index}><MinuteSpeakers evidence={item.evidence} speakers={speakers}/><p>{item.text}</p></li>)}</ul></section>}
    <div className="minutes-tree is-compact" aria-label="按主题整理的纪要">{branches.map((branch, index) => <Branch key={branch.id || `${index}:${branch.title}`} branch={branch} index={index} minutes={minutes} cite={cite} citations={citations} speakers={speakers} frames={placed[index]}/>)}</div>
    {other.length>0&&<section className="minutes-section"><h4>{otherMeetingImages}</h4><MinutesScreenshots frames={other}/></section>}
    <MinutesVisuals cite={cite} visuals={unassignedVisuals}/>
  </div> : <Empty icon={<TreeStructure size={28}/>} title="尚无可展示的主题">整理完成后将在这里显示。</Empty>;
});

export const SpeakerMinutes = memo(function SpeakerMinutes({ minutes, cite, speakerMap }: Props) {
  const speakers = useMemo(() => speakerViews(minutes), [minutes]);
  const labels = useMemo(() => speakerMap || speakerLabels(minutes.evidenceSnapshot || []), [minutes.evidenceSnapshot, speakerMap]);
  return speakers.length ? <div className="speaker-summaries">{speakers.map((speaker, index) => <section className="speaker-summary" key={speaker.speakerId || speaker.speaker}><header><span className="avatar">{speaker.speaker.match(/\d+$/)?.[0] || index + 1}</span><h4>{labels.get(`${speaker.evidence[0]?.segmentId}:${speaker.evidence[0]?.revision}`)||speaker.speaker}</h4><small>{speaker.method === 'summary' ? 'AI 发言总结' : '原文摘录'}</small></header>{speaker.method === 'extract' && <p className="fine-print">当前版本未提供发言总结，以下为已确认归属的原文。</p>}<p className="speaker-summary-text">{speaker.summary}</p></section>)}</div>
    : <Empty icon={<UsersThree size={28}/>} title="等待说话人信息">有可靠归属的发言后，再生成发言人总结。</Empty>;
});
export const DecisionMinutes = memo(function DecisionMinutes({ minutes, cite, speakerMap }: Props) {
  const decisions = useMemo(() => decisionItems(minutes), [minutes]);
  const speakers = useMemo(() => speakerMap || speakerLabels(minutes.evidenceSnapshot || []), [minutes.evidenceSnapshot, speakerMap]);
  return decisions.length ? <ol className="decision-list">{decisions.map((decision, index) => <li key={index}><span className="decision-number">{String(index + 1).padStart(2, '0')}</span><div><MinuteSpeakers evidence={decision.evidence} speakers={speakers}/><p>{decision.text}</p></div></li>)}</ol>
    : <Empty icon={<CheckCircle size={28}/>} title="尚无明确决策">提议与待确认事项保留在主题纪要中。</Empty>;
});
