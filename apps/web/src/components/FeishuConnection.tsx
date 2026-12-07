import { ModuleConnectionCheck, type ModuleConnectionCheckState } from './ModuleConnectionCheck';
import {FeedbackNotice} from './FeedbackNotice';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { CaretDown } from '@phosphor-icons/react';
import { api, messageOf } from '../api';
import { Button } from './ui';
import {CapabilitySwitch} from './CapabilitySwitch';
import './FeishuExport.css';
export type FeishuConnectionValue={authMode:'app';appId:string;hasSecret:boolean;enabled:boolean;connected:boolean;connection:{state:string;reconnectAttempts:number};scopes:string[]};
const endpoint='/integrations/feishu';
const healthLabels:Record<string,string>={healthy:'连接正常',pending:'正在连接或重连',error:'连接异常',disabled:'能力已停用',unconfigured:'尚未配置'};
export function FeishuConnection({onChange,disabled=false,active=true}:{onChange:(value:FeishuConnectionValue)=>void;disabled?:boolean;active?:boolean}){
  const [value,setValue]=useState<FeishuConnectionValue|null>(null),[editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[checkState,setCheckState]=useState<ModuleConnectionCheckState>({status:'idle',message:'',passed:false}),pending=useRef(false);
  const handleCheckState=useCallback((next:ModuleConnectionCheckState)=>{setCheckState(current=>current.status===next.status&&current.message===next.message&&current.passed===next.passed?current:next);},[]);
  const store=(next:FeishuConnectionValue)=>{setValue(next);onChange(next);};
  useEffect(()=>{let alive=true;api<FeishuConnectionValue>(endpoint).then(next=>{if(alive){setValue(next);onChange(next);}}).catch(failure=>{if(alive)setError(messageOf(failure));});return()=>{alive=false;};},[onChange]);
  useEffect(()=>{if(!active||!value?.enabled)return;let alive=true,loading=false;const timer=setInterval(()=>{if(loading||document.visibilityState==='hidden')return;loading=true;api<FeishuConnectionValue>(endpoint).then(next=>{if(alive){setValue(next);onChange(next);}}).catch(()=>{}).finally(()=>{loading=false;});},2500);return()=>{alive=false;clearInterval(timer);};},[active,value?.enabled,onChange]);
  const perform=async(action:()=>Promise<void>)=>{if(pending.current||disabled)return;pending.current=true;setBusy(true);setError('');try{await action();}catch(error){setError(messageOf(error));}finally{pending.current=false;setBusy(false);}};
  const save=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const form=event.currentTarget,input=Object.fromEntries(new FormData(form));void perform(async()=>{store(await api<FeishuConnectionValue>(endpoint,'PUT',input));form.reset();setEditing(false);});};
  const phase=value?.connection.state,health=!value?.hasSecret?'unconfigured':!value.enabled?'disabled':phase==='connected'?'healthy':['connecting','reconnecting'].includes(phase||'')?'pending':'error';
  return <div className="feishu-export"><div className="collaboration-tool">
    <button type="button" className="collaboration-tool-config" aria-label={`配置飞书协同，${healthLabels[health]}`} aria-expanded={editing} disabled={busy||disabled} onClick={()=>setEditing(!editing)}><span className="collaboration-tool-icon" aria-hidden="true">飞</span><strong>飞书</strong><span className={`collaboration-health ${health}`} role="img" aria-label={healthLabels[health]} title={healthLabels[health]}/><CaretDown className="collaboration-tool-chevron" size={14} aria-hidden="true"/></button>
    <div className="collaboration-tool-controls">
    <ModuleConnectionCheck label="飞书连接" revision={JSON.stringify([value?.appId,value?.hasSecret,value?.enabled])} disabled={busy||disabled||!value} blockedReason={editing?'请先保存配置，再刷新连接状态。':undefined} hideInlineMessage onStateChange={handleCheckState} check={async signal=>{const next=await api<FeishuConnectionValue>(endpoint,'GET',undefined,signal);store(next);if(!next.hasSecret)throw Error('尚未配置飞书凭据。');if(!next.enabled)throw Error('飞书协同已停用。');if(!next.connected)throw Error(['connecting','reconnecting'].includes(next.connection.state)?'飞书正在连接，请稍后重试。':'飞书当前未连接，请检查该模块配置。');return '飞书当前连接正常。';}}/>
    <CapabilitySwitch label="启用飞书协同" enabled={Boolean(value?.enabled)} disabled={busy||disabled||!value?.hasSecret} onChange={enabled=>void perform(async()=>{store(await api<FeishuConnectionValue>(endpoint,'PATCH',{enabled}));})}/></div>
  </div>
    <p className={`collaboration-tool-note ${checkState.status}`} title={checkState.message||healthLabels[health]} aria-hidden="true">{checkState.message||healthLabels[health]}</p>
    {editing&&value&&<form className="feishu-config" onSubmit={save}>
      <div className="feishu-config-grid"><label>App ID<input name="appId" required defaultValue={value.appId} pattern="cli_[a-fA-F0-9]{16}" placeholder="cli_…" disabled={busy||disabled}/></label><label>App Secret<input name="appSecret" type="password" required={!value.hasSecret} autoComplete="new-password" placeholder={value.hasSecret?'已保存；留空保留':'应用凭据中的 Secret'} disabled={busy||disabled}/></label></div>
      <div className="feishu-actions"><Button variant="primary" disabled={busy||disabled}>保存配置</Button></div>
    </form>}
    {value?.enabled&&phase==='failed'&&<FeedbackNotice key={`connection:${value.appId}`} message="飞书配置已保存，连接失败；请检查凭据后重新连接。" error/>}
  {error&&<FeedbackNotice key={error} message={error} error/>}
  </div>;
}
