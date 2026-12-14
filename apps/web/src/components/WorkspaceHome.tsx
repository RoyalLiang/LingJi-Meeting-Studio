import {TokenActivity} from './TokenActivity';
import { SearchHighlights } from './SearchHighlights';
import { KnowledgeLibrary } from './KnowledgeLibrary';
import {FeedbackNotice} from './FeedbackNotice';
import { GlassNavigation } from './AccountNavigation';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowUpRight, ChartBar, MagnifyingGlass, CheckCircle, Clock, FileText, Folder, FolderPlus, PencilSimple, Plus, Sparkle, Stop } from '@phosphor-icons/react';
import { api, messageOf } from '../api';
import { timecode, type RecordListItem, type KnowledgeReference } from '../model';
import type { MeetingReference, WorkspaceAnalysisItem, WorkspaceOverview } from '../workspace-model';
import { Button, Status } from './ui';
import './WorkspaceHome.css';
const compact = new Intl.NumberFormat('en', {notation:'compact',maximumFractionDigits:1});
const duration = (seconds:number) => seconds>=3600?`${(seconds/3600).toFixed(1)} 小时`:`${Math.ceil(seconds/60)} 分钟`;
const chartDuration=(seconds:number)=>seconds>=3600?`${(seconds/3600).toFixed(1)}h`:`${Math.ceil(seconds/60)}m`;
const labels:Record<string,string>={idle:'待开始',recording:'记录中',paused:'已暂停',sealed:'整理中',completed:'已完成'};
const periodTabs = [
  { id: 'day', label: '日' },
  { id: 'week', label: '周' },
  { id: 'month', label: '月' },
  { id: 'year', label: '年' },
] as const;
type OverviewPeriod = typeof periodTabs[number]['id'];
const periodLabels: Record<OverviewPeriod, string> = {
  day: '今日',
  week: '近 7 天',
  month: '近 30 天',
  year: '近一年',
};
function Sources({sources,open}:{sources:MeetingReference[];open:(id:string)=>void}) {
  return <div className="workspace-sources">{sources.map(s=><button key={`${s.recordId}:${s.minutesRevision}:${s.transcriptRevision}`} onClick={()=>open(s.recordId)} title={`转录 v${s.transcriptRevision} · 纪要 v${s.minutesRevision}`}><FileText size={12}/><span>{s.title}</span><ArrowUpRight size={12}/></button>)}</div>;
}
function AnalysisItems({items,open}:{items:WorkspaceAnalysisItem[];open:(id:string)=>void}) {return <div className="analysis-items">{items.map((item,i)=><article key={i}>{item.title&&<h4>{item.title}</h4>}<p>{item.text}</p><Sources sources={item.evidence} open={open}/></article>)}</div>;}
// JSON is still incomplete while streaming. Only extract the summary text; validated results replace it.
function draftSummary(preview:string) {const match=preview.match(/"summary"\s*:\s*\{\s*"(?:title|text)"\s*:\s*"((?:[^"\\]|\\.)*)/);return match?.[1]?.replace(/\\n/g,'\n').replace(/\\"/g,'"').replace(/\\\\/g,'\\')||'';}
function WeekActivity({week}:{week:WorkspaceOverview["activity"]}) {
  const [selectedDay,setSelectedDay]=useState('');
  const [hoveredDay,setHoveredDay]=useState('');
  const weekMaximum=Math.max(1,...week.map(day=>day.seconds));
  const weekTotalSeconds=week.reduce((seconds,day)=>seconds+day.seconds,0);
  const weekTotalMeetings=week.reduce((sum,day)=>sum+day.meetings,0);
  const activeDay=week.find(day=>day.day===selectedDay)||[...week].reverse().find(day=>day.seconds>0)||week[week.length-1];
  const previewDay=(hoveredDay?week.find(day=>day.day===hoveredDay):undefined)||activeDay;
  return (
      <section className="week-activity studio-overview-chart" aria-label="最近七天录制时长">
        <header>
          <div className="studio-overview-chart-head">
            <h2>最近 7 天录制时长</h2>
            <span className="studio-overview-pill">合计 {weekTotalSeconds?duration(weekTotalSeconds):'0 分钟'} · {weekTotalMeetings} 场</span>
          </div>
          {previewDay&&<span className="studio-overview-pill studio-overview-readout">{Number(previewDay.day.slice(5,7))}/{Number(previewDay.day.slice(8))} · {previewDay.meetings} 场 · {previewDay.seconds?chartDuration(previewDay.seconds):'0m'}</span>}
        </header>
        <div className="week-bars" onPointerLeave={()=>setHoveredDay('')}>{week.map((day,index)=>{
          const isToday=index===week.length-1;
          const isSelected=activeDay?.day===day.day;
          const heightPct=day.seconds?Math.max(12,Math.round(day.seconds/weekMaximum*78)):0;
          return <button type="button" className="week-day" data-today={isToday} data-selected={isSelected} data-has-value={day.seconds>0} key={day.day} aria-pressed={isSelected} onClick={()=>setSelectedDay(day.day)} onPointerEnter={()=>setHoveredDay(day.day)} onPointerLeave={()=>setHoveredDay(current=>current===day.day?'':current)} title={`${day.day} · ${day.meetings} 场 · ${duration(day.seconds)}`}>
            <div className="week-bar-track">
              <span className="week-amount" data-zero={!day.seconds}>{day.seconds?chartDuration(day.seconds):'0'}</span>
              {day.seconds>0&&<span className="week-bar-stick" style={{height:`${heightPct}%`}}/>}
            </div>
            <time dateTime={day.day}>{Number(day.day.slice(5,7))}/{Number(day.day.slice(8))}</time>
          </button>;
        })}</div>
      </section>
  );
}
export const WorkspaceHome = memo(function WorkspaceHome({active=true,refreshVersion=0,workspaceName,changeQuery,overviewChanged,scope,section='overview',records,query,modelReady,disabled,open,archive,create,edit,quick,browseAll}:{active?:boolean;refreshVersion?:number;workspaceName?:(id:string|null|undefined)=>string;changeQuery?:(query:string)=>void;overviewChanged?:(view:WorkspaceOverview)=>void;browseAll?:()=>void;scope:string;section?:'overview'|'meetings';records:RecordListItem[];query:string;modelReady:boolean;disabled:boolean;open:(id:string,reference?:KnowledgeReference)=>void;archive:(ids:string[])=>void;create:()=>void;edit:()=>void;quick:()=>void}) {
  const [analyticsOpen,setAnalyticsOpen]=useState(false);
  const [period,setPeriod]=useState<OverviewPeriod>('week');
  const [view,setView]=useState<WorkspaceOverview|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[selected,setSelected]=useState<string[]>([]),[tab,setTab]=useState<'themes'|'decisions'|'actions'|'questions'>('themes');
  const mounted=useRef(true), request=useRef<AbortController|null>(null);
  const refresh=useCallback(async()=>{request.current?.abort();const controller=new AbortController();request.current=controller;try{const data=await api<WorkspaceOverview>(`/workspaces/${scope}/overview`,'GET',undefined,controller.signal);if(!controller.signal.aborted&&mounted.current){setView(data);overviewChanged?.(data);setError('');}}catch(e){if(!controller.signal.aborted&&mounted.current)setError(messageOf(e));}finally{if(request.current===controller)request.current=null;}},[scope,overviewChanged]);
  useEffect(()=>{mounted.current=true;setView(null);setSelected([]);return()=>{mounted.current=false;request.current?.abort();};},[refresh]);
  const working=Boolean(view?.analysis&&['queued','running'].includes(view.analysis.status));
  useEffect(()=>{if(active)void refresh();},[refresh,active,refreshVersion]);
  useEffect(()=>{
    if(!active)return;
    const timer=setInterval(()=>{if(document.visibilityState==='visible'&&!request.current)void refresh();},working?1000:15000);
    return()=>clearInterval(timer);
  },[refresh,working,active]);
  const selectable = useMemo(() => records.filter(r=>r.capture!=='recording'), [records]);
  const selectedIds = useMemo(() => new Set(selected), [selected]);
  useEffect(()=>{
    const available = new Set(selectable.map(r=>r.id));
    setSelected(ids=>ids.every(id=>available.has(id))?ids:ids.filter(id=>available.has(id)));
  },[selectable]);
  async function analyze(cancel=false) {setBusy(true);setError('');try{await api(`/workspaces/${scope}/analysis${cancel?'/cancel':''}`,'POST',cancel?{runId:view?.analysis?.runId}:{});await refresh();}catch(e){setError(messageOf(e));}finally{setBusy(false);}}
  if(!active)return null;
  if(!view)return <section className="workspace-home">{error?<FeedbackNotice key={error} message={error} error action={{label:'重试',run:()=>void refresh()}}/>:<p className="muted" role="status">正在整理工作空间…</p>}</section>;
  const {totals,activity,analysis}=view, maximum=Math.max(1,...activity.map(d=>d.meetings)), allSelected=selectable.length>0&&selectable.every(r=>selectedIds.has(r.id));
  const draft=analysis?draftSummary(analysis.preview):'';
  const week=activity.slice(-7);
  const metrics=view.rolling?.[period];
  const coverage=metrics??totals, coveragePeriod=metrics?periodLabels[period]:'累计';
  const showAnalysis=section==='overview'&&analyticsOpen;
  const selectedPeriod=view.periods?.find(p=>p.id===period);
  const periodDays=period==='day'?activity.slice(-1):period==='week'?week:activity;
  const periodSeconds=metrics?.seconds??(period==='year'?null:periodDays.reduce((sum,day)=>sum+day.seconds,0));
  const periodMeetings=metrics?.meetings??(period==='year'?'—':activity.length?periodDays.reduce((sum,day)=>sum+day.meetings,0):(selectedPeriod?.meetings??0));
  let periodTokens:number|null=null;
  let periodUsageIncomplete=false;
  if(view.tokenActivity?.length){
    const tokenWindow=period==='day'?view.tokenActivity.slice(-1):period==='week'?view.tokenActivity.slice(-7):period==='month'?view.tokenActivity.slice(-30):view.tokenActivity;
    periodUsageIncomplete=tokenWindow.some(day=>day.usageIncomplete);
    const knownDays=tokenWindow.filter(day=>day.minutesTokens!==null);
    periodTokens=knownDays.length?knownDays.reduce((sum,day)=>sum+(day.minutesTokens||0),0):null;
  }else if(selectedPeriod){
    periodTokens=selectedPeriod.minutesTokens;
    periodUsageIncomplete=selectedPeriod.usageIncomplete;
  }
  const tokenDisplay=periodTokens===null||(periodUsageIncomplete&&!periodTokens)?'—':`${compact.format(periodTokens)}${periodUsageIncomplete?'+':''}`;
  const usageStatusText=periodUsageIncomplete&&periodTokens!==null?'部分估算 +':periodUsageIncomplete?'含未统计区间':'Token 精确统计';
  return <section className="workspace-home" data-view={section} data-analytics={analyticsOpen} aria-label="工作空间首页"><header className="directory-heading studio-page-heading">
      <div><h1>{section==='meetings'?'会议记录':view.workspace.name}</h1>
        {section==='overview'&&<span className="studio-meta">{totals.meetings} 场会议</span>}
      </div>
      <div className="actions">
        {section==='meetings'&&<label className="studio-library-search"><MagnifyingGlass size={16} aria-hidden="true"/><input id="record-search" aria-label="搜索当前目录会议内容" placeholder="搜索会议与纪要…" value={query} onChange={event=>changeQuery?.(event.target.value)}/></label>}
        {section==='meetings'&&selected.length>0&&<Button disabled={disabled} onClick={()=>archive(selected)}><Archive size={17}/>归档 {selected.length} 场</Button>}
        {section==='overview'&&<Button aria-pressed={analyticsOpen} disabled={!totals.meetings} onClick={()=>setAnalyticsOpen(!analyticsOpen)}><ChartBar size={16}/>{analyticsOpen?'收起分析':'项目分析'}</Button>}
        {section==='overview'&&!['all','inbox'].includes(scope)&&<Button aria-label="项目设置" disabled={disabled} onClick={edit}><PencilSimple size={17}/></Button>}
        {section==='overview'&&<Button onClick={create} disabled={disabled}><FolderPlus size={17}/>新建工作空间</Button>}
      </div>
    </header>
    {section==='overview'&&<>
      <div className="studio-period-bar">
        <GlassNavigation tabs={periodTabs} value={period} change={setPeriod} label="统计周期" className="studio-period-tabs"/>
        <span className="studio-period-status">{usageStatusText}</span>
      </div>
      <div className="studio-periods" aria-label="会议统计">
        <article className="studio-kpi-card">
          <div className="studio-kpi-top">
            <span className="studio-kpi-label">录制时长</span>
            <span className="studio-kpi-period">{periodLabels[period]}</span>
            <span className="studio-kpi-icon" aria-hidden="true"><Clock size={15}/></span>
          </div>
          <strong className="studio-kpi-value">{periodSeconds===null?'—':periodSeconds?chartDuration(periodSeconds):'0m'}</strong>
          <span className="studio-kpi-sub">{periodMeetings} 场会议</span>
        </article>
        <article className="studio-kpi-card">
          <div className="studio-kpi-top"><span className="studio-kpi-label">Token 用量</span><span className="studio-kpi-period">{periodLabels[period]}</span><span className="studio-kpi-icon" aria-hidden="true"><Sparkle size={15}/></span></div>
          <strong className="studio-kpi-value">{tokenDisplay}</strong>
          <span className="studio-kpi-sub">纪要与分析消耗</span>
        </article>
        <article className="studio-kpi-card">
          <div className="studio-kpi-top"><span className="studio-kpi-label">会议记录</span><span className="studio-kpi-period">{coveragePeriod}</span><span className="studio-kpi-icon" aria-hidden="true"><FileText size={15}/></span></div>
          <strong className="studio-kpi-value">{coverage.completed}/{coverage.meetings}</strong>
          <span className="studio-kpi-sub">{coverage.withTranscript} 场已转录</span>
        </article>
        <article className="studio-kpi-card">
          <div className="studio-kpi-top"><span className="studio-kpi-label">纪要覆盖</span><span className="studio-kpi-period">{coveragePeriod}</span><span className="studio-kpi-icon" aria-hidden="true"><CheckCircle size={15}/></span></div>
          <strong className="studio-kpi-value">{coverage.meetings?Math.round(coverage.withMinutes/coverage.meetings*100):0}%</strong>
          <span className="studio-kpi-sub">{coverage.withMinutes} / {coverage.meetings} 场已有纪要</span>
        </article>
      </div>
      <WeekActivity week={week}/>
      {view.tokenActivity&&<TokenActivity days={view.tokenActivity}/>}
    </>}
    {error&&<FeedbackNotice key={error} message={error} error/>}
    {!totals.meetings?<div className="directory-empty"><span className="empty-project-icon"><Folder size={28}/></span><div><h2>还没有会议</h2></div><div className="actions"><Button variant="primary" disabled={disabled} onClick={quick}><Plus size={15}/>开始记录</Button>{scope!=='all'&&browseAll&&<Button disabled={disabled} onClick={browseAll}><Folder size={15}/>归档已有会议</Button>}</div></div>:<>
    {showAnalysis&&<div className="directory-charts"><section><div className="section-heading"><div><h2>讨论的节奏</h2><p>近 30 天 · 北京时间 · 按会议创建日期</p></div><ChartBar size={20}/></div>{activity.reduce((n,d)=>n+d.meetings,0)<3?<div className="activity-sparse">{activity.filter(d=>d.meetings).map(d=><div key={d.day}><time>{d.day.slice(5)}</time><b>{d.meetings} 场会议</b><span>{duration(d.seconds)}</span></div>)}{!activity.some(d=>d.meetings)&&<p className="directory-quiet">近 30 天暂无会议，历史记录仍计入累计统计。</p>}</div>:<><div className="activity-chart" role="img" aria-label={`近30天共${activity.reduce((n,d)=>n+d.meetings,0)}场会议，按天分布`}>
      {activity.map(d=><div className={`activity-day ${d.meetings?'has-meetings':''}`} key={d.day} tabIndex={0} aria-label={`${d.day}：${d.meetings} 场，${duration(d.seconds)}`}><span style={{height:`${Math.max(2,d.meetings/maximum*100)}%`}}/><div className="chart-tooltip">{d.day.slice(5)}<b>{d.meetings} 场会议</b><small>{duration(d.seconds)}</small></div></div>)}</div><div className="chart-axis"><span>{activity[0].day.slice(5)}</span>{activity.length>2&&<span>{activity[Math.floor((activity.length-1)/2)].day.slice(5)}</span>}<span>今天</span></div></>}</section>
      <section className="topic-distribution"><div className="section-heading"><div><h2>反复谈起的主题</h2><p>按已保存纪要的主题名称归并</p></div><span className="muted">{view.topicCount} 个主题</span></div>{view.topics.length?<ol>{view.topics.slice(0,5).map((t,i)=><li key={t.title}><span className="topic-number">{String(i+1)}</span><div><b>{t.title}</b><div className="topic-track"><span style={{width:`${totals.withMinutes>0?Math.min(100,t.meetings/totals.withMinutes*100):0}%`}}/></div></div><button onClick={()=>open(t.sources[0].recordId)} aria-label={`查看主题 ${t.title} 的来源`}>{t.meetings} 场<ArrowUpRight size={13}/></button></li>)}</ol>:<p className="directory-quiet">保存会议纪要后，这里会逐渐形成主题分布。</p>}</section></div>}
      {section==='overview'&&analysis?.status==='stale'&&<FeedbackNotice key={analysis.runId} inline dismissalKey={`workspace-analysis-stale:${scope}:${analysis.runId}`} message="会议内容、归档范围或保留期发生变化。旧分析已隐藏，请重新生成。"/>}
    {section==='overview'&&<KnowledgeLibrary compact modelReady={modelReady} key={scope} scope={scope} refreshKey={records.filter(record=>record.capture==='completed').map(record=>[record.id,record.title,record.minutesRevision,record.transcriptRevision,record.generation,record.workspaceId].join(':')).join('|')} disabled={disabled} open={open}/>}
    {showAnalysis&&<><section className="workspace-analysis"><header><div><h2>跨会议洞察</h2></div><div className="actions">{working?<Button disabled={busy} onClick={()=>void analyze(true)}><Stop size={16}/>停止分析</Button>:<Button disabled={busy||disabled||!modelReady||totals.completed===0||totals.withTranscript===0} onClick={()=>void analyze()}><Sparkle size={17}/>{busy?'正在提交…':analysis?.result?'重新分析':'分析历史会议'}</Button>}</div></header>
      {!analysis&&<p className="fine-print">{modelReady?'当前范围内已结束会议的文字与纪要将发送到已配置模型。':'请先在设置中配置纪要模型。'}</p>}
      {analysis&&<><div className="analysis-meta"><Status tone={working?'live':''}>{({queued:'等待分析',running:'正在归纳',completed:'分析已完成',failed:'分析未完成',cancelled:'已停止',stale:'内容已更新，待重新分析'} as Record<string,string>)[analysis.status]||analysis.status}</Status><span>覆盖 {analysis.coverage.included} / {analysis.coverage.available} 场已结束会议{analysis.coverage.truncated?' · 部分内容节选':''}</span>{analysis.runtime?.model&&<span>{analysis.runtime.model}</span>}</div>
      {working&&<p className="analysis-draft" role="status">{draft||'正在阅读会议材料…'}<span className="streaming-caret"/></p>}{analysis.status==='failed'&&<FeedbackNotice key={analysis.error} message={`分析服务未完成请求（${analysis.error}）。会议原文仍可查看，可稍后重试。`} error/>}

      {analysis.result&&<><AnalysisItems items={[analysis.result.summary]} open={open}/><div className="insight-tabs" role="tablist" aria-label="跨会议分析分类">{(['themes','decisions','actions','questions'] as const).map(key=><button key={key} id={`analysis-tab-${key}`} role="tab" tabIndex={tab===key?0:-1} onKeyDown={event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const keys=['themes','decisions','actions','questions'] as const;const next=event.key==='Home'?0:event.key==='End'?3:(keys.indexOf(key)+(event.key==='ArrowRight'?1:3))%4;setTab(keys[next]);(event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();}} aria-selected={tab===key} aria-controls="analysis-panel" onClick={()=>setTab(key)}>{({themes:'共同主题',decisions:'关键决策',actions:'行动候选',questions:'待确认'} as const)[key]}<span>{analysis.result![key].length}</span></button>)}</div><div id="analysis-panel" role="tabpanel" aria-labelledby={`analysis-tab-${tab}`}><AnalysisItems items={analysis.result[tab]} open={open}/>{!analysis.result[tab].length&&<p className="directory-quiet">当前材料没有足够依据形成这类结论。</p>}</div></>}
      </>}
    </section>
    <div className="directory-history"><section><div className="section-heading"><div><h2>历史讨论摘要</h2></div></div>{view.summaries.length?<div className="history-summaries">{view.summaries.map(s=><article key={s.source.recordId}><div><time>{new Date(s.createdAt).toLocaleDateString('zh-CN',{month:'short',day:'numeric'})}</time><span>{s.method==='minutes'?'已保存纪要':'原文摘录'}{s.stale?' · 待更新':''}</span></div><h3><button onClick={()=>open(s.source.recordId)}>{s.source.title}<ArrowUpRight size={14}/></button></h3><p>{s.text}</p><Sources sources={[s.source]} open={open}/></article>)}</div>:<p className="directory-quiet">转录完成后，这里会留下讨论的线索。</p>}</section>
    <section className="directory-outcomes"><h2>让共识继续发生</h2><div className="outcome-counts"><span><strong>{totals.decisions}</strong>已保存决策</span><span><strong>{totals.actions}</strong>行动候选</span></div>{(['decisions','actions'] as const).map(key=><div className="outcome-group" key={key}><h3>{key==='decisions'?'关键决策':'行动候选'}</h3>{view[key].slice(0,8).map((item,i)=><article key={`${item.source.recordId}:${i}`}><p>{item.text}</p>{key==='actions'&&(item.owner||item.due)&&<small>{item.owner||'负责人待确认'}{item.due?` · ${item.due}`:''}</small>}<Sources sources={[item.source]} open={open}/></article>)}{!view[key].length&&<p className="directory-quiet">暂无已保存的{key==='decisions'?'决策':'行动候选'}。</p>}{view[key].length>8&&<p className="fine-print">展示最近 8 项，共 {totals[key]} 项；完整内容可回到会议查看。</p>}</div>)}</section></div></>}
    </>}
    {section==='meetings'&&query&&!records.length&&<p className="directory-quiet" role="status">没有匹配的会议。</p>}
    {section==='meetings'&&records.length>0&&<section className="directory-records studio-meeting-table" aria-label="目录中的会议"><div className="meeting-table"><div className="meeting-table-head"><label className="checkbox-label"><input type="checkbox" aria-label="选择所有可归档会议" checked={allSelected} disabled={!selectable.length||disabled} onChange={e=>setSelected(e.target.checked?selectable.map(r=>r.id):[])}/><span>会议</span></label><span>工作空间</span><span>创建时间</span><span>时长</span></div>{records.map(r=><div className="meeting-table-row" key={r.id}><label className="checkbox-label"><input type="checkbox" aria-label={`选择会议 ${r.title}`} checked={selectedIds.has(r.id)} disabled={disabled||r.capture==='recording'} onChange={e=>setSelected(ids=>e.target.checked?[...ids,r.id]:ids.filter(id=>id!==r.id))}/></label><button className="meeting-title" onClick={()=>open(r.id)} disabled={disabled}><FileText size={17}/><span className="meeting-title-text"><span><SearchHighlights text={r.title} ranges={r.search?.titleHighlights}/></span>{r.search&&<small className="record-search-snippet"><SearchHighlights text={r.search.snippet} ranges={r.search.highlights}/></small>}</span></button><span className="studio-workspace-chip">{workspaceName?.(r.workspaceId)||view.workspace.name}</span><time>{new Date(r.createdAt).toLocaleDateString('zh-CN',{month:'short',day:'numeric'})}</time><span className="meeting-table-meta"><small title={labels[r.capture]||r.capture}>{timecode(r.seconds*1000)}</small></span></div>)}</div></section>}
  </section>;
});
