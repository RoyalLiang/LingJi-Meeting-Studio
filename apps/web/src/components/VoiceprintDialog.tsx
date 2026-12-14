import {useCallback,useEffect,useRef,useState} from 'react';
import {CaretDown,Check,MagnifyingGlass,PencilSimple,Plus,Trash,Waveform} from '@phosphor-icons/react';
import {api,messageOf} from '../api';
import type {RecordListItem} from '../model';
import {Button,Modal,Status} from './ui';
import {Select} from './Select';
import {FeedbackNotice} from './FeedbackNotice';
import {ClipPlayButton,useClipPlayback} from './ClipPlayback';
import './VoiceprintDialog.css';

type Entry={id:string;global?:boolean;recognitionDisabled?:boolean};
type Person={id:string;name:string;samples:number;entries:Entry[];recognitionEnabled?:boolean;automaticLearning?:boolean;canAutoLearn?:boolean};
type Bank={available:boolean;revision:number;people:Person[];jobs:{id:string;personId:string;status:string}[]};
type Source={id:string;available:boolean;recordId?:string;title?:string;startMs?:number;endMs?:number;text?:string;audioAvailable?:boolean;automatic?:boolean};
type Clip={id:string;revision:number;startMs:number;endMs:number;text:string};
type LearnInput={personId:string;requestId:string;recordId:string;segmentId:string;revision:number;consent:true};
type StatusFilter='all'|'enabled'|'disabled';

const time=(ms=0)=>`${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}`;
const isPersonEnabled=(person:Person)=>person.recognitionEnabled!==false&&Boolean(person.entries?.some(entry=>entry.global));

