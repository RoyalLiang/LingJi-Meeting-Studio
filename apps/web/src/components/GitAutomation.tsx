import {type TaskMetric,type TaskLedger} from './TaskTimeline';
import {createPortal} from 'react-dom';
import {useCallback,useEffect,useId,useRef,useState} from 'react';
import {GitBranch,Check,Spinner,WarningCircle,FolderSimple,CaretDown,CaretRight} from '@phosphor-icons/react';
import {api,ApiError,messageOf,getAuthGeneration} from '../api';
import {Button,Modal} from './ui';
import {CapabilitySwitch} from './CapabilitySwitch';
import {Select} from './Select';
import {ExternalLink} from './ExternalLink';
import {FeedbackNotice} from './FeedbackNotice';
import type {InstalledExtension} from './RemoteExtensions';
import {MarkdownPreview} from './MarkdownPreview';
import {gitSyncStatus,invalidateGitSyncStatus} from '../git-sync-feed';
import './GitAutomation.css';
import {TaskHistory} from './TaskHistory';

type Project={id:number;name:string;path:string;default_branch:string};
type Mapping={workspaceId:string;projectId:number};
type Alias={name:string;projectId:number};
type Exchange={id?:string;question:string;options?:string[];answer?:string};
export type GitJob={canRestoreArchive?:boolean;requiresScopeReview?:boolean;canRetryWithFeedback?:boolean;kernelId?:string;timeline?:TaskMetric[];ledger?:TaskLedger;progress?:{read:number;total:number;pagesRead?:number;totalPages?:number};activity?:{state:'queued'|'running';reason?:'recording'|'capacity';kind?:'model'|'compaction';startedAt:number};conversation?:Exchange[];managed?:boolean;interaction?:{id:string;question:string;options:string[]};preview?:string;id:string;recordId:string;title:string;status:string;phase:string;error?:string;project?:Project;basis?:string;minutesRevision?:number;transcriptRevision?:number;branch?:string;baseBranch?:string;mode?:string;commit?:string;url?:string;createdAt:string;updatedAt:string};
type Policy={configured:boolean;enabled:boolean;root?:string;group?:{id:number;full_path:string};projects?:Project[];prompt?:string;skillId?:string;skillVersion?:string;skillIds?:string[];skillVersions?:Record<string,string>;pluginIds?:string[];mappings?:Mapping[];aliases?:Alias[];directory?:string;mode?:string;timezone?:string;includeNotes?:boolean;includeEvidence?:boolean;hasToken?:boolean;recent:GitJob[]};
type Match={recordId:string;title:string;status:string;basis?:string;reason?:string;project?:Project};
type Workspace={id:string;name:string};
const base='/integrations/git-sync';
const labels:Record<string,string>={queued:'排队中',running:'同步中',waiting:'等待回复',paused:'已暂停',succeeded:'已同步',failed:'同步失败',blocked:'待你确认',unknown:'结果待核对',superseded:'已由新快照接替'};
const phases=['resolve','prepare','organize','commit','merge','done'];
const steps=['确认项目归属','读取纪要与引用','按指令整理归档','提交归档分支','创建合并请求并核对'];
const active=(job:GitJob)=>['queued','running','waiting'].includes(job.status);
const errorText=(code?:string)=>code?messageOf(new ApiError(code,502)):'';
export const gitSyncError=(code?:string)=>({git_target_unclear:'标题中没有明确的项目或场地，且未绑定指定 Workspace。',git_target_conflict:'标题匹配多个项目，或与 Workspace 目标冲突。',git_target_unavailable:'目标项目不再可见，或已移出 root 分组。',git_target_changed:'目标项目或 root 分组已变化，请重新检查。',git_rule_changed:'同步设置已变更，请检查范围后重新发起。',git_source_changed:'纪要或归属已变化，请检查新版本后重新发起。',git_source_unavailable:'会议已删除或过期，已停止后续同步。',git_write_forbidden:'当前凭据没有仓库写入权限，请更新连接后重试。',git_result_unknown:'远端结果不确定；重试时会先核对已有提交和合并请求。',git_write_conflict:'远端文件或分支有冲突，已停止写入，请核对仓库。',git_archive_exists:'归档路径已有文件，为保留人工内容已停止写入。',invalid_agent_output:'模型返回格式不完整，已尝试纠正；请检查模型与 Skill 后重试。',git_agent_archive_required:'Skill 尚未完成仓库归档，请检查执行记录后重试。',git_scope_changed:'Agent 尝试改变已指定的写入方式或目录，已停止。',git_agent_failed:'Agent 整理未完成，请检查模型、Skill 和 MCP 后重试。',git_agent_timeout:'整理超过本次时限，已有进度保留，请重试。',git_rate_limited:'仓库服务请求过于频繁，请稍后重试。'} as Record<string,string>)[code||'']||errorText(code);

