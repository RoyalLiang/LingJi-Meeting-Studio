import {placeMeetingImages,otherMeetingImages} from '../../../../packages/records/src/minutes-images.mjs';
import {MinutesScreenshots,useMinutesScreenshots} from './MinutesScreenshots';
import { createPortal } from 'react-dom';
import { MeetingHighlights } from './MeetingHighlights';
import { SummaryTables } from './SummaryTables';
import { manualMinutesContent, minutesActionText } from '../../../../packages/records/src/minutes-quality.mjs';
import { SummaryCharts } from './SummaryCharts';
import { useContentFollow } from './useContentFollow';
import { ContentFollowAction } from './ContentFollowAction';
import { currentMinutesJob, speakerLabels } from '../minutes-views';
import { MinutesUsage } from './MinutesUsage';
import { TopicMap } from './TopicMap';
import { MinutesTree, SpeakerMinutes, DecisionMinutes, MinuteSpeakers } from './MinutesViews';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowClockwise, Check, Sparkle, PencilSimple, ArrowsOutSimple, ArrowsInSimple } from '@phosphor-icons/react';
import type { Evidence, MeetingScreenshot, Minutes as MinutesModel, RecordDetail, Segment } from '../model';
import { api, ApiError, messageOf } from '../api';
import { Select } from './Select';
import { Button, CloseButton, Empty, Status, Modal } from './ui';
import { FeedbackNotice } from './FeedbackNotice';
import './Minutes.css';

export function updateMinutesDraftItem(draft:MinutesModel|null,sectionIndex:number,itemIndex:number,text:string):MinutesModel|null {
  const section=draft?.sections[sectionIndex],item=section?.items[itemIndex];
  if(!draft || !section || !item || item.text===text)return draft;
  const items=section.items.slice();items[itemIndex]={...item,text};
  const sections=draft.sections.slice();sections[sectionIndex]={...section,items};
  return {...draft,sections};
}
function readingDocument(minutes: MinutesModel) {
  const positions:{section:MinutesModel['sections'][number]; index:number}[]=[];
  const content=manualMinutesContent(minutes,(section,index)=>positions.push({section,index}));
  return {content,positions};
}
const MinutesDocumentSection=memo(function MinutesDocumentSection({section,sectionIndex,editable,speakers,cite,change,frames}:{frames?:readonly MeetingScreenshot[];section:MinutesModel['sections'][number];sectionIndex:number;editable:boolean;speakers:Map<string,string>;cite:(ref:Evidence)=>void;change:(sectionIndex:number,itemIndex:number,text:string)=>void}){
  return <section className="minutes-section"><h4>{section.heading}</h4>{section.items.map((item,itemIndex)=><div className="minute-item" key={itemIndex}>
    <MinuteSpeakers evidence={item.evidence} speakers={speakers}/>{editable ? <textarea aria-label={`${section.heading}第 ${itemIndex + 1} 项`} value={item.text} onChange={event=>change(sectionIndex,itemIndex,event.target.value)}/> : <p>{item.text}</p>}
  </div>)}{frames?.length ? <MinutesScreenshots frames={frames}/> : null}</section>;
});

const minutesViews = [{id:'ai',label:'树视图'},{id:'tables',label:'表格与图表'},{id:'speakers',label:'发言人总结'},{id:'decisions',label:'关键决策'},{id:'document',label:'正文'}];
const minutesViewOptions = minutesViews.map(({id,label})=>({value:id,label}));

