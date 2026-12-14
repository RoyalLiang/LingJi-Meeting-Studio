import { SectionNavigation, type GlassTab } from './AccountNavigation';
import {KnowledgeAnswer} from './KnowledgeQuestion';
import type {KnowledgeReference} from '../model';
import {TaskTimeline,type TaskMetric,type TaskLedger} from './TaskTimeline';
import {FeedbackNotice} from './FeedbackNotice';
import { useEffect, useRef, useState } from 'react';
import { ArrowClockwise, ArrowRight, ArrowUpRight, CaretRight, Check, FileText, Lightning, ListChecks, Plug, Plus, ShieldCheck, Sparkle, Stack, Stop } from '@phosphor-icons/react';
import { api, ApiError } from '../api';
import type { RecordListItem } from '../model';
import { Button, Modal } from './ui';
import { Select } from './Select';
import './MeetingAgentCenter.css';
import {MarkdownPreview} from './MarkdownPreview';
import {MeetingAutomation} from './MeetingAutomation';
import { RemoteExtensions, type InstalledExtension } from './RemoteExtensions';

type BuiltinSkill={id:string;version:string;ready:boolean;instructions?:string};
type View = 'skills' | 'plugins' | 'runs' | 'schedule' | 'assistant';
type TaskStatus = 'queued' | 'running' | 'blocked' | 'cancelling' | 'cancelled' | 'completed' | 'failed';
type Evidence = { recordId:string; segmentId:string; revision:number };
type Task = {kernelId?:string;timeline?:TaskMetric[];ledger?:TaskLedger;
  id:string; requestId:string; status:TaskStatus; createdAt:string; updatedAt:string; prompt:string;
  skill:{id:string;version:string;name?:string};
  progress?:{read:number;total:number;pagesRead?:number;totalPages?:number}; includeNotes?:boolean; plugins?:{id:string;name:string;version:string}[];
  sources:{recordId:string;title:string;transcriptRevision:number;minutesRevision:number}[];
  preview:string; result?:{summary:string;answers?:{text:string;evidence:Evidence[]}[];insufficientEvidence?:boolean;coverage?:{indexedMeetings:number;usedMeetings:number;usedEntries:number;truncated:boolean};decisions:{text:string;evidence:Evidence[]}[];actions:{text:string;owner?:string;evidence:Evidence[]}[]};
  citationExcerpts?:(Evidence & {startMs?:number;text:string;truncated?:boolean})[];
  error?:string; stale:boolean;
};
type RequestBody = { recordIds:string[]; prompt:string; requestId:string; scopeConfirmed:true;skillId:string;skillVersion:string;pluginVersions:Record<string,string>;pluginIds:string[];includeNotes:boolean;remoteToolsConfirmed:true };
type Submission = { body:RequestBody; attempted:boolean; conflict:boolean };
type Drawer = { kind:'skill'|'plugin'|'sources'|'confirm'|'task'; id?:string };
const navigation: readonly GlassTab<View>[] = [
  {id:'skills',label:'Skills',Icon:Stack},
  {id:'plugins',label:'插件',Icon:Plug},
  {id:'runs',label:'运行任务',Icon:ListChecks},
  {id:'schedule',label:'自动化',Icon:Lightning},
  {id:'assistant',label:'会议助手',Icon:Sparkle},
];
const labels:Record<TaskStatus,string> = {queued:'排队中',running:'整理中',blocked:'等待处理',cancelling:'正在取消',cancelled:'已取消',completed:'已完成',failed:'失败'};
const working = (task:Task) => ['queued','running','cancelling'].includes(task.status);
const safeMessages:Record<string,string> = {
  extension_disabled:'所选扩展已停用，请重新选择。', extension_version_changed:'扩展版本或权限已变更，请重新确认。',
  extension_not_found:'所选扩展已移除，请重新选择。',mcp_scope_required:'远程工具未获本次范围授权。',
  mcp_tool_failed:'远程工具调用失败，请检查连接。',mcp_connection_failed:'远程工具连接失败。',remote_unavailable:'远程服务暂不可用。',

  builtin_skill_validation_failed:'内置 Skill 样例未通过或回执已过期，请使用验证通过的版本。',
  agent_scope_required:'请确认会议读取范围及模型发送授权。',
  invalid_agent_request:'请检查会议范围与整理目标，最多选择 32 场会议，目标不超过 2000 字。',
  agent_scope_denied:'无权读取所选会议，请重新选择可访问的会议。',
  agent_source_unavailable:'所选会议资料已不可用，请重新核对会议范围。',
  agent_input_too_large:'所选会议文字超出本次处理上限，请减少会议数量后重新确认。',
  agent_request_conflict:'此请求标识已对应其他内容。请核对任务列表；本次不会另建请求。',
  minutes_not_configured:'纪要模型尚未配置，请先在模型设置中完成配置。',
  agent_failed:'本次整理未完成，请检查任务状态后重试。',
  invalid_agent_output:'模型结果未通过校验，本次没有保存为有效结果。',
  agent_timeout:'整理超时，请核对任务状态后重试。',
  agent_runtime_busy:'运行底座正被另一进程使用，请关闭重复实例后重试。',
  agent_storage_upgrade_required:'此目录含旧实验任务数据，请在处理旧数据后重启。',
  agent_model_changed:'模型配置已变化，请重新确认任务。',
  agent_child_failed:'部分会议整理失败，请核对材料后重试。',
  agent_budget_exceeded:'已达到本次调用预算，请缩小范围。',
  agent_pricing_unavailable:'模型价格未知，请核对预算设置。',
  agent_knowledge_changed:'知识来源有变化，请重新提问。',
  agent_sources_unread:'尚未读完所选会议，请重试。',
  agent_runtime_interrupted:'任务被中断，请核对结果后重试。',
  provider_unauthorized:'模型认证失败，请检查模型设置。',
  provider_rate_limited:'模型请求受限，请稍后重试。',
  provider_budget_exceeded:'模型额度不足，请检查服务商账户。',
  provider_tools_unsupported:'模型不支持所需工具。',
  provider_reasoning_unsupported:'模型不支持当前推理设置。',
  context_length_exceeded:'输入超过上下文限制，请减少会议数量。',
  llm_model_unavailable:'模型暂不可用，请检查模型设置。',
  llm_timeout:'模型请求超时，请稍后重试。',
  llm_connection_failed:'模型连接失败，请检查网络。',
  invalid_llm_response:'模型回复格式无效，请重试。',
  llm_stream_interrupted:'模型回复被中断，请重试。',
  mcp_result_too_large:'远程工具返回内容过大，请缩小查询范围。',
  agent_storage_unavailable:'任务存储暂不可用，请稍后重试。',
};
function safeError(error:unknown) {
  const code = typeof error === 'string' ? error : error instanceof ApiError ? error.code : '';
  if (safeMessages[code]) return safeMessages[code];
  if (error instanceof ApiError) {
    if (error.status === 401) return '登录已失效，请重新登录。';
    if (error.status === 403) return '没有执行此操作的权限。';
    if (error.status === 404) return '任务不存在或已不可访问，请刷新列表。';
    if (error.status === 429) return '请求较多，请稍后重试。';
  }
  return '服务暂时不可用，操作结果尚未确认。请刷新核对或使用原请求重试。';
}
function checkedTask(value:Task):Task {
  if (!value || typeof value.id !== 'string' || typeof value.requestId !== 'string' || !Object.hasOwn(labels,value.status) ||
      typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string' || typeof value.stale !== 'boolean' ||
      typeof value.skill?.id !== 'string' || typeof value.skill?.version !== 'string' || typeof value.prompt !== 'string' || typeof value.preview !== 'string' || !Array.isArray(value.sources) ||
      !value.sources.every(source => source && typeof source.recordId === 'string' && typeof source.title === 'string' && Number.isInteger(source.transcriptRevision) && Number.isInteger(source.minutesRevision))) throw new ApiError('invalid_response',502);
  if (value.result && (typeof value.result.summary !== 'string' || !Array.isArray(value.result.decisions) || !Array.isArray(value.result.actions) ||
      ![...value.result.decisions,...value.result.actions].every(item => item && typeof item.text === 'string' && Array.isArray(item.evidence) && item.evidence.every(evidence =>
        evidence && typeof evidence.recordId === 'string' && value.sources.some(source=>source.recordId===evidence.recordId) && typeof evidence.segmentId === 'string' && Number.isInteger(evidence.revision))))) throw new ApiError('invalid_response',502);
  return value;
}
function sameRequest(task:Task,body:RequestBody) {
  const ids=task.sources.map(source=>source.recordId).sort(),selected=[...body.recordIds].sort();
  return task.prompt===body.prompt && task.skill.id===body.skillId && task.skill.version===body.skillVersion && (task.plugins||[]).every(item=>body.pluginVersions[item.id]===item.version) && Boolean(task.includeNotes)===body.includeNotes && JSON.stringify((task.plugins||[]).map(item=>item.id).sort())===JSON.stringify([...body.pluginIds].sort()) && ids.length===selected.length && ids.every((id,index)=>id===selected[index]);
}
function when(value:string) {
  const date=new Date(value);
  return Number.isNaN(date.valueOf())?'时间未知':date.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
}
function EvidenceLinks({items,task,open}:{items:Evidence[];task:Task;open:(id:string,reference?:KnowledgeReference)=>void}) {
  const [selected,setSelected]=useState(-1);
  const item=items[selected];
  const excerpt=item&&task.citationExcerpts?.find(row=>row.recordId===item.recordId&&row.segmentId===item.segmentId&&row.revision===item.revision);
  const source=item&&task.sources.find(row=>row.recordId===item.recordId);
  const seconds=Math.floor((excerpt?.startMs||0)/1000);
  return <div className="ma-evidence">{items.map((ref,index)=><button type="button" key={[ref.recordId,ref.segmentId,ref.revision,index].join(':')}
    onClick={()=>setSelected(index===selected?-1:index)} aria-expanded={selected===index} title={'片段 '+ref.segmentId}>
    <FileText size={12}/><span>{task.sources.find(row=>row.recordId===ref.recordId)?.title||'来源会议'} · 原文引用 · v{ref.revision}</span>
  </button>)}
  {item&&source&&<div className="ma-citation">
    <strong>任务生成时的原文 · v{item.revision}{excerpt?.startMs!==undefined?' · '+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0'):''}</strong>
    <p className="ma-preserve">{excerpt?excerpt.text+(excerpt.truncated?'…':''):'当前详情未包含该片段，请打开来源会议核对版本。'}</p>
    <button type="button" onClick={()=>open(item.recordId,source.minutesRevision>0?{minutesRevision:source.minutesRevision,transcriptRevision:source.transcriptRevision,evidence:[{segmentId:item.segmentId,revision:item.revision}]}:undefined)}>打开来源会议<ArrowUpRight size={12}/></button>
  </div>}
  </div>;
}
function TaskContent({task,open}:{task:Task;open:(id:string,reference?:KnowledgeReference)=>void}) {
  return <>
    <div className="ma-task-state"><span className={`ma-state ${task.status}`}>{labels[task.status]}</span><span>{task.skill.name||'会议复盘'} · {task.sources.length} 场会议</span></div>
    {task.stale&&<FeedbackNotice key={`${task.id}:stale`} message="会议内容已有更新，请核对引用版本与当前原文。"/>}
    {task.error&&<FeedbackNotice key={task.id+':'+task.error} message={safeError(task.error)} error/>}
    {working(task)&&task.progress&&<p className="ma-read-progress">已读取 {task.progress.read}/{task.progress.total} 场会议{(task.progress.totalPages||0)>task.progress.total?` · ${task.progress.pagesRead||0}/${task.progress.totalPages} 页`:""}，正在整理。</p>}<section><h3>整理目标</h3><p className="ma-preserve">{task.prompt}</p></section>
    <section><h3>会议范围</h3><div className="ma-sources">{task.sources.map(source=><button type="button" key={source.recordId} onClick={()=>open(source.recordId)}><FileText size={15}/><span>{source.title}<small>转录 v{source.transcriptRevision} · 纪要 v{source.minutesRevision}</small></span><ArrowUpRight size={13}/></button>)}</div></section>
    {task.result?.answers?<KnowledgeAnswer task={task} open={open}/>:task.result?<section className="ma-result"><h3>独立整理结果</h3><MarkdownPreview text={task.result.summary}/><h4>决策</h4>{task.result.decisions.length?task.result.decisions.map((item,index)=><article key={index}><MarkdownPreview text={item.text}/><EvidenceLinks items={item.evidence} task={task} open={open}/></article>):<p className="ma-muted">本次没有形成决策条目。</p>}<h4>行动候选</h4>{task.result.actions.length?task.result.actions.map((item,index)=><article key={index}><p>{item.text}{item.owner&&<span className="ma-owner"> · {item.owner}</span>}</p><EvidenceLinks items={item.evidence} task={task} open={open}/></article>):<p className="ma-muted">本次没有形成行动候选。</p>}<p className="ma-result-note">结果独立保存，行动候选待人工确认。</p></section>:
      task.preview?<section><h3>{working(task)?'正在生成草稿':'未完成的草稿'}</h3><div className="ma-preview" aria-live="polite"><MarkdownPreview text={task.preview}/></div></section>:
      <p className="ma-empty-inline" role="status">{task.status==='queued'?'任务已进入队列。':task.status==='running'?'正在读取会议文字，等待首段结果…':task.status==='cancelling'?'已请求取消，等待服务确认…':task.status==='cancelled'?'任务已取消，没有生成有效结果。':task.status==='completed'?'任务已完成，但服务未返回可展示结果，请刷新核对。':task.status==='blocked'?'任务等待处理，请查看提示后重新确认。':'本次没有生成有效结果。'}</p>}
    <TaskTimeline timeline={task.timeline} ledger={task.ledger} kernelId={task.kernelId}/>
  </>;
}
export default function MeetingAgentCenter({isVisible=true,titleChanged,automationChanged,records,openRecord,footerTarget,tasksTarget,openContext}:{isVisible?:boolean;titleChanged?:(title:string)=>void;automationChanged?:(active:boolean)=>void;records:RecordListItem[];openRecord:(id:string)=>void;footerTarget?:HTMLElement|null;tasksTarget?:HTMLElement|null;openContext?:()=>void}) {
  const [extensions,setExtensions]=useState<InstalledExtension[]>([]),[extensionRefresh,setExtensionRefresh]=useState(0),[extensionError,setExtensionError]=useState('');
  const [builtins,setBuiltins]=useState<BuiltinSkill[]>([]);
  const builtin=builtins.find(item=>item.id==='meeting-review');
  const [skillId,setSkillId]=useState('meeting-review'),[pluginIds,setPluginIds]=useState<string[]>([]),[includeNotes,setIncludeNotes]=useState(false);
  useEffect(()=>{let active=true;api<{extensions:InstalledExtension[];builtinSkills?:BuiltinSkill[]}>('/extensions').then(value=>{if(active){setExtensions(value.extensions);setBuiltins(value.builtinSkills||[]);setExtensionError('');}}).catch(()=>{if(active)setExtensionError('暂时无法读取扩展，请重试。');});return()=>{active=false;};},[extensionRefresh]);
  const [view,setView]=useState<View>(()=>{try{return sessionStorage.getItem('lingji:git-open-config')==='1'?'schedule':'skills';}catch{return 'skills';}}),[drawer,setDrawer]=useState<Drawer|null>(null);
  useEffect(()=>{if(isVisible)titleChanged?.(navigation.find(item=>item.id===view)?.label||'扩展与助手');},[view,titleChanged,isVisible]);
  useEffect(()=>automationChanged?.(isVisible&&view==='schedule'),[view,automationChanged,isVisible]);
  const [tasks,setTasks]=useState<Task[]>([]),[loading,setLoading]=useState(true),[loadError,setLoadError]=useState(''),[detailError,setDetailError]=useState('');
  type HistoryPage={counts:Record<string,number>;ids:string[];page:number};
  const [history,setHistory]=useState<HistoryPage>();
  const [taskPage,setTaskPage]=useState(0);
  const [filter,setFilter]=useState('all'),[activeId,setActiveId]=useState(''),[refresh,setRefresh]=useState(0);
  const [selected,setSelected]=useState<string[]>([]),[draftSelected,setDraftSelected]=useState<string[]>([]),[prompt,setPrompt]=useState('');
  const [pending,setPendingState]=useState<Submission|null>(null),[confirmed,setConfirmed]=useState(false),[posting,setPosting]=useState(false),[submitError,setSubmitError]=useState(''),[cancelling,setCancelling]=useState('');
  useEffect(()=>{if(!isVisible)setDrawer(null);},[isVisible]);
  const sectionRef=useRef<HTMLElement>(null),runTable=useRef<HTMLDivElement>(null);
  const pendingRef=useRef<Submission|null>(null),tasksRef=useRef<Task[]>([]),mounted=useRef(true),mutation=useRef<AbortController|null>(null),detailRequest=useRef<AbortController|null>(null);
  const chosen=records.filter(record=>selected.includes(record.id)),active=tasks.find(task=>task.id===(drawer?.kind==='task'?drawer.id:activeId));
  const available=records.filter(record=>record.capture!=='recording'&&record.segments>0);
  function setPending(next:Submission|null) { pendingRef.current=next;setPendingState(next); }
  function storeTasks(next:Task[]) { if(JSON.stringify(tasksRef.current)===JSON.stringify(next))return;tasksRef.current=next;setTasks(next); }
  function upsert(task:Task) { storeTasks([task,...tasksRef.current.filter(item=>item.id!==task.id)].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))); }
  useEffect(()=>{
    if(pendingRef.current)return;
    setPluginIds(ids=>ids.filter(id=>extensions.some(item=>item.id===id&&item.type==='mcp'&&item.enabled)));
    setSkillId(id=>id==='meeting-review'||extensions.some(item=>item.id===id&&item.type==='skill'&&item.enabled)?id:'meeting-review');
  },[extensions,pending]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;mutation.current?.abort();detailRequest.current?.abort();};},[]);
  useEffect(()=>{
    if (pendingRef.current) return;
    setSelected(ids=>ids.filter(id=>records.some(record=>record.id===id&&record.capture!=='recording'&&record.segments>0)));
  },[records]);
  useEffect(()=>{
    if(!isVisible)return;
    let stopped=false,timer:ReturnType<typeof setTimeout>,controller:AbortController|null=null,failures=0,nextFull=0;
    async function poll() {
      if (document.visibilityState==='hidden') {timer=setTimeout(()=>void poll(),30000);return;}
      controller=new AbortController();
      try {
        const running=tasksRef.current.filter(working).map(task=>task.id);
        const partial=running.length>0&&running.length<=32&&Date.now()<nextFull&&!pendingRef.current;
        const pendingId=pendingRef.current?.attempted?pendingRef.current.body.requestId:undefined;
        const query=partial?'&ids='+running.join(','):'&page='+taskPage+'&filter='+filter+(pendingId?'&requestId='+encodeURIComponent(pendingId):'');
        const data=await api<{tasks:Task[];history?:HistoryPage}>(`/agent/tasks?view=summary${query}${activeId?'&detail='+encodeURIComponent(activeId):''}`,'GET',undefined,controller.signal);
        if (!Array.isArray(data.tasks)) throw new ApiError('invalid_response',502);
        const received=data.tasks.map(checkedTask);
        if(!partial)nextFull=Date.now()+15000;
        const next=(partial?[...received,...tasksRef.current.filter(task=>!running.includes(task.id)&&!received.some(item=>item.id===task.id))]:received).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
        if (stopped) return;
        if (!partial) {
          setHistory(data.history);
          if (data.history && data.history.page !== taskPage) setTaskPage(data.history.page);
        } else if (received.some(task=>!working(task))) nextFull=0;
        storeTasks(next);setLoading(false);setLoadError('');failures=0;
        const submission=pendingRef.current,existing=submission?.attempted?next.find(task=>task.requestId===submission.body.requestId):undefined;
        if (submission&&existing) {
          if (sameRequest(existing,submission.body)) {setActiveId(existing.id);setPending(null);setSubmitError('');setDrawer(current=>current?.kind==='confirm'?null:current);}
          else {setSubmitError(safeMessages.agent_request_conflict);setPending({...submission,conflict:true});}
        }
      } catch(error) {
        if (!stopped) {setLoading(false);setLoadError(safeError(error));failures++;}
      }
      if (!stopped) timer=setTimeout(()=>void poll(),failures?Math.min(30000,2000*2**Math.min(failures,4)):tasksRef.current.some(working)?1000:15000);
    }
    void poll();
    return()=>{stopped=true;clearTimeout(timer);controller?.abort();};
  },[refresh,activeId,isVisible,filter,taskPage]);
  useEffect(()=>{const open=()=>setView('schedule');window.addEventListener('lingji:git-configure',open);return()=>window.removeEventListener('lingji:git-configure',open);},[]);
  function changeTaskPage(page:number){setTaskPage(page);const node=runTable.current,root=node?.closest<HTMLElement>('.workspace-scroll');if(node&&root)root.scrollTop+=node.getBoundingClientRect().top-root.getBoundingClientRect().top;node?.focus({preventScroll:true});}
  function navigate(next:View) { setView(next);setDrawer(null);setDetailError('');setFilter('all');setTaskPage(0);sectionRef.current?.closest<HTMLElement>('.workspace-scroll')?.scrollTo({top:0,behavior:'instant'}); }
  function showSources() {setDraftSelected(selected);setDrawer({kind:'sources'});}
  async function showTask(id:string) {
    detailRequest.current?.abort();const controller=new AbortController();detailRequest.current=controller;
    setActiveId(id);setDetailError('');setDrawer({kind:'task',id});
    if(activeId!==id||tasksRef.current.some(item=>item.id===id&&item.result))return;
    try {const task=checkedTask(await api<Task>(`/agent/tasks/${encodeURIComponent(id)}`,'GET',undefined,controller.signal));if(mounted.current&&!controller.signal.aborted)upsert(task);}
    catch(error){if(mounted.current&&!controller.signal.aborted)setDetailError(safeError(error));}
  }
  function prepare() {
    setSubmitError('');
    if (!pending) {
      if (!chosen.length||chosen.length>32||prompt.trim().length<1||prompt.trim().length>2000) return;
      if (!globalThis.crypto?.randomUUID) {setSubmitError('当前环境无法生成安全请求标识，请在受支持的浏览器或客户端中重试。');return;}
      setPending({body:{recordIds:chosen.map(record=>record.id),prompt:prompt.trim(),requestId:crypto.randomUUID(),scopeConfirmed:true,skillId,skillVersion:skillId==='meeting-review'?'1.0.0':extensions.find(item=>item.id===skillId)?.version||'',pluginVersions:Object.fromEntries(extensions.filter(item=>pluginIds.includes(item.id)).map(item=>[item.id,item.version])),pluginIds,includeNotes,remoteToolsConfirmed:true},attempted:false,conflict:false});
      setConfirmed(false);
    }
    setDrawer({kind:'confirm'});
  }
  async function submit() {
    const submission=pendingRef.current;
    if (!submission||!confirmed||posting||submission.conflict) return;
    const controller=new AbortController();mutation.current=controller;setPosting(true);setSubmitError('');setPending({...submission,attempted:true});
    try {
      const task=checkedTask(await api<Task>('/agent/tasks','POST',submission.body,controller.signal));
      if (!mounted.current) return;
      if(task.requestId!==submission.body.requestId||!sameRequest(task,submission.body))throw new ApiError('agent_request_conflict',409);
      upsert(task);setActiveId(task.id);setPending(null);setDrawer(null);setView('assistant');setRefresh(value=>value+1);
    } catch(error) {
      if(mounted.current&&!controller.signal.aborted&&pendingRef.current?.body.requestId===submission.body.requestId){setSubmitError(safeError(error));if(error instanceof ApiError&&error.status>=400&&error.status<500&&error.code!=='agent_request_conflict'){setPending(null);setConfirmed(false);setDrawer({kind:'sources'});setDraftSelected(selected);}else if(error instanceof ApiError&&error.code==='agent_request_conflict')setPending({...submission,attempted:true,conflict:true});}
    } finally {if(mounted.current)setPosting(false);if(mutation.current===controller)mutation.current=null;}
  }
  async function cancel(task:Task) {
    if(cancelling||!['queued','running','blocked'].includes(task.status))return;
    setCancelling(task.id);setDetailError('');
    try{const next=checkedTask(await api<Task>(`/agent/tasks/${encodeURIComponent(task.id)}/cancel`,'POST',{}));if(mounted.current){upsert(next);setRefresh(value=>value+1);}}
    catch(error){if(mounted.current)setDetailError(safeError(error));}
    finally{if(mounted.current)setCancelling('');}
  }
  const visible=history?tasks.filter(task=>history.ids.includes(task.id)):tasks.filter(task=>filter==='all'||(filter==='active'?working(task):filter==='attention'?['blocked','failed'].includes(task.status):task.status==='completed'));
  const total=history?.counts[filter]??visible.length;
  const lastPage=Math.max(0,Math.ceil(total/20)-1),currentPage=Math.min(history?.page??taskPage,lastPage);
  const drawerTitle=drawer?.kind==='skill'?'会议复盘':drawer?.kind==='plugin'?'会议资料':drawer?.kind==='sources'?'选择会议':drawer?.kind==='confirm'?'确认运行':'任务详情';
  const pendingTitles=pending?.body.recordIds.map(id=>({id,title:records.find(record=>record.id===id)?.title||'所选会议'}))||[];
  return <section ref={sectionRef} className="meeting-agent-center" aria-label="扩展中心">
    <h1 className="studio-page-title">扩展与助手</h1><header className="ma-heading">
      <SectionNavigation tabs={navigation} value={view} change={navigate} className="ma-navigation studio-section-tabs" label="扩展中心导航"/>
      {view==='runs'&&<Button onClick={()=>navigate('assistant')}><Plus size={16}/>新建任务</Button>}
    </header>
    {extensionError&&<FeedbackNotice key={extensionError} message={extensionError} error action={{label:'重试',run:()=>setExtensionRefresh(value=>value+1)}}/>}
    {view==='skills'&&<><div className="ma-toolbar"><h2>内置 Skill <span>1</span></h2></div><article className="ma-capability ma-skill-row"><div className="ma-icon"><Stack size={22}/></div><button type="button" className="ma-item-name" onClick={()=>setDrawer({kind:'skill'})}><strong>会议复盘</strong></button><span className="ma-muted">v1.0.0</span><span className="ma-state">{builtin?.ready===true?'已验证':builtin?.ready===false?'待验证':'加载中'}</span><Button variant="ghost" aria-label="查看会议复盘" onClick={()=>setDrawer({kind:'skill'})}><CaretRight size={17}/></Button></article><RemoteExtensions type="skill" items={extensions.filter(item=>item.type==='skill')} changed={()=>setExtensionRefresh(value=>value+1)}/></>}
    {view==='plugins'&&<><div className="ma-toolbar"><h2>内置工具 <span>1</span></h2></div><article className="ma-capability"><div className="ma-icon"><FileText size={22}/></div><button type="button" className="ma-item-name" onClick={()=>setDrawer({kind:'plugin'})}><strong>会议资料</strong><span>只读本次选择的会议文字与来源引用。</span></button><span className="ma-muted">聆记</span><span className="ma-state">按任务授权</span><Button variant="ghost" aria-label="查看会议资料工具" onClick={()=>setDrawer({kind:'plugin'})}><CaretRight size={17}/></Button></article><div className="ma-permission"><ShieldCheck size={20}/><div><strong>运行前确认会议范围</strong><p>不读取其他会议，不修改纪要，不对外写入。</p></div></div><RemoteExtensions type="mcp" items={extensions.filter(item=>item.type==='mcp')} changed={()=>setExtensionRefresh(value=>value+1)}/></>}
    {view==='schedule'&&<MeetingAutomation active={isVisible&&view==='schedule'} extensions={extensions} footerTarget={footerTarget} tasksTarget={tasksTarget}/>}
    {view==='runs'&&<>
      <div className="ma-run-summary">{[{name:'进行中',count:history?.counts.active??tasks.filter(working).length},{name:'等待处理',count:history?.counts.attention??tasks.filter(task=>['blocked','failed'].includes(task.status)).length},{name:'已完成',count:history?.counts.completed??tasks.filter(task=>task.status==='completed').length}].map(item=><div key={item.name}><span>{item.name}</span><strong>{loading?'—':item.count}</strong></div>)}</div>
      <div className="ma-toolbar"><h2>全部任务 <span>{loading?'':history?.counts.all??tasks.length}</span></h2><div className="ma-tools"><Select menuMinWidth={168} label="筛选任务状态" value={filter} onChange={value=>{setFilter(value);setTaskPage(0);}} options={[{value:'all',label:'全部状态'},{value:'active',label:'进行中'},{value:'attention',label:'等待处理'},{value:'completed',label:'已完成'}]}/><Button variant="ghost" aria-label="刷新任务" onClick={()=>setRefresh(value=>value+1)}><ArrowClockwise size={16}/></Button></div></div>
      {loadError&&<FeedbackNotice key={loadError} message={loadError} error action={{label:'重试',run:()=>setRefresh(value=>value+1)}}/>}
      {loading?<div className="ma-empty" role="status">正在加载任务…</div>:!visible.length?<div className="ma-empty"><Stack size={30}/><h2>{(history?.counts.all??tasks.length)?'没有匹配的任务':loadError?'暂时无法读取任务':'还没有运行任务'}</h2><p>{loadError?'恢复连接后刷新列表。':'选择会议和整理目标，开始第一次复盘。'}</p>{!loadError&&<Button onClick={()=>navigate('assistant')}>新建任务<ArrowRight size={15}/></Button>}</div>:<div className="ma-run-table" ref={runTable} tabIndex={-1}><div className="ma-table-head"><span>任务</span><span>状态</span><span>会议范围</span><span>更新时间</span><span/></div>{(history?visible:visible.slice(currentPage*20,(currentPage+1)*20)).map(task=><button type="button" className="ma-run-row" key={task.id} onClick={()=>void showTask(task.id)}><div><strong title={task.prompt}>{task.prompt}</strong><span>{task.skill.name||'会议复盘'}{task.stale?' · 来源已更新':''}</span></div><span className={`ma-state ${task.status}`}>{labels[task.status]}</span><span>{task.sources.length} 场会议</span><time dateTime={task.updatedAt}>{when(task.updatedAt)}</time><CaretRight size={16}/></button>)}</div>}
    </>}
    {view==='runs'&&total>20&&<nav className="history-pagination" aria-label="运行任务分页"><Button variant="ghost" disabled={currentPage===0} onClick={()=>changeTaskPage(currentPage-1)}>上一页</Button><span aria-live="polite">第 {currentPage+1} / {lastPage+1} 页</span><Button variant="ghost" disabled={currentPage===lastPage} onClick={()=>changeTaskPage(currentPage+1)}>下一页</Button></nav>}
    {view==='assistant'&&<div className="ma-assistant">
      <div className="ma-assistant-start"><div className="ma-assistant-mark"><Sparkle size={28}/></div><h2>从讨论到下一步</h2></div>
      <form className="ma-composer" onSubmit={event=>{event.preventDefault();prepare();}}><div className="ma-composer-tools"><Button type="button" disabled={Boolean(pending)} onClick={showSources}><FileText size={16}/>{chosen.length?`${chosen.length} 场会议`:'选择会议'}<CaretRight size={14}/></Button><Select label="使用 Skill" disabled={Boolean(pending)} value={skillId} onChange={setSkillId} options={[{value:'meeting-review',label:'会议复盘'},...extensions.filter(item=>item.type==='skill'&&item.enabled).map(item=>({value:item.id,label:item.name}))]}/></div><textarea aria-label="整理目标" maxLength={2000} placeholder="希望从这些会议中整理什么？" value={prompt} disabled={Boolean(pending)} onChange={event=>setPrompt(event.target.value)}/><div className="ma-composer-bottom"><span>{pending?'保留上次确认的会议与目标':`只读会议文字 · ${prompt.length}/2000`}</span><Button variant="primary" type="submit" disabled={posting||skillId==='meeting-review'&&builtin?.ready===false||(!pending&&(!chosen.length||chosen.length>32||!prompt.trim()))}>{pending?'继续确认':'确认运行'}<ArrowRight size={16}/></Button></div></form>
      <div className="ma-extension-scope"><div className="ma-prompt-templates">{['整理共识、决策和下一步','梳理风险、分歧与待确认事项','核对每项决策的依据'].map(value=><Button key={value} disabled={Boolean(pending)} onClick={()=>setPrompt(value)}>{value}</Button>)}</div>
        <label className="checkbox-label"><input type="checkbox" disabled={Boolean(pending)} checked={includeNotes} onChange={event=>setIncludeNotes(event.target.checked)}/><span>读取已保存的随手笔记<small>默认只读取会议文字；笔记仅用于本次独立分析</small></span></label>
        {extensions.filter(item=>item.type==='mcp'&&item.enabled).map(item=><label className="checkbox-label" key={item.id}><input type="checkbox" disabled={Boolean(pending)||(!pluginIds.includes(item.id)&&pluginIds.length>=3)} checked={pluginIds.includes(item.id)} onChange={event=>setPluginIds(ids=>event.target.checked?[...ids,item.id]:ids.filter(id=>id!==item.id))}/><span>{item.name}<small>允许本次任务将必要的所选文字发送至 {item.url}，调用已批准的只读工具</small></span></label>)}
      </div>
      {!available.length&&<p className="ma-empty-inline">当前目录暂无可读取的会议文字。请先完成一场会议的转录。</p>}
      {!!chosen.length&&<div className="ma-selected-sources">{chosen.map(record=><button type="button" key={record.id} onClick={()=>openRecord(record.id)}><FileText size={13}/>{record.title}<ArrowUpRight size={12}/></button>)}</div>}
      {submitError&&!drawer&&<FeedbackNotice key={submitError} message={submitError} error/>}
      {active&&<div className="ma-active-task"><div className="ma-result-heading"><h2>当前任务</h2><Button onClick={()=>{setSelected(active.sources.map(source=>source.recordId));setSkillId(active.skill.id);setIncludeNotes(Boolean(active.includeNotes));setPluginIds([]);setPrompt('');}}>用这些会议新提问</Button><Button variant="ghost" onClick={()=>void showTask(active.id)}>查看详情<CaretRight size={15}/></Button></div>{detailError&&<FeedbackNotice key={detailError} message={detailError} error/>}<TaskContent task={active} open={openRecord}/>{['queued','running','blocked'].includes(active.status)&&<div className="ma-task-actions"><Button disabled={Boolean(cancelling)} onClick={()=>void cancel(active)}><Stop size={14}/>{cancelling===active.id?'正在请求取消…':'取消任务'}</Button></div>}</div>}
    </div>}
    {isVisible&&drawer&&<div className="ma-layer"><Modal title={drawerTitle} explicitCloseOnly={posting} onClose={()=>{if(!posting)setDrawer(null);}}>
      <div className="ma-drawer-content" tabIndex={0} aria-label="任务详情滚动区">
        {drawer.kind==='skill'&&<MarkdownPreview text={builtin?.instructions||'## 能力\n\n整理会议共识、决策与行动候选，保留来源引用。\n\n## 权限\n\n- 只读本次选择的会议文字\n- 使用已配置的纪要模型\n- 保存独立结果，不改写原纪要'}/>}
        {drawer.kind==='plugin'&&<><div className="ma-identity"><div className="ma-icon"><FileText size={24}/></div><div><strong>会议资料</strong><span>聆记内置 · 只读工具</span></div></div><section><h3>读取范围</h3><p>仅限当前账户在任务中选择的会议转录、纪要文字及来源引用。</p></section><section><h3>能力边界</h3><p>不读取原始音频，不访问其他会议，不修改纪要，不对外写入。</p></section></>}
        {drawer.kind==='sources'&&<>{submitError&&<FeedbackNotice key={submitError} message={submitError} error/>}<p className="ma-muted">选择 1–32 场已有转录的会议。</p><div className="ma-source-list">{records.map(record=>{const disabled=record.capture==='recording'||record.segments===0||(!draftSelected.includes(record.id)&&draftSelected.length>=32);return <label key={record.id} className={disabled?'is-disabled':''}><input type="checkbox" disabled={disabled} checked={draftSelected.includes(record.id)} onChange={()=>setDraftSelected(ids=>ids.includes(record.id)?ids.filter(id=>id!==record.id):[...ids,record.id])}/><FileText size={18}/><span><strong>{record.title}</strong><small>{record.capture==='recording'?'正在记录，完成后可选':record.segments?`${record.segments} 段转录 · ${record.hasMinutes?'已有纪要':'尚无纪要'}`:'尚无转录文字'}</small></span></label>;})}</div>{!records.length&&<div className="ma-empty">当前目录没有会议</div>}</>}
        {drawer.kind==='confirm'&&pending&&<><section><h3>整理目标</h3><p className="ma-preserve">{pending.body.prompt}</p></section><section><h3>会议范围 <span>{pendingTitles.length}</span></h3><div className="ma-confirm-sources">{pendingTitles.map(record=><div key={record.id}><FileText size={16}/>{record.title}</div>)}</div></section><section><h3>使用能力</h3><dl className="ma-properties"><div><dt>Skill</dt><dd>{pending.body.skillId==='meeting-review'?'会议复盘':extensions.find(item=>item.id===pending.body.skillId)?.name||'已选 Skill'} · {pending.body.skillVersion.slice(0,12)}</dd></div><div><dt>读取</dt><dd>所选会议文字与引用{pending.body.includeNotes?'、随手笔记':''}</dd></div><div><dt>模型</dt><dd>已配置的纪要模型</dd></div><div><dt>输出</dt><dd>独立结果，不改纪要{pending.body.pluginIds.length?'；允许所选远程只读工具接收本次文字':'，不调用远程插件'}</dd></div></dl></section>{!!pending.body.pluginIds.length&&<section className="ma-confirm-plugins"><h3>本次允许的远程工具</h3><ul>{pending.body.pluginIds.map(id=>{const item=extensions.find(value=>value.id===id);return <li key={id}><strong>{item?.name||'所选插件'}</strong><p>{item?.url}</p><small>{item?.approvedTools?.join('、')} · 版本 {pending.body.pluginVersions[id]?.slice(0,12)}</small></li>;})}</ul></section>}<label className="ma-consent"><input type="checkbox" checked={confirmed} disabled={posting||pending.attempted} onChange={event=>setConfirmed(event.target.checked)}/><span>确认只读以上范围，并发送到已配置的纪要模型{pending.body.pluginIds.length?'及本次选择的远程工具':''}进行整理。</span></label>{submitError&&<FeedbackNotice key={submitError} message={submitError} error/>}{pending.attempted&&<p className="ma-muted ma-retry-note">重试会复用同一请求。放弃重试不会取消服务端可能已收到的任务；请先核对运行任务，避免重复运行。</p>}</>}
        {drawer.kind==='task'&&<>{detailError&&<FeedbackNotice key={detailError} message={detailError} error/>}{active?<TaskContent task={active} open={openRecord}/>:!detailError&&<p className="ma-empty-inline" role="status">正在读取任务…</p>}</>}
      </div>
      <div className="ma-drawer-footer">
        {['skill','plugin'].includes(drawer.kind)&&<Button variant="primary" onClick={()=>navigate('assistant')}>在会议助手中使用<ArrowRight size={15}/></Button>}
        {drawer.kind==='sources'&&<><span className="ma-muted">已选 {draftSelected.length}/32 场</span><Button variant="primary" disabled={!draftSelected.length} onClick={()=>{setSelected(draftSelected);setDrawer(null);}}>确认选择</Button></>}
        {drawer.kind==='confirm'&&pending&&<>{pending.attempted?<Button disabled={posting} onClick={()=>{setPending(null);setConfirmed(false);setSubmitError('');setDrawer(null);}}>放弃重试并编辑</Button>:<Button disabled={posting} onClick={()=>{setPending(null);setConfirmed(false);setDrawer(null);}}>返回编辑</Button>}<Button variant="primary" disabled={!confirmed||posting||pending.conflict} onClick={()=>void submit()}>{posting?'正在提交…':pending.attempted?'使用原请求重试':'确认并开始'}</Button></>}
        {drawer.kind==='task'&&active&&<><Button onClick={()=>{setRefresh(value=>value+1);void showTask(active.id);}}>刷新任务</Button>{['queued','running','blocked'].includes(active.status)&&<Button disabled={Boolean(cancelling)} onClick={()=>void cancel(active)}><Stop size={14}/>{cancelling===active.id?'正在请求取消…':'取消任务'}</Button>}</>}
      </div>
    </Modal></div>}
  </section>;
}