const replyDrafts=new Map<string,string>();let draftOwner=-1;
function draftKey(job:GitJob){const owner=getAuthGeneration();if(owner!==draftOwner){replyDrafts.clear();draftOwner=owner;}return `${job.id}:${job.interaction?.id||''}`;}
export function GitTask({job,close,changed}:{job:GitJob;close:()=>void;changed:(job:GitJob)=>void}){
  const replyId=useId(),questionRef=useRef<HTMLDivElement|null>(null);
  useEffect(()=>{questionRef.current?.scrollIntoView({block:'nearest'});},[job.interaction?.id]);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[answer,setAnswer]=useState(''),[clock,setClock]=useState(Date.now),[allConversation,setAllConversation]=useState(false);
  useEffect(()=>{setAnswer(replyDrafts.get(draftKey(job))||'');},[job.id,job.interaction?.id]);
  useEffect(()=>{if(!active(job))return;const tick=()=>{if(document.visibilityState==='visible')setClock(Date.now());};const timer=setInterval(tick,1000);document.addEventListener?.('visibilitychange',tick);return()=>{clearInterval(timer);document.removeEventListener?.('visibilitychange',tick);};},[job.status]);
  const phase=job.phase==='done'?5:!job.project?0:Math.max(0,phases.indexOf(job.phase));
  const taskSteps=job.managed?['核对会议与仓库范围','按 Skill 执行同步','核对仓库结果']:steps.map((step,i)=>i===4&&job.mode==='direct'?'核对远端提交':step);
  const progress=job.managed?(job.status==='succeeded'?3:job.commit?2:phase>=2?1:0):phase;
  const activity=job.activity?.state==='queued'?(job.activity.reason==='recording'?'正在录音，后台整理将在停止采集后继续。':'正在等待后台任务空位。'):job.activity?.state==='running'?(job.activity.kind==='compaction'?'正在整理上下文，阅读进度已保存。':'正在请求模型，用量将在响应后更新。'):'';
  const recovery=job.status==='failed'&&job.canRetryWithFeedback===true;
  const exchanges=job.conversation?.filter(item=>item.answer!==undefined)||[],visibleExchanges=allConversation?exchanges:exchanges.slice(-2);
  const control=async(action:string,body:object={})=>{if(busy)return;setBusy(true);setError('');try{const value=await api<GitJob>(`${base}/tasks/${encodeURIComponent(job.id)}/${action}`,'POST',{confirmed:true,...body});if(action==='respond'||action==='retry'&&recovery){replyDrafts.delete(draftKey(job));setAnswer('');}changed(value);}catch(e){setError(messageOf(e));}finally{setBusy(false);}};
  const elapsed=Math.max(0,Math.floor(((active(job)?clock:Date.parse(job.updatedAt))-Date.parse(job.createdAt))/1000));
  const reply=(value:string)=>void(recovery?control('retry',{answer:value}):control('respond',{id:job.interaction?.id,answer:value}));
  const composer=(<form className="git-composer" onSubmit={e=>{e.preventDefault();if(answer.trim())reply(answer.trim());}}><label htmlFor={replyId}>{recovery?'补充同步说明':'你的回复'}</label><textarea id={replyId} aria-label={recovery?'补充同步说明':'回复 Agent'} placeholder="补充说明，或选择上方选项…" value={answer} maxLength={4000} disabled={busy} onChange={e=>{setAnswer(e.target.value);replyDrafts.set(draftKey(job),e.target.value);if(replyDrafts.size>30)replyDrafts.delete(replyDrafts.keys().next().value!);}} onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'&&answer.trim()){e.preventDefault();reply(answer.trim());}}}/><div><span>Ctrl / ⌘ + Enter 发送</span><Button type="submit" variant="primary" disabled={busy||!answer.trim()}>{busy?'正在发送…':recovery?'补充并继续':'发送回复'}</Button></div></form>);
  return <Modal title={job.title} onClose={close} className="git-task-modal" footer={<div className="git-task-footer">{(job.interaction||recovery)&&composer}<div className="git-task-actions">{job.url&&<ExternalLink href={job.url}>打开仓库结果</ExternalLink>}<span/>{job.status!=='succeeded'&&<Button disabled={busy} onClick={()=>{if(job.requiresScopeReview){close();window.dispatchEvent(new Event('lingji:git-configure'));return;}if(recovery&&answer.trim())reply(answer.trim());else void control(active(job)?'pause':job.status==='paused'?'resume':'retry');}}>{job.requiresScopeReview?'核对同步范围':job.canRestoreArchive?'恢复归档状态':active(job)?'暂停':job.status==='paused'||recovery?'继续同步':'核对并重试'}</Button>}<Button onClick={close}>关闭</Button></div></div>}>
    {job.requiresScopeReview&&<p className="git-scope-review">先查看原仓库结果，再在同步配置中按当前范围发起新任务。</p>}<div className="git-task-title"><span><GitBranch size={15}/>{job.project?.path||'目标待确认'}</span></div>
        <div className="git-run-summary"><div className={`git-task-state ${job.status}`} role="status">{active(job)&&!job.interaction?<Spinner className="git-spin" size={17}/>:job.status==='succeeded'?<Check size={17}/>:<WarningCircle size={17}/>}<strong>{labels[job.status]||job.status}</strong></div><span className="git-run-time">{Math.floor(elapsed/60)} 分 {elapsed%60} 秒</span></div>
    <ol className="git-run-steps" aria-label="同步步骤">{taskSteps.map((step,index)=><li key={step} className={index<progress?'complete':index===progress?`current ${job.status}`:''}><span>{index<progress?<Check size={12}/>:index+1}</span><span>{step}</span></li>)}</ol>
    {job.error&&<p className="git-state-reason">{gitSyncError(job.error)}</p>}
    <section className="git-dialogue" aria-label="同步对话与进展"><header><h4>对话与进展</h4><time dateTime={job.createdAt}>{new Date(job.createdAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time></header>
  {recovery&&<p className="git-section-hint">本次整理中断，已保存会议来源和此前回复。可直接继续同步，或补充说明后继续。</p>}
  {(activity||job.progress)&&<p className="git-section-hint" role="status">{activity}{job.progress&&`已阅读 ${job.progress.pagesRead??job.progress.read}/${job.progress.totalPages??job.progress.total} 页会议材料。`}</p>}
      {exchanges.length>2&&<button type="button" className="git-earlier" onClick={()=>setAllConversation(value=>!value)}>{allConversation?'收起较早对话':`查看更早的 ${exchanges.length-2} 轮对话`}</button>}
      {visibleExchanges.map((item,index)=><div className="git-exchange" key={`${item.id||index}:${index}`}><article className="git-message"><span className="git-message-author">Agent</span><MarkdownPreview text={item.question}/></article><article className="git-message from-user"><span className="git-message-author">你</span><p>{item.answer}</p></article></div>)}
      {job.preview&&<article className="git-message git-agent-progress"><span className="git-message-author">Agent <span>最新进展</span></span><MarkdownPreview text={job.preview}/></article>}
      {job.interaction&&<div className="git-interaction" aria-label="回复同步 Agent" ref={questionRef}><article className="git-message"><span className="git-message-author">Agent <span>需要你确认</span></span><MarkdownPreview text={job.interaction.question}/>{!!job.interaction.options.length&&<div className="git-reply-options">{job.interaction.options.map(option=><Button key={option} disabled={busy} onClick={()=>reply(option)}>{option}</Button>)}</div>}</article></div>}
  {!activity&&!job.progress&&!recovery&&!exchanges.length&&!job.preview&&!job.interaction&&<p className="git-section-hint">{active(job)?'Agent 的进展与问题会显示在这里。':'此任务没有可恢复的问答或进展记录。'}</p>}
    </section>
<details className="git-task-more"><summary>同步详情<CaretDown size={15}/></summary><dl className="git-task-details"><div><dt>归属依据</dt><dd>{job.basis==='workspace'?'Workspace 映射':job.basis==='title'?'标题匹配':'待确认'}</dd></div><div><dt>写入方式</dt><dd>{job.mode==='direct'?'默认分支':job.mode==='mr'?'归档分支 + Merge Request':'归档分支 + Merge Request'}</dd></div>{job.branch&&<div><dt>分支</dt><dd>{job.branch}</dd></div>}{job.commit&&<div><dt>提交</dt><dd>{job.commit}</dd></div>}</dl></details>
    {error&&<FeedbackNotice key={error} message={error} error/>}
  </Modal>;
}
export function GitAutomation({extensions,footerTarget,tasksTarget,active:isActive=true}:{extensions:InstalledExtension[];footerTarget?:HTMLElement|null;tasksTarget?:HTMLElement|null;active?:boolean}){
  const [policy,setPolicy]=useState<Policy|null>(null),[root,setRoot]=useState(''),[token,setToken]=useState(''),[projects,setProjects]=useState<Project[]>([]),[workspaces,setWorkspaces]=useState<Workspace[]>([]),[prompt,setPrompt]=useState('整理本次会议的共识、决策与待确认事项，保留来源引用和人工修订；不将行动候选创建为外部任务。'),[skillIds,setSkillIds]=useState<string[]>(['meeting-review']),[plugins,setPlugins]=useState<string[]>([]),[mappings,setMappings]=useState<Mapping[]>([]),[aliases,setAliases]=useState<Alias[]>([]),[directory,setDirectory]=useState('docs/meetings'),[mode,setMode]=useState('mr'),[notes,setNotes]=useState(false),[evidence,setEvidence]=useState(true),[enabled,setEnabled]=useState(false),[remoteConsent,setRemoteConsent]=useState(false),[directConsent,setDirectConsent]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[matches,setMatches]=useState<Match[]|null>(null),[task,setTask]=useState<GitJob|null>(null),[dirty,setDirty]=useState(false),[catalogBusy,setCatalogBusy]=useState(false),[catalogError,setCatalogError]=useState(''),[catalogAt,setCatalogAt]=useState(0),[view,setView]=useState<'settings'|'tasks'>('settings');
  const pending=useRef(false),mounted=useRef(true),draftRevision=useRef(0),taskId=useRef<string|null>(null),taskVersion=useRef(0),catalogVersion=useRef(0),catalogCache=useRef<{key:string;at:number;promise?:Promise<{projects:Project[];group:{full_path:string}}>}>({key:'',at:0}),connectionKey=useRef('');
  connectionKey.current=JSON.stringify([root,token]);
  useEffect(()=>{catalogVersion.current++;catalogCache.current={key:'',at:0};setCatalogAt(0);setCatalogError('');setCatalogBusy(false);},[root,token]);
  const load=useCallback(async(initial=false)=>{
  if(!initial){
   const selected=taskId.current,revision=taskVersion.current,[value,detail]=await Promise.allSettled([gitSyncStatus(),selected?api<GitJob>(`${base}/tasks/${encodeURIComponent(selected)}`):Promise.resolve(null)]);
   if(!mounted.current)return;
   if(value.status==='fulfilled')setPolicy(current=>current?{...current,...value.value}:null);
   if(selected===taskId.current&&revision===taskVersion.current){
    if(detail.status==='fulfilled'&&detail.value)setTask(detail.value);
    else if(detail.status==='rejected'){
     if(detail.reason instanceof ApiError&&detail.reason.status===404){taskId.current=null;taskVersion.current++;setTask(null);}
     setError(messageOf(detail.reason));
    }
   }
   if(value.status==='rejected')throw value.reason;
   return;
  }
    const value=await api<Policy>(base);if(!mounted.current)return;setPolicy(value);
    if(initial&&'configured' in value&&value.configured&&draftRevision.current===0){setRoot(value.root||'');setProjects(value.projects||[]);setPrompt(value.prompt||'');setSkillIds(value.skillIds||[value.skillId||'meeting-review']);setPlugins(value.pluginIds||[]);setMappings(value.mappings||[]);setAliases(value.aliases||[]);setDirectory(value.directory??'');setMode(value.mode??'');setNotes(Boolean(value.includeNotes));setEvidence(Boolean(value.includeEvidence));setEnabled(value.enabled);setRemoteConsent(Boolean(value.pluginIds?.length));setDirectConsent(value.mode==='direct');}
  },[]);
  useEffect(()=>{mounted.current=true;void Promise.all([load(true),api<{workspaces:Workspace[]}>('/workspaces').then(v=>{if(mounted.current)setWorkspaces(v.workspaces);})]).catch(e=>{if(mounted.current)setError(messageOf(e));});return()=>{mounted.current=false;};},[load]);
  useEffect(()=>{if(!isActive||(!policy?.enabled&&!policy?.recent.some(active)))return;let loading=false;const timer=setInterval(()=>{if(loading||document.visibilityState==='hidden')return;loading=true;load().catch(e=>{if(mounted.current)setError(messageOf(e));}).finally(()=>{loading=false;});},policy?.recent.some(active)?1500:15000);return()=>clearInterval(timer);},[isActive,load,policy?.enabled,policy?.recent.some(active)]);
  const edit=(action:()=>void)=>{draftRevision.current++;action();setDirty(true);setNotice('');setMatches(null);};
  const perform=async(action:()=>Promise<void>)=>{if(pending.current)return;pending.current=true;setBusy(true);setError('');try{await action();}catch(e){setError(messageOf(e));}finally{pending.current=false;if(mounted.current)setBusy(false);}};
  const input=()=>({root,token,prompt,skillIds,skillVersions:Object.fromEntries(skillIds.map(id=>[id,id==='meeting-review'?'1.0.0':extensions.find(e=>e.id===id)?.version||policy?.skillVersions?.[id]||''])),pluginIds:plugins,pluginVersions:Object.fromEntries(extensions.filter(e=>plugins.includes(e.id)).map(e=>[e.id,e.version])),mappings,aliases,directory,mode,timezone:policy?.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone,includeNotes:notes,includeEvidence:evidence,remoteToolsConfirmed:remoteConsent,directConfirmed:directConsent,confirmed:enabled,enabled});
  const save=()=>void perform(async()=>{const revision=draftRevision.current;const value=await api<Policy>(base,'PUT',input());setPolicy(current=>({...value,recent:current?.recent||[]}));if(draftRevision.current===revision){setToken('');setRoot(value.root||'');setProjects(value.projects||[]);setPrompt(value.prompt||'');setMappings(value.mappings||[]);setAliases(value.aliases||[]);setDirectory(value.directory??'');setMode(value.mode||'');setDirty(false);setNotice(value.enabled?'Git 同步设置已保存。':'Git 同步设置已保存，自动同步保持关闭。');}else setNotice('已保存提交时的设置；后续修改尚未保存。');invalidateGitSyncStatus();window.dispatchEvent(new Event('lingji:git-sync-changed')); });
  const refreshCatalog=async(force=false)=>{
    const key=JSON.stringify([root,token]);if(!root.trim()||busy&&!force)return;
    const cached=catalogCache.current;if(!force&&cached.key===key){if(cached.promise)return cached.promise;if(Date.now()-cached.at<30000)return;}
    const version=++catalogVersion.current;setCatalogBusy(true);setCatalogAt(0);setCatalogError('');
    const request=api<{projects:Project[];group:{full_path:string}}>(`${base}/check`,'POST',{root,token});catalogCache.current={key,at:0,promise:request};
    try{const value=await request;if(mounted.current&&key===connectionKey.current&&version===catalogVersion.current){setProjects(value.projects);setCatalogAt(Date.now());catalogCache.current={key,at:Date.now()};}return value;}
    catch(e){if(mounted.current&&key===connectionKey.current&&version===catalogVersion.current){setCatalogError(messageOf(e));catalogCache.current={key,at:0};}return;}
    finally{if(mounted.current&&version===catalogVersion.current)setCatalogBusy(false);}
  };
  const inspect=()=>void perform(async()=>{const revision=draftRevision.current,catalog=await refreshCatalog(true);if(catalog&&draftRevision.current===revision)setNotice(`已连接 ${catalog.group.full_path}，已刷新 ${catalog.projects.length} 个项目。`);});
  const preview=()=>void perform(async()=>{const revision=draftRevision.current,key=connectionKey.current;const value=await api<{results:Match[];projects:Project[]}>(`${base}/preview`,'POST',{root,token,mappings,aliases});if(revision!==draftRevision.current||key!==connectionKey.current)return;setMatches(value.results);setProjects(value.projects);setCatalogAt(Date.now());catalogCache.current={key,at:Date.now()};});
  const openTask=(job:GitJob)=>{taskId.current=job.id;taskVersion.current++;setTask(job);void load().catch(e=>{if(mounted.current)setError(messageOf(e));});};
  const closeTask=()=>{taskId.current=null;taskVersion.current++;setTask(null);};
  const changedTask=(job:GitJob)=>{invalidateGitSyncStatus();window.dispatchEvent(new Event('lingji:git-sync-changed'));taskVersion.current++;taskId.current=job.id;setTask(job);setPolicy(current=>current?{...current,recent:current.recent.map(item=>item.id===job.id?{...item,status:job.status,error:job.error,updatedAt:job.updatedAt,interaction:job.interaction}:item)}:current);};
  const manual=(recordId:string)=>void perform(async()=>{const value=await api<GitJob>(`${base}/tasks`,'POST',{recordId,confirmed:true});openTask(value);});
  const skills=[{id:'meeting-review',name:'会议复盘'},...extensions.filter(e=>e.type==='skill'&&e.enabled)];
  for(const id of skillIds)if(!skills.some(s=>s.id===id))skills.push({id,name:extensions.find(e=>e.id===id)?.name||'不可用 Skill'});
  const projectOptions=(selected:number)=>{const options=projects.map(p=>({value:String(p.id),label:p.path,searchText:p.name}));if(!projects.some(p=>p.id===selected))options.push({value:String(selected),label:`项目已不可用 · #${selected}`,searchText:''});return options;};
  const mcp=extensions.filter(e=>e.type==='mcp'&&e.enabled&&e.approvedTools?.length);
  const history=(<section className="git-task-list" aria-label="同步任务记录"><TaskHistory<GitJob> revision={policy?.recent.map(item=>`${item.id}:${item.updatedAt}:${item.status}`).join('|')} endpoint={`${base}/tasks/history`} empty="暂无同步任务。保存范围后，符合条件的新纪要会出现在这里。">{items=>items.map(job=><button key={job.id} className="git-history-row" onClick={()=>openTask(job)}><GitBranch size={17}/><div><strong title={job.title}>{job.title}</strong><span>{job.project?.path||gitSyncError(job.error)}</span><time dateTime={job.updatedAt}>{new Date(job.updatedAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time></div><span className={`git-state ${job.status}`}>{active(job)&&!job.interaction&&<Spinner className="git-spin" size={14}/>} {labels[job.status]||job.status}</span><CaretRight size={14}/></button>)}</TaskHistory></section>);
  const saveState=<span className="git-save-state" role="status">{dirty?'有未保存的修改':''}</span>;
  const saveActions=(<div className="git-actions">{footerTarget&&saveState}<Button disabled={busy||catalogBusy||!root.trim()} onClick={preview}>检查范围</Button><Button variant="primary" disabled={!policy||busy||catalogBusy||enabled&&(!skillIds.length||!prompt.trim()||!root.trim()||plugins.length>0&&!remoteConsent||mode==='direct'&&!directConsent)} onClick={save}>{busy?'正在处理…':enabled?(policy?.enabled?'保存设置':'保存并开启'):'保存设置'}</Button></div>);
  const footer=footerTarget?createPortal(saveActions,footerTarget):(<footer className="git-save"><div>{saveState}</div>{saveActions}</footer>);
 return <section className="git-automation" aria-label="Git 项目同步">
  <header className="git-heading">
    <div><h2>{view==='settings'?'Git 项目同步':'同步任务'}</h2><span className={`git-state ${policy?.enabled?'enabled':''}`}>{policy?.enabled?'自动同步已开启':'自动同步未开启'}</span></div>
      <div className="git-heading-actions">
      {tasksTarget===undefined&&<Button variant="ghost" onClick={()=>setView(view==='settings'?'tasks':'settings')}>{view==='settings'?<>任务记录 {!!policy?.recent.filter(j=>j.status==='waiting').length&&<span className="git-waiting-count">{policy?.recent.filter(j=>j.status==='waiting').length} 待回复</span>}<CaretRight size={14}/></>:'返回同步设置'}</Button>}
        {view==='settings'&&<CapabilitySwitch label="启用 Git 自动同步" enabled={enabled} disabled={!policy||busy} onChange={value=>edit(()=>setEnabled(value))}/>}
      </div>
  </header>
  <div hidden={view!=='settings'} className="git-settings">
    <section className="git-setting-row">
      <header className="git-group-label"><h3>仓库连接</h3></header>
      <div className="git-group-fields"><label>根分组地址<div className="git-field-row"><input value={root} disabled={!policy} onChange={e=>edit(()=>{setRoot(e.target.value);setToken('');setProjects([]);setMappings([]);setAliases([]);})} placeholder="https://gitlab.example.com/project-hub"/><Button disabled={busy||catalogBusy||!root.trim()} onClick={inspect}>{catalogBusy?'检测中…':'检查连接'}</Button></div></label><div className="git-field-grid"><label>访问令牌<input type="password" autoComplete="new-password" value={token} disabled={!policy} placeholder={policy?.hasToken?'已保存，留空复用':'输入访问令牌'} onChange={e=>edit(()=>setToken(e.target.value))}/></label><label>写入方式<Select singleLine label="Git 归档方式" value={mode} disabled={!policy} onChange={value=>edit(()=>{setMode(value);setDirectConsent(false);})} options={[...(skillIds.some(id=>id!=='meeting-review')?[{value:'',label:'默认使用 Merge Request'}]:[]),{value:'mr',label:'归档分支 + Merge Request'},{value:'direct',label:'直接提交到默认分支'}]}/></label></div>{mode==='direct'&&<label className="git-check"><input type="checkbox" checked={directConsent} disabled={busy} onChange={e=>edit(()=>setDirectConsent(e.target.checked))}/><span>允许直接提交到匹配项目的默认分支</span></label>}<span className={`git-connection-state${catalogError?' is-error':catalogBusy?' is-pending':''}`} role={catalogError?'alert':'status'} title={catalogError||undefined}>{catalogBusy?'检测中…':catalogError|| (catalogAt?`目录可读取 · ${projects.length} 个项目 · ${new Date(catalogAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}`:root.trim()?'待检测连接':'待配置连接')}</span></div>
    </section>
    <section className="git-setting-row">
      <header className="git-group-label"><h3>同步范围</h3></header>
      <div className="git-group-fields git-mapping-section"><div className="git-scope-toolbar"><span>Workspace 与目标仓库</span><Button variant="ghost" disabled={!projects.length||!workspaces.some(w=>!mappings.some(m=>m.workspaceId===w.id))} onClick={()=>edit(()=>setMappings([...mappings,{workspaceId:workspaces.find(w=>!mappings.some(m=>m.workspaceId===w.id))?.id||workspaces[0].id,projectId:projects[0].id}]))}><FolderSimple size={15}/>添加映射</Button></div>{!mappings.length&&<p className="git-section-hint">添加 Workspace 映射，或展开别名按会议标题匹配项目。</p>}{!!mappings.length&&<div className="git-mapping-labels"><span>Workspace</span><span>目标仓库</span></div>}{mappings.map((mapping,i)=><div className="git-mapping" key={i}><Select singleLine label={`映射工作空间 ${i+1}`} searchable value={mapping.workspaceId} onChange={v=>edit(()=>setMappings(mappings.map((m,n)=>n===i?{...m,workspaceId:v}:m)))} options={workspaces.filter(w=>w.id===mapping.workspaceId||!mappings.some(m=>m.workspaceId===w.id)).map(w=>({value:w.id,label:w.name}))}/><Select singleLine label={`映射目标项目 ${i+1}`} searchable onOpen={()=>void refreshCatalog()} menuMinWidth={320} value={String(mapping.projectId)} onChange={v=>edit(()=>setMappings(mappings.map((m,n)=>n===i?{...m,projectId:Number(v)}:m)))} options={projectOptions(mapping.projectId)}/><Button variant="ghost" aria-label={`移除映射 ${i+1}`} onClick={()=>edit(()=>setMappings(mappings.filter((_,n)=>n!==i)))}>×</Button></div>)}<details className="git-aliases"><summary>项目与场地别名<CaretDown size={15}/></summary>{aliases.map((alias,i)=><div className="git-mapping" key={i}><input aria-label={`别名 ${i+1}`} value={alias.name} maxLength={100} onChange={e=>edit(()=>setAliases(aliases.map((a,n)=>n===i?{...a,name:e.target.value}:a)))}/><Select singleLine label={`别名目标 ${i+1}`} searchable onOpen={()=>void refreshCatalog()} menuMinWidth={320} value={String(alias.projectId)} onChange={v=>edit(()=>setAliases(aliases.map((a,n)=>n===i?{...a,projectId:Number(v)}:a)))} options={projectOptions(alias.projectId)}/><Button variant="ghost" aria-label={`移除别名 ${i+1}`} onClick={()=>edit(()=>setAliases(aliases.filter((_,n)=>n!==i)))}>×</Button></div>)}<Button variant="ghost" disabled={!projects.length} onClick={()=>edit(()=>setAliases([...aliases,{name:'',projectId:projects[0].id}]))}><FolderSimple size={15}/>添加别名</Button></details></div>
    </section>
    <section className="git-setting-row">
      <header className="git-group-label"><h3>整理与归档</h3></header>
      <div className="git-group-fields"><div className="git-archive-body"><label>整理指令<textarea value={prompt} maxLength={2000} disabled={!policy} onChange={e=>edit(()=>setPrompt(e.target.value))}/></label><div className="git-archive-options"><fieldset className="git-skill-options"><legend>Skills</legend>{skills.map(item=><label className="git-check" key={item.id}><input type="checkbox" checked={skillIds.includes(item.id)} disabled={!policy||!skillIds.includes(item.id)&&skillIds.length>=20} onChange={e=>edit(()=>{const next=e.target.checked?[...skillIds,item.id]:skillIds.filter(id=>id!==item.id);setSkillIds(next);if(!next.some(id=>id!=='meeting-review')&&!mode){setMode('mr');if(!directory.trim())setDirectory('docs/meetings');}})}/><span>{item.name}</span></label>)}</fieldset>{!!mcp.length&&<fieldset className="git-mcp"><legend>MCP</legend>{mcp.map(item=><label className="git-check" key={item.id}><input type="checkbox" checked={plugins.includes(item.id)} disabled={!policy||!plugins.includes(item.id)&&plugins.length>=3} onChange={e=>edit(()=>{setPlugins(e.target.checked?[...plugins,item.id]:plugins.filter(id=>id!==item.id));setRemoteConsent(false);})}/><span>{item.name}</span></label>)}</fieldset>}{plugins.length>0&&<label className="git-check"><input type="checkbox" checked={remoteConsent} disabled={busy} onChange={e=>edit(()=>setRemoteConsent(e.target.checked))}/><span>允许所选 MCP 接收必要的查询内容</span></label>}<label>归档目录<input value={directory} disabled={!policy} onChange={e=>edit(()=>setDirectory(e.target.value))} placeholder={skillIds.some(id=>id!=='meeting-review')?'由 Skill 决定':'docs/meetings'}/></label><div className="git-evidence-options"><label className="git-check"><input type="checkbox" checked={evidence} disabled={!policy} onChange={e=>edit(()=>setEvidence(e.target.checked))}/><span>附带引用原文</span></label><label className="git-check"><input type="checkbox" checked={notes} disabled={!policy} onChange={e=>edit(()=>setNotes(e.target.checked))}/><span>附带已保存笔记</span></label></div></div></div></div>
    </section>
    {matches&&<section className="git-setting-row git-matches"><header className="git-group-label"><h3>范围检查</h3></header><div className="git-match-list">{matches.length?matches.map(item=><article key={item.recordId}><div><strong>{item.title}</strong><span title={item.project?.path}>{item.project?.path||gitSyncError(item.reason)}</span></div><span>{item.status==='eligible'?'可同步':'待确认'}</span>{item.status==='eligible'&&policy?.enabled&&!dirty&&<Button onClick={()=>manual(item.recordId)}>同步此纪要</Button>}</article>):<p className="git-section-hint">当前范围内暂无可检查的会议。</p>}</div></section>}
  </div>
  {tasksTarget?createPortal(history,tasksTarget):tasksTarget===undefined&&view==='tasks'?history:null}
  {(tasksTarget!==undefined||view==='settings')&&footer}
  {notice&&<FeedbackNotice key={notice} message={notice} warning={false}/>} {error&&<FeedbackNotice key={error} message={error} error/>}
  {task&&<GitTask job={task} close={closeTask} changed={changedTask}/>}
 </section>;
}
