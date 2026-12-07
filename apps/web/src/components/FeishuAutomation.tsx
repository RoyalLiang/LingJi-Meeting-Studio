import {createPortal} from 'react-dom';
import {TaskHistory} from './TaskHistory';
import {FeedbackNotice} from './FeedbackNotice';
import {useEffect,useRef,useState} from 'react';
import {api,ApiError,messageOf} from '../api';
import {Button} from './ui';
import {ExternalLink} from './ExternalLink';
import {Select} from './Select';
import {CapabilitySwitch} from './CapabilitySwitch';
import {FeishuConnection,type FeishuConnectionValue} from './FeishuConnection';
type Policy={configured:boolean;enabled:boolean;folderToken:string;destinationEmail:string;includeBoard:boolean;includeNotes:boolean;includeEvidence:boolean;connectionChanged:boolean;recent:{id:string;title:string;status:string;createdAt?:number;url?:string;error?:string}[]};
export function FeishuAutomation({tasksTarget,actionsTarget,active=true}:{tasksTarget?:HTMLElement|null;actionsTarget?:HTMLElement|null;active?:boolean}={}){
  const [connection,setConnection]=useState<FeishuConnectionValue|null>(null),[policy,setPolicy]=useState<Policy|null>(null),[enabled,setEnabled]=useState(false),[folder,setFolder]=useState(''),[email,setEmail]=useState(''),[destination,setDestination]=useState('folder'),[board,setBoard]=useState(true),[notes,setNotes]=useState(false),[evidence,setEvidence]=useState(true),[consent,setConsent]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false),pending=useRef(false),draftRevision=useRef(0);
  useEffect(()=>{let active=true;api<Policy>('/integrations/feishu/automation').then(value=>{if(active){setPolicy(value);setEnabled(value.enabled);setFolder(value.folderToken);setEmail(value.destinationEmail||'');setDestination(value.destinationEmail?'member':'folder');setBoard(value.configured?value.includeBoard:true);setNotes(value.includeNotes);setEvidence(value.includeEvidence);setConsent(value.enabled&&!value.connectionChanged);}}).catch(failure=>{if(active)setError(messageOf(failure));});return()=>{active=false;};},[]);
  useEffect(()=>{if(policy?.connectionChanged)setConsent(false);},[policy?.connectionChanged]);
  useEffect(()=>{if(!active||!policy?.enabled)return;let alive=true,loading=false;const timer=setInterval(()=>{if(loading||document.visibilityState==='hidden')return;loading=true;api<Policy>('/integrations/feishu/automation').then(value=>{if(alive)setPolicy(value);}).catch(()=>{}).finally(()=>{loading=false;});},15000);return()=>{alive=false;clearInterval(timer);};},[active,policy?.enabled]);
  const targetEmail=destination==='member'?email.trim():'',targetFolder=destination==='folder'?folder.trim():'';
  const approved=Boolean(policy?.enabled&&!policy.connectionChanged&&policy.folderToken===targetFolder&&(policy.destinationEmail||'')===targetEmail&&policy.includeBoard===board&&policy.includeNotes===notes&&policy.includeEvidence===evidence);
  const changed=policy&&(policy.enabled!==enabled||enabled&&(!approved||!consent));
  const save=async()=>{if(pending.current)return;pending.current=true;const revision=draftRevision.current;setBusy(true);setError('');try{const next=await api<Policy>('/integrations/feishu/automation','PUT',{enabled,folderToken:targetFolder,destinationEmail:targetEmail,includeBoard:board,includeNotes:notes,includeEvidence:evidence,confirmed:consent});setPolicy(next);if(draftRevision.current===revision){setEnabled(next.enabled);setConsent(next.enabled&&!next.connectionChanged);}setNotice(draftRevision.current!==revision?'已保存提交时的设置；后续修改尚未保存':enabled?'自动导出设置已保存':'自动导出已关闭');}catch(failure){setError(messageOf(failure));}finally{pending.current=false;setBusy(false);}};
  const edit=(action:()=>void,target=false)=>{draftRevision.current++;action();if(target)setConsent(false);setNotice('');};
  const history=(<section className="feishu-history automation-history"><header><h3>自动导出记录</h3></header><TaskHistory<Policy['recent'][number]> endpoint="/integrations/feishu/automation/history" empty="暂无自动导出记录。">{items=><div className="automation-history-list">{items.map(item=><article key={item.id}><div className="automation-history-main"><strong title={item.title}>{item.title}</strong><span className={`automation-history-state ${item.status}`}>{item.status==='succeeded'?'已导出':item.status==='publishing'?'正在导出':item.status==='partial'?'部分完成':item.status==='unknown'?'待核对':'未完成'}</span>{item.url&&<ExternalLink href={item.url}>打开文档</ExternalLink>}</div>{Number.isFinite(item.createdAt)&&<time dateTime={new Date(item.createdAt!).toISOString()}>{new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(item.createdAt)}</time>}{item.error&&<p className="automation-history-error">{messageOf(new ApiError(item.error,502))}</p>}</article>)}</div>}</TaskHistory></section>);
  const actions=(<footer className="feishu-actions"><span className="feishu-saved" role="status">{changed?'有未保存的修改':approved&&enabled?'设置已保存':''}</span><Button variant="primary" disabled={!changed||busy||enabled&&(!connection?.connected||!consent||destination==='member'&&!email.trim())} onClick={()=>void save()}>{busy?'正在保存…':'保存设置'}</Button></footer>);
  return <section className="feishu-export feishu-automation" aria-label="协同工具与会后自动导出">
    <header className="automation-heading feishu-heading">
      <div><h2>飞书云文档</h2><span className={`git-state ${policy?.enabled?'enabled':''}`}>{policy?.enabled?'自动导出已开启':'自动导出未开启'}</span></div>
      <div className="automation-heading-actions">
        <CapabilitySwitch label="会后自动导出" title={!connection?.enabled&&!enabled?'请先配置并启用飞书协同连接':'会后自动导出'} enabled={enabled} disabled={!policy||busy||(!connection?.enabled&&!enabled)} onChange={value=>edit(()=>setEnabled(value))}/>
      </div>
    </header>
    <div className="automation-settings">
      <section className="automation-setting-row collaboration-tools">
        <header className="automation-group-label"><h3>协同工具</h3></header>
        <div className="automation-group-fields"><FeishuConnection onChange={setConnection} active={active}/></div>
      </section>
      {enabled&&<section className="automation-setting-row automation-config">
        <header className="automation-group-label"><h3>会后自动导出</h3></header>
        <div className="automation-group-fields">
          <div className="feishu-fields"><label>导出位置<Select label="自动导出位置" value={destination} onChange={value=>edit(()=>setDestination(value),true)} options={[{value:'member',label:'成员云文档'},{value:'folder',label:'飞书文件夹'}]}/></label>{destination==='member'?<label>成员飞书邮箱<input type="email" value={email} onChange={event=>edit(()=>setEmail(event.target.value),true)} placeholder="name@company.com"/></label>:<label>文件夹链接<input value={folder} onChange={event=>edit(()=>setFolder(event.target.value),true)} placeholder="粘贴文件夹链接"/></label>}</div>
          <fieldset className="feishu-options"><legend>附带内容</legend>{[[board,setBoard,'纪要画板'],[evidence,setEvidence,'引用原文'],[notes,setNotes,'随手笔记']].map(([checked,set,label])=><label className="checkbox-label" key={String(label)}><input type="checkbox" checked={Boolean(checked)} onChange={event=>edit(()=>(set as (value:boolean)=>void)(event.target.checked))}/><span>{String(label)}</span></label>)}</fieldset>
          <label className="feishu-consent"><input type="checkbox" checked={consent} onChange={event=>edit(()=>setConsent(event.target.checked))}/><span>允许将今后结束的会议纪要自动发送到此位置</span></label>
        </div>
      </section>}
    </div>
    {actionsTarget?createPortal(actions,actionsTarget):actions}
    {policy?.enabled&&policy.connectionChanged&&<FeedbackNotice key="feishu-policy-changed" message="飞书连接已变更，请重新确认自动导出位置。"/>}{notice&&<FeedbackNotice key={notice} message={notice} warning={false}/>}{error&&<FeedbackNotice key={error} message={error} error persistent={false}/>}
    {tasksTarget?createPortal(history,tasksTarget):tasksTarget===undefined?history:null}
  </section>;
}
