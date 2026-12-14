import { GlassNavigation } from './AccountNavigation';
import type { AccountOverview } from './PrivateSyncSettings';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, LinkSimple, X } from '@phosphor-icons/react';
import { timecode, type Evidence, type MinutesItem, type RecordDetail, type RecordListItem, type Segment } from '../model';
import type { WorkspaceOverview } from '../workspace-model';
import { Button } from './ui';
import { CitationSources } from './CitationSources';

const meetingContextTabs = ['重点','行动','来源'].map(label=>({id:label,label}));
const reviewedStorageKey = 'lingji:action-reviewed';
function readReviewed(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(localStorage.getItem(reviewedStorageKey) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, boolean> : {};
  } catch {
    return {};
  }
}

export function WorkbenchContext({record,recordId=record?.id,records,overview,account,mode,open,close,cite,selectRecord,children,tasksRef,playSource,translation=false}:{record:RecordDetail|null;recordId?:string;records:RecordListItem[];overview:WorkspaceOverview|null;account?:AccountOverview;name:string;mode:'meeting'|'workspace'|'settings'|'account'|'extensions'|'automation';open:boolean;playSource?:(segment:Segment)=>void;close:()=>void;cite:(ref:Evidence,snapshot?:Segment[],revision?:number)=>void;selectRecord:(id:string)=>void;children?:ReactNode;tasksRef?:(node:HTMLDivElement|null)=>void;translation?:boolean}) {
  const [tab,setTab]=useState('重点');
  const ref=useRef<HTMLElement>(null);
  const [drawer,setDrawer]=useState(()=>matchMedia('(width < 1240px)').matches);
  useEffect(()=>{
    const query=matchMedia('(width < 1240px)');
    const update=()=>setDrawer(query.matches);
    query.addEventListener('change',update);
    return()=>query.removeEventListener('change',update);
  },[]);
  useEffect(()=>setTab('重点'),[recordId,mode]);
  useEffect(()=>{
    if(!open)return;
    const opener=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const surfaces=drawer?[...document.querySelectorAll<HTMLElement>('.app-shell>.workspace,.app-shell>.v10-sidebar')]:[];
    const previous=surfaces.map(node=>node.inert);surfaces.forEach(node=>{node.inert=true;});
    const panel=ref.current;
    if(drawer)(panel?.querySelector<HTMLButtonElement>('button:not(:disabled)')||panel)?.focus({preventScroll:true});
    const key=(event:KeyboardEvent)=>{
      if(document.querySelector('dialog[open],[role=listbox]:popover-open,[role=menu]:popover-open,.meeting-more-actions:popover-open'))return;
      if(!event.isComposing&&event.key==='Escape'){event.preventDefault();close();}
      if(drawer&&event.key==='Tab'){
        const items=[...ref.current?.querySelectorAll<HTMLElement>('button,input,textarea,a[href],[tabindex]')||[]].filter(node=>node.tabIndex>=0&&!node.matches(':disabled,[aria-hidden=true]')&&node.getClientRects().length);
        const first=items[0],last=items.at(-1);
        if(event.shiftKey&&(document.activeElement===first||document.activeElement===panel)){event.preventDefault();last?.focus();}
        else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
      }
    };
    document.addEventListener('keydown',key);
    return()=>{document.removeEventListener('keydown',key);surfaces.forEach((node,index)=>{node.inert=previous[index];});if(opener?.isConnected&&(drawer||panel?.contains(document.activeElement)))opener.focus({preventScroll:true});};
  },[open,close,drawer]);
  const minutes=record?.minutes?.edited?record.minutes:record?.capture==='completed'?record.minutes||record.liveMinutes:record?.liveMinutes||record?.minutes;
  const citeSelected=(ref:Evidence)=>cite(ref,minutes?.evidenceSnapshot,minutes?.transcriptRevision);
  const points = useMemo(() => {
    if (minutes?.highlights?.length) return minutes.highlights;
    if (minutes?.decisions?.length) return minutes.decisions;
    const preview: MinutesItem[] = [];
    for (const section of minutes?.sections || []) {
      preview.push(...section.items.slice(0, 3 - preview.length));
      if (preview.length === 3) break;
    }
    return preview;
  }, [minutes]);
  const actions=minutes?.actions||[];
  const needsSources=open&&mode==='meeting'&&tab==='来源'&&!translation;
  const {evidenceVersions, sourceRefs} = useMemo(() => {
    const evidenceVersions = new Map<string, Segment>();
    const refs = new Map<string, Evidence>();
    if (needsSources) {
      for (const list of [points, minutes?.actions || []]) {
        for (const item of list) for (const ref of item.evidence) refs.set(`${ref.segmentId}:${ref.revision}`, ref);
      }
      for (const segment of minutes?.evidenceSnapshot || []) {
        const key = `${segment.id}:${segment.revision}`;
        if (refs.has(key)) evidenceVersions.set(key, segment);
      }
    }
    return {evidenceVersions, sourceRefs: [...refs.entries()]};
  }, [needsSources, minutes, points]);
  const [reviewed,setReviewed]=useState<Record<string,boolean>>(readReviewed);
  const actionKey=(index:number)=>`${record?.id}:${minutes?.revision}:${index}`;
  const items=(list:MinutesItem[])=>list.length?list.map((item,index)=><article className="context-item" key={index}><p>{item.text}</p>{item.evidence.length>0&&<CitationSources evidence={item.evidence} cite={citeSelected} compact/>}</article>):<p className="context-empty">{record?.capture==='recording'?'正在记录…':'暂无内容'}</p>;
  const localSpace = account?.status === 'local' || account?.status === 'offline';
  const accountHeading = localSpace ? '本地空间' : '同步概览';
  const accountStatus = account?.status === 'offline' ? '离线' : account?.status === 'local' ? '未登录'
    : account?.status === 'locked' ? '同步已锁定' : account?.status === 'unlocked' ? '资料库已解锁' : '正在连接';
  return <><button className="context-backdrop" tabIndex={-1} hidden={!open||!drawer} aria-label="收起上下文" onClick={close}/><aside id="workbench-context" ref={ref} tabIndex={-1} hidden={!open} role={drawer?'dialog':undefined} aria-modal={drawer&&open?true:undefined} data-mode={translation?'translation':mode} className={`workbench-context ${open?'is-open liquid-material liquid-sheet':''}`} aria-label={translation?'实时翻译':mode==='meeting'?'本场会议上下文':mode==='automation'?'自动化任务':mode==='account'?accountHeading:'项目上下文'}>
    {!translation && <header><div><h2>{mode==='meeting'?'本场会议':mode==='settings'?'配置与使用':mode==='account'?accountHeading:mode==='automation'?'自动化任务':mode==='extensions'?'运行与授权':'项目动态'}</h2></div><Button variant="ghost" className="context-close" aria-label="收起上下文" onClick={close}><X size={16}/></Button></header>}
    <div className="context-scroll" tabIndex={translation?undefined:0} role="region" aria-label={translation?"翻译内容":"上下文内容"}>
      {translation?children:mode==='meeting'?<><GlassNavigation tabs={meetingContextTabs} value={tab} change={setTab} className="context-tabs" label="会议上下文分类"/>{tab==='重点'?<>{children}{items(points)}</>:tab==='行动'?(actions.length?actions.map((action,index)=>{
      const key=actionKey(index);
      return <article className="context-item studio-action-row" key={key}>
        <label><input type="checkbox" aria-label={`标记已核对：${action.text}`} checked={Boolean(reviewed[key])} onChange={event=>{
          const checked=event.target.checked;
          setReviewed(current=>{
            const next={...current};
            if(checked)next[key]=true;else delete next[key];
            const keys=Object.keys(next);
            if(keys.length>500)for(const stale of keys.slice(0,keys.length-500))delete next[stale];
            try{localStorage.setItem(reviewedStorageKey,JSON.stringify(next));}catch{}
            return next;
          });
        }}/><span>{action.text}</span></label>
        {action.evidence.length>0&&<CitationSources evidence={action.evidence} cite={citeSelected} compact/>}
      </article>;
    }):items(actions)):sourceRefs.length?sourceRefs.map(([key,ref])=>{
      const segment=evidenceVersions.get(key);
      return <article className="context-item" key={key}>
        {segment&&<><div className="studio-source-head"><strong>{segment.speaker||'未标注说话人'}</strong><Button variant="ghost" onClick={()=>playSource?.(segment)} disabled={!record?.retainAudio||record.audioPurged||Boolean(record.audioCleanup)||!record.sources.some(source=>source.id===segment.sourceId&&source.stopped&&source.lastSequence===source.watermark)}>{timecode(segment.startMs)}</Button></div><p>{segment.text}</p></>}
        <CitationSources evidence={[ref]} cite={citeSelected} compact/>
      </article>;
    }):<p className="context-empty">暂无引用来源，可在转录中核对原文。</p>}</>:mode==='workspace'?<>
        <div className="context-section-title">最近的讨论</div>{overview?.summaries.length?overview.summaries.slice(0,3).map((summary,index)=><article className="context-item" key={index}><p title={summary.text}>{summary.text}</p><button className="context-link" onClick={()=>selectRecord(summary.source.recordId)}><LinkSimple size={14}/>核对原文<ArrowUpRight size={12}/></button></article>):<p className="context-empty">暂无纪要</p>}
        <div className="context-section-title">要跟进的</div>{overview?.actions.length?overview.actions.slice(0,4).map((action,index)=><article className="context-item context-action" key={index}><p>{action.text}</p><small>{action.owner||'负责人待确认'} · {action.due||'日期待确认'}</small><button className="context-link" onClick={()=>selectRecord(action.source.recordId)}>查看会议<ArrowUpRight size={12}/></button></article>):<p className="context-empty">暂无行动候选</p>}
        <div className="context-section-title">统计</div><dl className="context-stats"><div><dt>会议记录</dt><dd>{overview?.totals.meetings??records.length} 场</dd></div><div><dt>累计时长</dt><dd>{Math.ceil((overview?.totals.seconds??records.reduce((sum,item)=>sum+item.seconds,0))/60)} 分钟</dd></div><div><dt>已保存纪要</dt><dd>{overview?.totals.withMinutes??records.filter(item=>item.hasMinutes).length} 场</dd></div></dl>
      </>:mode==='account'?<>
        <div className="account-context-status">
          <span><i className={account?.status === 'unlocked' ? 'is-active' : ''} aria-hidden="true"/>{accountStatus}</span>
          {localSpace ? <small>当前范围 {records.length} 场会议</small> : account?.status === 'unlocked' && <small>{account.copies} 条同步记录</small>}
        </div>
        {!localSpace && <article className="context-item"><p>自动同步</p><small>{account?.retrying ? '遇到网络问题，将自动重试' : account?.status === 'unlocked' ? (account.automatic ? '已开启' : '已暂停') : '登录并解锁后可用'}</small></article>}
      </>:mode==='automation'?null:<><div className="context-section-title">{mode==='settings'?'当前配置':'本次范围'}</div><article className="context-item"><p>{mode==='settings'?'账户与本机配置':'会议资料按 Workspace 选择'}</p>{mode!=='settings'&&<small>运行前核对会议范围</small>}</article><article className="context-item"><p>{mode==='settings'?'项目资料保持原有范围':'外部写入需要确认'}</p><small>{mode==='settings'?'保存设置不会改变会议归属与分享权限。':'飞书目标与 Git 仓库分别核对。'}</small></article></>}
    <div className="automation-context-tasks" ref={tasksRef} hidden={mode!=='automation'}/></div>
  </aside></>;
}