export function MinutesPanel({ contextVisible = false, viewTarget, openTranscript, seekSource, record, busy, onClose, generate, edit, cite, automate, historyActionsRef, focusTarget, visible = true, focusSuspended = false, inline = false, modelReady = false, realtimeMode = false, audioOnly = false, settingsOpen = false, closeSettings = () => {} }: { contextVisible?:boolean; viewTarget?:HTMLElement|null; openTranscript?:(segment:Segment)=>void; seekSource?:(segment:Segment)=>void; record: RecordDetail; busy: boolean; inline?: boolean; focusTarget?: HTMLElement | null; focusSuspended?: boolean; visible?: boolean; historyActionsRef?:(node:HTMLDivElement|null)=>void; modelReady?: boolean; realtimeMode?: boolean; audioOnly?: boolean; settingsOpen?: boolean; closeSettings?: () => void; onClose: () => void;
  automate: (enabled: boolean, intervalSeconds: number) => Promise<void>;
  generate: (template: string, mode: string) => Promise<void>; edit: (minutes: MinutesModel) => Promise<boolean>; cite: (evidence: Evidence, snapshot?: Segment[], transcriptRevision?: number) => void }) {
  const panel = useRef<HTMLElement>(null);
  const [mobile,setMobile] = useState(() => matchMedia('(max-width: 1100px)').matches);
  useEffect(() => { const media=matchMedia('(max-width: 1100px)'); const change=()=>setMobile(media.matches); media.addEventListener('change',change); return()=>media.removeEventListener('change',change); }, []);
  useEffect(() => {
    if (!mobile || inline) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const children = Array.from(document.querySelectorAll<HTMLElement>('.workspace > :not(.minutes-panel), .sidebar')).filter(element => !element.inert && !element.contains(panel.current));
    children.forEach(element => { element.inert = true; });
    panel.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const focusable = Array.from(panel.current?.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]') || []).filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', trap);
    return () => { children.forEach(element => { element.inert = false; }); document.removeEventListener('keydown', trap); if (opener?.isConnected) opener.focus({preventScroll:true}); };
  }, [mobile,inline]);
  const [mode,setMode] = useState(record.autoMinutes?.enabled || modelReady ? 'model' : 'extractive');
  const [template, setTemplate] = useState('meeting'), [draft, setDraft] = useState<MinutesModel | null>(null);
  const draftPositions=useRef<ReturnType<typeof readingDocument>['positions']>([]);
  const [draftSpeakers,setDraftSpeakers]=useState<Map<string,string>|null>(null);
  const changeDraftItem=useCallback((sectionIndex:number,itemIndex:number,text:string)=>setDraft(current=>updateMinutesDraftItem(current,sectionIndex,itemIndex,text)),[]);
  const [historical, setHistorical] = useState<MinutesModel | null>(null), [historyError, setHistoryError] = useState('');
  const [view,setView] = useState('ai');
  const [expanded,setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded || inline) return;
    const workspace = panel.current?.closest<HTMLElement>('.workspace');
    if (!workspace) return;
    workspace.dataset.minutesExpanded = 'true';
    return () => { delete workspace.dataset.minutesExpanded; };
  }, [expanded, inline]);
  const [previewOpen,setPreviewOpen] = useState(false);
  const ended = record.capture === 'sealed' || record.capture === 'completed';
  const [focusCollapsed,setFocusCollapsed] = useState(record.capture==='completed');
  const [focusOpen,setFocusOpen] = useState(contextVisible?false:ended), focusTrigger = useRef<HTMLButtonElement>(null);
  const wasEnded=useRef(ended);
  useEffect(() => { if(!contextVisible||ended&&!wasEnded.current)setFocusOpen(ended);wasEnded.current=ended;setFocusCollapsed(record.capture==='completed'); }, [record.id, ended, contextVisible]);
  const openFocus = () => {
    setFocusCollapsed(false);
    setFocusOpen(true);
    requestAnimationFrame(() => document.getElementById(`meeting-highlights-${record.id}`)?.querySelector<HTMLButtonElement>('[aria-label="收起会议重点"]')?.focus({ preventScroll: true }));
  };
  const closeFocus = () => { setFocusOpen(false); requestAnimationFrame(()=>focusTrigger.current?.focus({preventScroll:true})); };
  const submitting = useRef(false);
  const [generating,setGenerating] = useState(false);
  async function regenerate() {
    if (submitting.current) return;
    submitting.current = true; setGenerating(true);
    try { await generate(template,mode); } finally { submitting.current = false; setGenerating(false); }
  }
  const job = currentMinutesJob(record), running = ['queued', 'running'].includes(job?.status || ''); const complete = record.minutes?.edited ? record.minutes : record.capture === 'completed' ? record.minutes || record.liveMinutes : record.liveMinutes || record.minutes;
  const partial = !complete && running && job?.scope === 'live' ? job.partialMinutes : null;
  const previousPartial=useRef<{minutes:MinutesModel;notesRevision:number;template?:string;generation?:number}|null>(null);
  if(partial&&job)previousPartial.current={minutes:partial,notesRevision:job.notesRevision??record.notesRevision,template:job.template,generation:job.generation};
  const previous=previousPartial.current;
  const retained=running&&previous&&previous.minutes.transcriptRevision===record.transcriptRevision&&previous.notesRevision===record.notesRevision&&previous.notesRevision===(job?.notesRevision??record.notesRevision)&&previous.template===job?.template&&previous.generation===job?.generation?previous.minutes:null;
  const minutes = historical || complete || partial || retained;
  const incomplete=Boolean(partial||retained);
  const snapshot=minutes?.evidenceSnapshot,revision=minutes?.transcriptRevision;
  const citeMinutes=useCallback((ref:Evidence)=>cite(ref,snapshot,revision),[cite,snapshot,revision]);
  const documentSnapshot=draft?.evidenceSnapshot ?? snapshot,documentRevision=draft?.transcriptRevision ?? revision;
  const citeDocument=useCallback((ref:Evidence)=>cite(ref,documentSnapshot,documentRevision),[cite,documentSnapshot,documentRevision]);
  const speakers=useMemo(()=>minutes ? speakerLabels(minutes.evidenceSnapshot || [], record.speakers, record.segments) : new Map<string,string>(),[minutes,record.speakers,record.segments]);
  const documentSpeakers=draft && draftSpeakers ? draftSpeakers : speakers;
  const showPreview = previewOpen && running && !minutes && !historical && !draft && !record.minutes?.edited && view === 'ai';
  const formal = minutes === record.minutes && Boolean(minutes); const runtime = running ? job?.runtime : minutes?.runtime;
  const active = visible && inline && (record.capture === 'recording' || running);
  const follow = useContentFollow(`${minutes?.transcriptRevision}:${minutes?.revision}:${partial ? job?.progress?.completed : ""}:${JSON.stringify(showPreview ? job?.preview || [] : [])}`, Boolean(!visible || historical || draft || settingsOpen || view !== 'ai'), '[aria-label="会议内容滚动区"]', active, `minutes-reading:${record.id}`);
  const readDocument=useMemo(()=>minutes&&view==='document'?readingDocument({...minutes,sections:minutes.sections.map(section=>({...section,items:section.items.filter(item=>item.label!=='过程记录')})).filter(section=>section.items.length)}):null,[minutes,view]);
  const wantsImages=view==='ai'||view==='document';
  const {frames,unavailable}=useMinutesScreenshots(record.id,wantsImages?minutes?.visualRevision:undefined);
  const documentContent=readDocument?.content;
  const documentMinutes=draft||documentContent||minutes;
  // Editing prose does not move its frozen citations or screenshot anchors.
  const positions = draft ? draftPositions.current : readDocument?.positions;
  const documentImages=useMemo(()=>{
    if(!positions || view!=='document' || !frames.length)return null;
    const {placed,other}=placeMeetingImages({evidenceSnapshot:documentSnapshot},positions.map(value=>value.section),frames);
    return {bySection:new Map(positions.map(({index},position)=>[index,placed[position]])),other};
  },[documentSnapshot,positions,frames,view]);
  const displayedActions=(draft||documentContent||minutes)?.actions||[];
  const Container = inline ? 'section' : 'aside';
  const highlightsVisible = visible && focusOpen && !focusSuspended;
  const failureIncident = job?.automatic ? `${record.id}:${record.minutesRevision || 0}:${job.error}` : `${record.id}:${job?.id}`;
  const failureNotice = job?.status === 'failed' && <FeedbackNotice className="minutes-failure-toast" key={`minutes-failed:${failureIncident}`} dismissalKey={`minutes:${failureIncident}`} message={'整理未完成。'+new ApiError(job.error || 'minutes_request_failed', 502).message} action={{label:'重新整理',run:()=>void regenerate(),disabled:busy || generating || record.segments.length===0}}/>;
  const focusPanel = highlightsVisible && <MeetingHighlights id={`meeting-highlights-${record.id}`} minutes={complete || partial || null} ended={ended} job={job} collapsed={focusCollapsed} toggleCollapsed={()=>setFocusCollapsed(!focusCollapsed)} close={closeFocus} retry={()=>void regenerate()} busy={busy || generating || !record.segments?.length} />;
  const focusToggle = visible && !focusSuspended && <button ref={focusTrigger} type="button" className={`meeting-focus-trigger${focusOpen ? " is-open" : ""}`} aria-hidden={focusOpen} disabled={focusOpen} tabIndex={focusOpen ? -1 : 0} title="重点速览" aria-label="重点速览" aria-controls={`meeting-highlights-${record.id}`} aria-expanded={focusOpen} onClick={openFocus}><Sparkle size={20}/></button>;
  const viewSwitch=inline&&viewTarget?<Select label="纪要视图" value={view} onChange={setView} options={minutesViewOptions} menuMinWidth={164} compact glass/>:<div className="minutes-tabs" role="tablist" aria-label="纪要视图">{minutesViews.map(tab=><button key={tab.id} id={`minutes-tab-${tab.id}`} role="tab" aria-selected={view===tab.id || (view==='topics' && tab.id==='ai')} aria-controls="minutes-view" tabIndex={view===tab.id || (view==='topics' && tab.id==='ai') ? 0 : -1} onClick={()=>setView(tab.id)} onKeyDown={event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const ids=['ai','tables','speakers','decisions','document'];const index=ids.indexOf(tab.id),next=event.key==='Home'?0:event.key==='End'?4:(index+(event.key==='ArrowRight'?1:4))%5;setView(ids[next]);document.getElementById(`minutes-tab-${ids[next]}`)?.focus();}}>{tab.label}</button>)}</div>;
  const documentActions = minutes ? (<div className="minutes-document-actions"><Button variant="ghost" disabled={Boolean(historical || incomplete)} title={historical ? '查看历史版本时不可修订，请切回当前版本' : incomplete ? '本批内容正在整理，完成后可修订' : '修订纪要'} onClick={()=>{setView('document');if(!draft){const {content,positions}=readingDocument(minutes);draftPositions.current=positions;setDraftSpeakers(speakers);setDraft(Object.assign({...minutes},content));}}} aria-label="修订纪要"><PencilSimple size={16}/></Button></div>) : null;
  return <Container ref={node=>{panel.current=node;follow.root.current=node;}} onPointerDown={event=>{if((event.target as HTMLElement).closest('button,input,textarea,a'))follow.pause();}} role={inline ? 'region' : mobile ? 'dialog' : undefined} aria-modal={!inline && mobile || undefined} className={`minutes-panel glass ${inline ? 'is-inline' : ''} ${expanded ? 'is-expanded' : ''}`} aria-label="智能会议纪要"><header><div className="heading-icon"><Sparkle size={20}/><h2>智能会议纪要</h2></div><div className="minutes-header-actions" ref={historyActionsRef}>{!inline && !mobile && <Button variant="ghost" aria-label={expanded ? '恢复纪要侧栏' : '展开纪要阅读'} aria-pressed={expanded} onClick={()=>setExpanded(!expanded)}>{expanded ? <ArrowsInSimple size={18}/> : <ArrowsOutSimple size={18}/>}</Button>}{!inline && <CloseButton label="收起纪要" onClick={onClose}/>}</div></header>
    <div className={`minutes-reading-layout ${focusOpen ? 'has-highlights' : ''}`}><div className="minutes-content">{realtimeMode && record.autoMinutes?.enabled && record.realtime?.state === 'blocked' && <FeedbackNotice key={`audio:${record.realtime.error}`} message={new ApiError(record.realtime.error || 'realtime_connection_failed', 502).message}/>} {record.capture === 'paused' && record.autoMinutes?.enabled && !record.minutes?.edited && (running || record.pendingChunks > 0) && <p className="fine-print" role="status">{record.pendingChunks > 0 ? '正在处理暂离前的剩余录音…' : '正在补齐已录内容，稍后可继续本场记录。'}</p>}{settingsOpen && <Modal title="整理设置" onClose={closeSettings}><section id="minutes-settings" className="minutes-settings"><section className="automation-card"><label className="checkbox-label"><input type="checkbox" checked={Boolean(record.autoMinutes?.enabled && (!realtimeMode || record.realtimeAudioConsent))} disabled={busy} onChange={e => void automate(e.target.checked, record.autoMinutes?.intervalSeconds || 90)}/><span>自动 AI 纪要<small>会中草稿 · 结束后自动整理终稿</small></span></label><Select label="自动纪要刷新间隔" value={String(record.autoMinutes?.intervalSeconds || 90)} disabled={busy || !record.autoMinutes?.enabled || (realtimeMode && !record.realtimeAudioConsent)} onChange={v => void automate(true,Number(v))} options={[{value:'15',label:'每 15 秒 · 更及时'},{value:'30',label:'每 30 秒'},{value:'60',label:'每 1 分钟'},{value:'90',label:'每 1 分半 · 默认'},{value:'120',label:'每 2 分钟'}]}/><p className="fine-print">{audioOnly ? '启用后允许本场原音用于豆包模型转录和纪要。关闭自动纪要仅停止纪要更新，转录继续；结束录音后停止采集。人工修订不会被覆盖。' : realtimeMode ? '启用后，允许将本场音频直接发送到所选纪要模型，转录并行留证；只在内容变化时生成。人工修订后自动暂停覆盖。' : '启用后，转录和笔记会发送到已配置模型；只在内容变化时生成。人工修订后自动暂停覆盖。'}</p>{record.minutes?.edited && <Status>人工版本已保护</Status>}</section>{record.minuteVersions?.length > 1 && <label className="history-select">纪要版本<Select label="纪要版本" value={String(historical?.revision || record.minutesRevision)} onChange={async value => { const revision = Number(value); setDraft(null); setHistoryError(''); try { setHistorical(revision === record.minutesRevision ? null : await api<MinutesModel>(`/records/${record.id}/minutes/versions/${revision}`)); } catch (e) { setHistoryError(messageOf(e)); } }} options={[...record.minuteVersions].reverse().map(version => ({value:String(version.revision),label:`v${version.revision} · ${version.edited ? '人工修订' : 'AI 草稿'}${version.revision === record.minutesRevision ? ' · 当前' : ''}`}))}/></label>}{historyError && <FeedbackNotice key={`history:${historyError}`} message={historyError}/>}<div className="minutes-mode"><Select label="纪要处理方式" value={mode} onChange={setMode} options={[{value:'extractive',label:'本地提取 · 无需模型'},{value:'model',label:'AI 整理 · 使用已配置模型'}]}/><p className="fine-print">{mode === 'model' ? (realtimeMode ? '生成后将本场音频、转录与笔记发送到所选音频纪要模型；保留版本引用。' : '转录与笔记将发送到已配置模型。') : '按规则引用原文，不发送到云端；不等同于 AI 总结。'}</p></div><div className="minutes-toolbar"><label className="sr-only" htmlFor="template">纪要模板</label><Select label="纪要模板" value={template} onChange={setTemplate} options={[{value:'meeting',label:'会议纪要'},{value:'interview',label:'访谈整理'},{value:'lecture',label:'学习笔记'}]}/>
      <Button disabled={busy || generating || record.segments.length === 0} aria-busy={generating} onClick={() => void regenerate()}><ArrowClockwise size={16} className={generating || running ? 'minutes-refresh-icon' : undefined}/>{generating ? '正在提交…' : running ? '重新开始整理' : minutes ? '重新整理' : '生成纪要'}</Button></div>
      <label className="checkbox-label minutes-preview-option"><input type="checkbox" checked={previewOpen} onChange={event=>setPreviewOpen(event.target.checked)}/><span>查看 AI 生成过程</span></label>
      </section></Modal>}{!inline && runtime && <p className="model-timing">{runtime.firstTokenMs != null ? `模型首字 ${(runtime.firstTokenMs/1000).toFixed(1)} 秒` : '等待模型首字'}{runtime.durationMs != null && ` · 完成 ${(runtime.durationMs/1000).toFixed(1)} 秒`}{runtime.streamed === false && ' · 服务端未提供流式响应'}</p>}{failureNotice}
      {job?.status === 'stale' && <FeedbackNotice key={`superseded:${job.id}`} dismissalKey={`minutes-stale:${record.id}:${job.id}`} message="转录或人工内容已变化，本次旧结果已隔离，请重新整理。"/>}
      {minutes && (historical || formal) && minutes.transcriptRevision !== record.transcriptRevision && <FeedbackNotice key={`stale:${minutes.revision}`} message={`此纪要引用转录 v${minutes.transcriptRevision}，当前为 v${record.transcriptRevision}。请重新核对。`}/>}
      {!minutes ? (showPreview ? null : <Empty icon={<Sparkle size={32}/>} title={running ? '正在梳理讨论脉络' : '从讨论，到共识'}>{record.capture === 'completed' ? null : record.autoMinutes?.enabled ? 'AI 纪要随讨论更新；新内容会先显示为生成中的 AI 纪要。' : audioOnly ? '可在整理设置中允许本场原音处理，开启豆包转录与音频纪要。' : realtimeMode ? '可在整理设置中允许发送本场原音，开启音频 AI 纪要。' : '可在整理设置中开启会中 AI 纪要；也可以会后本地提取。'}</Empty>)
        : <><div className="minutes-title"><div><h3>{minutes.title}</h3></div>{inline&&viewTarget?createPortal(documentActions,viewTarget):documentActions}</div>
          {running && <div className="minutes-refresh-state" role="status"><ArrowClockwise size={14} aria-hidden="true"/>正在整理新版本</div>}
          {viewTarget?createPortal(viewSwitch,viewTarget):viewSwitch}
          <div id="minutes-view" className="minutes-view" role={inline&&viewTarget?'region':'tabpanel'} aria-label={inline&&viewTarget?minutesViews.find(option=>option.id===view)?.label:undefined} aria-labelledby={inline&&viewTarget?undefined:`minutes-tab-${view==='topics'?'ai':view}`}>
          {view==='ai' && <MinutesTree speakerMap={speakers} minutes={minutes} cite={citeMinutes} openTranscript={openTranscript} seekSource={seekSource} frames={frames} showHighlights={false}/>}
          {view==='tables' && <><SummaryTables minutes={minutes} speakerMap={speakers} cite={citeMinutes}/><SummaryCharts minutes={minutes} cite={citeMinutes}/></>}
          {view==='speakers' && <SpeakerMinutes minutes={minutes} speakerMap={speakers} cite={citeMinutes}/>}
          {view==='decisions' && <DecisionMinutes speakerMap={speakers} minutes={minutes} cite={citeMinutes}/>}
          {view==='topics' && <TopicMap minutes={minutes}/>}
          {view==='document' && documentMinutes?.sections.map((section,sectionIndex)=><MinutesDocumentSection key={sectionIndex} section={section} sectionIndex={sectionIndex} editable={Boolean(draft)} speakers={documentSpeakers} cite={citeDocument} change={changeDraftItem} frames={documentImages?.bySection.get(sectionIndex)}/>)}
          {view==='document'&&Boolean(documentImages?.other.length)&&<section className="minutes-section"><h4>{otherMeetingImages}</h4><MinutesScreenshots frames={documentImages!.other}/></section>}
          {wantsImages&&unavailable&&<p className="muted" role="status">会议截图暂不可用</p>}
          {draft && <div className="actions"><Button variant="primary" disabled={busy} onClick={async () => { if (await edit(draft)) setDraft(null); }}><Check size={16}/>保存修订</Button><Button disabled={busy} onClick={() => setDraft(null)}>取消</Button></div>}
          {(view==='decisions' || view==='document') && displayedActions.length > 0 && <section className="minutes-section"><h4>行动候选</h4>{displayedActions.map((action, i) => <div className="action-candidate" key={i}><span className="checkbox-mark"/><div><MinuteSpeakers evidence={action.evidence} speakers={documentSpeakers}/><p>{minutesActionText(action,(draft||documentContent||minutes).topics)}</p><small>{action.owner || '负责人待定'} · {action.due || '日期待定'}</small></div></div>)}</section>}

          </div>{!inline && <Button variant="ghost" className="topic-chart-toggle" onClick={()=>{setView(view==='topics'?'ai':'topics');}}>{view==='topics'?'返回 AI 主题视图':'查看主题时长'}</Button>}
        </>}
      {showPreview && <section className={`streaming-minutes${inline ? ' is-inline-stream' : ''}`} aria-busy="true"><div className="streaming-status" role="status"><span className="live-dot"/>{job?.scope === 'live' ? '正在归纳会中主题' : '正在整理会议终稿'}</div>{job?.preview?.length ? job.preview.map((block,i) => block.kind === 'title' || block.kind === 'heading' ? <h4 key={i}>{block.text}</h4> : <p key={i}>{block.text}</p>) : <p className="muted">等待模型输出…</p>}<small>实时草稿 · 引用将在完整结果校验后显示</small></section>}
      {!inline&&<MinutesUsage record={record} job={job}/>}
      <div ref={follow.end} className="content-follow-anchor" aria-hidden="true"/>
      <ContentFollowAction anchor={follow.root} visible={active && view === 'ai' && !follow.following && Boolean(minutes?.sections.some(section=>section.items.length) || minutes?.topics?.length || minutes?.tables?.length || (showPreview && job?.preview?.length))} resume={follow.resume}/>
    </div></div>
    {typeof document !== 'undefined' ? createPortal(focusPanel,focusTarget || document.body) : focusPanel}
    {typeof document !== 'undefined' ? createPortal(focusToggle,focusTarget?.closest('.workspace-reading-row') || focusTarget?.parentElement || document.body) : focusToggle}
    </Container>;
}