function createUuid(){
  if(typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function')return crypto.randomUUID();
  const bytes=new Uint8Array(16);
  if(typeof crypto!=='undefined'&&typeof crypto.getRandomValues==='function')crypto.getRandomValues(bytes);
  else for(let i=0;i<16;i+=1)bytes[i]=Math.floor(Math.random()*256);
  bytes[6]=(bytes[6]&0x0f)|0x40;
  bytes[8]=(bytes[8]&0x3f)|0x80;
  const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function VoiceSources({person,revision,open,revoke}:{person:Person;revision:number;revoke:(id:string)=>void;open?:(id:string)=>void}){
  const [removing,setRemoving]=useState('');
  const [sources,setSources]=useState<Source[]|null>(null),[error,setError]=useState(''),[expanded,setExpanded]=useState('');
  const {status,toggle}=useClipPlayback();
  useEffect(()=>{
    const controller=new AbortController();
    api<{sources:Source[]}>(`/voiceprints/people/${person.id}/sources`,'GET',undefined,controller.signal).then(value=>{if(!controller.signal.aborted)setSources(value.sources);}).catch(error=>{if(!controller.signal.aborted)setError(messageOf(error));});
    return()=>controller.abort();
  },[person.id,revision]);
  return <div className="voice-sources" aria-busy={!sources&&!error}>
    {error&&<FeedbackNotice message={error} error inline persistent/>}
    {!sources&&!error&&<p className="muted" role="status">正在读取声音来源…</p>}
    {sources?.map((source,index)=>{
      const title=source.available?source.title||'声音来源':'来源已不可用';
      const opened=expanded===source.id, state=status?.key===source.id?status.state:undefined;
      return <article className="voice-source" key={source.id}>
        <header>
          <ClipPlayButton label={source.audioAvailable?`${person.name}在${title}的声音`:'原音不可用'} state={state} disabled={!source.audioAvailable} toggle={()=>toggle(source.id,`/api/workspaces/all/voiceprints/clip?id=${encodeURIComponent(source.id)}`)}/>
          <strong title={title}>{title}</strong>
          <span className="voice-source-time">{source.available?`${time(source.startMs)}–${time(source.endMs)}`:`声音 ${index+1}`}</span>
          <Button type="button" variant="ghost" className="voice-source-toggle" aria-label={`${opened?'收起':'展开'}${title}原文`} aria-expanded={opened} onClick={()=>{setRemoving('');setExpanded(opened?'':source.id);}}><CaretDown size={15}/></Button>
        </header>
        {state==='failed'&&<p className="muted" role="status">原音暂无法播放，请重新试听。</p>}
        {opened&&<div className="voice-source-detail">{source.available?<><blockquote>{source.text}</blockquote><div className="actions">{source.automatic&&<span className="voice-chip voice-chip-accent">自动深化</span>}{open&&source.recordId&&<Button variant="ghost" onClick={()=>open(source.recordId!)}>打开会议</Button>}</div></>:<p className="muted">原文已修订、过期或移除。</p>}
          <div className="actions">{removing===source.id?<><span>仅移除此声音样本，保留会议原文与录音。</span>
            <Button type="button" variant="danger" onClick={()=>revoke(source.id)}>确认移除</Button>
            <Button type="button" variant="ghost" onClick={()=>setRemoving('')}>取消</Button></>:
            <Button type="button" variant="ghost" onClick={()=>setRemoving(source.id)}>移除样本</Button>}</div>
        </div>}
      </article>;
    })}
    {sources?.length===0&&<p className="voice-empty">还没有声音来源。可以添加已确认的片段。</p>}
  </div>;
}

function SamplePicker({person,available,busy,save,cancel}:{person:Person;available:boolean;busy:boolean;save:(input:LearnInput)=>void;cancel:()=>void}){
  const [query,setQuery]=useState(''),[records,setRecords]=useState<RecordListItem[]>([]),[recordId,setRecordId]=useState(''),[clips,setClips]=useState<Clip[]|null>(null),[clipId,setClipId]=useState(''),[consent,setConsent]=useState(false),[error,setError]=useState('');
  const requestId=useRef(createUuid());
  useEffect(()=>{
    const controller=new AbortController(),timer=setTimeout(()=>{api<{records:RecordListItem[]}>(`/records?workspace=all&q=${encodeURIComponent(query)}`,'GET',undefined,controller.signal).then(value=>{if(!controller.signal.aborted)setRecords(value.records);}).catch(error=>{if(!controller.signal.aborted)setError(messageOf(error));});},200);
    return()=>{clearTimeout(timer);controller.abort();};
  },[query]);
  useEffect(()=>{
    if(!recordId)return;
    const controller=new AbortController();
    api<{clips:Clip[]}>(`/voiceprints/people/${person.id}/candidates?recordId=${encodeURIComponent(recordId)}`,'GET',undefined,controller.signal).then(value=>{if(!controller.signal.aborted)setClips(value.clips);}).catch(error=>{if(!controller.signal.aborted)setError(messageOf(error));});
    return()=>controller.abort();
  },[person.id,recordId]);
  const clip=clips?.find(clip=>clip.id===clipId);
  return <form className="voice-edit-form" onSubmit={event=>{event.preventDefault();if(available&&clip&&consent&&!busy)save({personId:person.id,requestId:requestId.current,recordId,segmentId:clip.id,revision:clip.revision,consent:true});}}>
    <h3>为 {person.name} 添加声音</h3>
    <label>查找会议<input type="search" value={query} maxLength={200} placeholder="搜索会议" onChange={event=>{setQuery(event.target.value);setRecordId('');setClips(null);setClipId('');setConsent(false);}}/></label>
    <label><span>来源会议</span><Select label="声音来源会议" value={recordId} onChange={value=>{setRecordId(value);setClips(null);setClipId('');setConsent(false);setError('');requestId.current=createUuid();}} options={[{value:'',label:'选择会议'},...records.map(record=>({value:record.id,label:record.title}))]}/></label>
    {recordId&&<label><span>已确认归属的片段</span><Select label="已确认声音片段" value={clipId} onChange={value=>{setClipId(value);setConsent(false);requestId.current=createUuid();}} readOnly={!clips} options={[{value:'',label:clips?'选择片段':'正在读取…'},...(clips||[]).map(clip=>({value:clip.id,label:`${time(clip.startMs)}–${time(clip.endMs)} · ${clip.text}`}))]}/></label>}
    {clip&&<blockquote>{clip.text}</blockquote>}
    {recordId&&clips?.length===0&&<p className="muted">没有可用片段。请先在会议原文中将独立发言标注为此人，并保留原音；可学习片段为 2–30 秒。</p>}
    <label className="voice-consent"><input type="checkbox" checked={consent} disabled={!clip||!available} onChange={event=>setConsent(event.target.checked)}/><span>已确认归属，并已获本人同意保存此声音，用于当前账户所有工作空间的跨会议识别</span></label>
    {person.recognitionEnabled===false&&<p className="muted">此人物已停止识别，添加声音不会自动启用。</p>}
    {error&&<FeedbackNotice message={error} error inline persistent/>}
    <div className="actions"><Button type="submit" variant="primary" disabled={busy||!available||!clip||!consent}>添加片段</Button><Button type="button" onClick={cancel}>取消</Button></div>
  </form>;
}

export function VoiceprintDialog({close,open}:{scope:string;close:()=>void;open?:(id:string)=>void}){
  const [bank,setBank]=useState<Bank|null>(null),[selected,setSelected]=useState(''),[query,setQuery]=useState(''),[statusFilter,setStatusFilter]=useState<StatusFilter>('all'),[mode,setMode]=useState<'detail'|'new'|'rename'|'add'|'consent'|'stop'|'delete'>('detail');
  const [name,setName]=useState(''),[consent,setConsent]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const alive=useRef(true),pending=useRef(false),generation=useRef(0),createId=useRef(createUuid()),libraryRoot=useRef<HTMLDivElement>(null);
  const load=useCallback(async(signal?:AbortSignal)=>{const token=++generation.current,value=await api<Bank>('/voiceprints/people','GET',undefined,signal);if(alive.current&&token===generation.current&&!signal?.aborted)setBank(value);},[]);
  useEffect(()=>{alive.current=true;const controller=new AbortController();void load(controller.signal).catch(error=>{if(!controller.signal.aborted)setError(messageOf(error));});return()=>{alive.current=false;generation.current++;controller.abort();};},[load]);
  useEffect(()=>{if(!bank?.jobs?.some(job=>['queued','running','waiting'].includes(job.status)))return;const controller=new AbortController(),timer=setTimeout(()=>{void load(controller.signal).catch(error=>{if(!controller.signal.aborted)setError(messageOf(error));});},bank.jobs.some(job=>['queued','running'].includes(job.status))?4000:15000);return()=>{clearTimeout(timer);controller.abort();};},[bank,load]);

  const allPeople=bank?.people||[];
  const trimmedQuery=query.trim().toLocaleLowerCase();
  const people=allPeople.filter(person=>{
    const active=isPersonEnabled(person);
    if(statusFilter==='enabled'&&!active)return false;
    if(statusFilter==='disabled'&&active)return false;
    if(trimmedQuery&&!person.name.toLocaleLowerCase().includes(trimmedQuery))return false;
    return true;
  });
  const person=people.find(item=>item.id===selected)||people[0];
  useEffect(()=>{setMode('detail');setConsent(false);},[person?.id]);

  const mutate=async(run:()=>Promise<unknown>,done?:()=>void)=>{
    if(pending.current)return;pending.current=true;generation.current++;setBusy(true);setError('');
    try{await run();await load();if(alive.current)done?.();}catch(error){if(alive.current){setError(messageOf(error));try{await load();}catch{/* Keep the mutation error and allow an explicit reload. */}}}finally{pending.current=false;if(alive.current)setBusy(false);}
  };

  const personJobs=bank?.jobs?.filter(job=>job.personId===person?.id)||[],activeJobs=personJobs.filter(job=>['queued','running','waiting'].includes(job.status));
  const enabled=Boolean(person&&isPersonEnabled(person)),stoppable=Boolean(person&&person.recognitionEnabled!==false&&(enabled||activeJobs.length>0));

  return <Modal title="人物与声音" wide className="voice-people-modal" onClose={close} headerActions={<div className="voice-header-actions"><Button variant="primary" disabled={busy||!bank} onClick={()=>{setName('');setMode('new');}}><Plus size={15}/>新建人物</Button></div>}>
    <div className="voice-library" ref={libraryRoot} aria-busy={busy}>
      {error&&<div className="voice-banner-stack"><FeedbackNotice key={error} message={error} error persistent inline/><Button disabled={busy} onClick={()=>void load().catch(error=>setError(messageOf(error)))}>重新读取</Button></div>}
      {!bank&&!error&&<p className="voice-loading" role="status">正在读取人物库…</p>}
      <fieldset disabled={busy} className="voice-library-layout">
        <div className="voice-library-people">
          <div className="voice-library-head">
            <div className="voice-library-toolbar">
              <label>
                <MagnifyingGlass size={15} aria-hidden="true"/>
                <input type="search" aria-label="搜索人物" placeholder="搜索人物…" value={query} maxLength={80} disabled={busy} onChange={event=>setQuery(event.target.value)}/>
              </label>
            </div>
            <div className="voice-filter-bar" role="group" aria-label="声纹状态筛选">
              <button type="button" className="voice-filter-pill" aria-pressed={statusFilter==='all'} onClick={()=>setStatusFilter('all')}>全部 ({allPeople.length})</button>
              <button type="button" className="voice-filter-pill" aria-pressed={statusFilter==='enabled'} onClick={()=>setStatusFilter('enabled')}>已启用</button>
              <button type="button" className="voice-filter-pill" aria-pressed={statusFilter==='disabled'} onClick={()=>setStatusFilter('disabled')}>已停用</button>
            </div>
          </div>
          <nav className="voice-person-list" aria-label="人物">
            {people.map(value=>{
              const active=isPersonEnabled(value);
              const statusLabel=active?'已启用':value.recognitionEnabled===false?'已停用':'未启用';
              return <button type="button" key={value.id} className={active?'voice-person-row':'voice-person-row is-disabled'} aria-pressed={person?.id===value.id} onClick={()=>{setSelected(value.id);setMode('detail');setConsent(false);}}>
                <span className="voice-person-avatar" aria-hidden="true">{Array.from(value.name)[0]}</span>
                <span className="voice-person-meta">
                  <strong title={value.name}>{value.name}</strong>
                  <span className="voice-person-sub">
                    <span className={active?'voice-status-dot is-on':'voice-status-dot is-off'} aria-hidden="true"/>
                    <span>{statusLabel}</span>
                  </span>
                </span>
                <small className="voice-person-count" aria-label={`${value.samples ?? 0} 段声音`}>{value.samples ?? 0}</small>
              </button>;
            })}
            {bank&&people.length===0&&<div className="voice-list-empty">{trimmedQuery||statusFilter!=='all'?'未找到匹配人物':'暂无人物'}</div>}
          </nav>
        </div>

        <section className="voice-person-detail">
          {mode==='new'?<form className="voice-edit-form" onSubmit={event=>{event.preventDefault();const id=createId.current;if(name.trim())void mutate(()=>api(`/voiceprints/people/${id}`,'PATCH',{name}),()=>{setQuery('');setStatusFilter('all');setSelected(id);setMode('detail');createId.current=createUuid();});}}>
            <h3>新建人物</h3>
            <label>姓名或称谓<input autoFocus aria-label="新人物姓名" value={name} maxLength={80} onChange={event=>setName(event.target.value)} required/></label>
            <div className="actions"><Button variant="primary" type="submit" disabled={!name.trim()}>创建人物</Button><Button type="button" onClick={()=>setMode('detail')}>取消</Button></div>
          </form>:!person?<p className="voice-empty">{trimmedQuery||statusFilter!=='all'?'换个筛选条件再试试。':'先新建人物，再从已确认的会议片段添加声音。'}</p>:<>
            <header className="voice-person-heading">
              <div className="voice-person-identity">
                <span className="voice-person-avatar voice-person-avatar-lg" aria-hidden="true">{Array.from(person.name)[0]}</span>
                <div>
                  <h3>{person.name}</h3>
                  <span className="voice-person-summary">{person.samples ?? 0} 段声音来源</span>
                </div>
              </div>
              <div className="actions">
                <Button onClick={()=>{setName(person.name);setMode('rename');}}><PencilSimple size={15}/>改名</Button>
                <Button onClick={()=>setMode('add')} disabled={!bank?.available}><Plus size={15}/>添加已确认片段</Button>
                <Button variant="ghost" onClick={()=>setMode('delete')} aria-label="删除人物"><Trash size={15}/></Button>
              </div>
            </header>

            {mode==='rename'&&<form className="voice-edit-form" onSubmit={event=>{event.preventDefault();if(name.trim())void mutate(()=>api(`/voiceprints/people/${person.id}`,'PATCH',{name}),()=>{setQuery('');setSelected(person.id);setMode('detail');});}}>
              <label>库中姓名<input autoFocus aria-label="库中姓名" value={name} maxLength={80} required onChange={event=>setName(event.target.value)}/></label>
              <div className="actions"><Button variant="primary" type="submit" disabled={!name.trim()}><Check size={15}/>保存姓名</Button><Button type="button" onClick={()=>setMode('detail')}>取消</Button></div>
            </form>}

            {mode==='delete'&&<div className="voice-confirm voice-confirm-danger">
              <p>删除「{person.name}」及全部声音样本？会议中已确认的称谓保留。</p>
              <div className="actions">
                <Button variant="danger" onClick={()=>{libraryRoot.current?.querySelectorAll('audio').forEach(audio=>audio.pause());void mutate(()=>api(`/voiceprints/people/${person.id}`,'DELETE'),()=>setMode('detail'));}}>确认删除</Button>
                <Button type="button" onClick={()=>setMode('detail')}>取消</Button>
              </div>
            </div>}

            {mode==='add'?<SamplePicker key={person.id} person={person} available={Boolean(bank?.available)} busy={busy} save={input=>void mutate(()=>api('/voiceprints/learn','POST',input),()=>setMode('detail'))} cancel={()=>setMode('detail')}/>:<div className="voice-person-columns">
              <aside className="voice-recognition-stack">
                <div className="voice-tonal-row">
                  <div className="voice-tonal-main">
                    <div className="voice-tonal-title">
                      <h4>跨会议识别</h4>
                      <Status tone={enabled?'success':''}>{enabled?'已启用':person.recognitionEnabled===false?'已停止':stoppable?'等待声音':'尚未启用'}</Status>
                    </div>
                  </div>
                  <Button disabled={!person.samples&&!stoppable} onClick={()=>{setConsent(false);setMode(stoppable?'stop':'consent');}}>{stoppable?'停止使用':'授权启用'}</Button>
                </div>

                {(mode==='consent'||mode==='stop')&&<div className="voice-confirm">
                  <p>{mode==='stop'?'停止后保留人物、声音来源与人工称谓；新的学习任务也不会自动重新启用识别。':'将这些声音用于当前账户所有工作空间的匹配。'}</p>
                  {mode==='consent'&&<label className="voice-consent"><input type="checkbox" checked={consent} onChange={event=>setConsent(event.target.checked)}/><span>已获本人对此范围的同意</span></label>}
                  <div className="actions">
                    <Button variant="primary" disabled={mode==='consent'&&!consent} onClick={()=>void mutate(()=>api(`/voiceprints/people/${person.id}/recognition`,'PATCH',{enabled:mode==='consent',consent:mode==='consent'&&consent,libraryRevision:bank?.revision}),()=>setMode('detail'))}>{mode==='stop'?'确认停止':'确认授权'}</Button>
                    <Button variant="ghost" onClick={()=>setMode('detail')}>取消</Button>
                  </div>
                </div>}

                {person.canAutoLearn&&(enabled||person.automaticLearning)&&<section className="voice-learning">
                  <div className="voice-tonal-row">
                    <div className="voice-tonal-main">
                      <div className="voice-tonal-title">
                        <h4>自动深化学习</h4>
                        <Status tone={person.automaticLearning?'success':''}>{person.automaticLearning?'已启用':'已关闭'}</Status>
                      </div>
                      <p className="muted">开启后，仅从你逐句确认且保留录音的会议中添加匹配的声音样本。</p>
                    </div>
                    {person.automaticLearning?<Button onClick={()=>void mutate(()=>api(`/voiceprints/people/${person.id}/automatic-learning`,'PATCH',{enabled:false,libraryRevision:bank?.revision}),()=>setMode('detail'))}>关闭自动深化</Button>:<Button disabled={!bank?.available} onClick={()=>void mutate(()=>api(`/voiceprints/people/${person.id}/automatic-learning`,'PATCH',{enabled:true,libraryRevision:bank?.revision}),()=>setMode('detail'))}>开启自动深化</Button>}
                  </div>
                </section>}
              </aside>

              <section className="voice-sources-section">
                <div className="voice-section-heading"><h4><Waveform size={16}/>声音来源</h4></div>
                <VoiceSources key={`${person.id}:${bank?.revision}`} person={person} revision={bank?.revision||0} open={open}
                  revoke={id=>void mutate(()=>api('/workspaces/all/voiceprints/'+encodeURIComponent(id),'DELETE',{libraryRevision:bank?.revision}),()=>setMode('detail'))}/>
              </section>
            </div>}

            {activeJobs.length>0&&<p className="voice-job" role="status">{activeJobs.every(job=>job.status==='waiting')?'声音学习等待合适的独立片段。':'声音正在后台学习…'}</p>}
            {personJobs.at(-1)?.status==='failed'&&<p className="voice-job" role="status">声音学习未完成，请重新核对原音后添加。</p>}
          </>}
          {bank&&!bank.available&&<p className="voice-model-state">本地声音模型未就绪；人物和称谓仍可管理。</p>}
        </section>
      </fieldset>
    </div>
  </Modal>;
}
