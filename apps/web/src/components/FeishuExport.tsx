import {MinutesScreenshots,useMinutesScreenshots} from './MinutesScreenshots';
import {minutesForShare} from '../share-content';
import {TaskHistory} from './TaskHistory';
import {createPortal} from 'react-dom';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {CheckCircle,CircleNotch,WarningCircle} from '@phosphor-icons/react';
import {FeedbackNotice} from './FeedbackNotice';
import { api, ApiError, messageOf } from '../api';
import type { RecordDetail } from '../model';
import { Button } from './ui';
import { ExternalLink } from './ExternalLink';
import './FeishuExport.css';
import {Select} from './Select';
import {MarkdownPreview,BoardPreview,type BoardNode} from './MarkdownPreview';
import {MinutesSummaryPreview} from './MinutesSummaryPreview';
import type {SummaryBlocks} from '../../../../packages/records/src/minutes-summary.mjs';
import { FeishuConnection, type FeishuConnectionValue } from './FeishuConnection';

type Receipt={destinationEmail?:string;includeBoard?:boolean;boardNodes?:BoardNode[];boardPages?:{title:string;nodes:BoardNode[]}[];summaryBlocks?:SummaryBlocks;pictureSlots?:{line:number;revisions:number[];heading?:string}[];authMode?:'app';id:string;title:string;folderToken:string;includeNotes:boolean;includeEvidence:boolean;includeScreenshots?:boolean;source:{visualRevision?:number;minutesRevision:number;transcriptRevision:number;edited:boolean;draft:boolean};status:string;stage:string;createdAt:number;url?:string;documentId?:string;error?:string;markdown?:string};
const endpoint='/integrations/feishu';
const states:Record<string,string>={draft:'等待确认',publishing:'正在导出',succeeded:'导出完成',partial:'部分完成',unknown:'结果待核对',failed:'导出失败'};
const stages:Record<string,string>={preview:'内容已固定',convert:'整理文档内容',create:'创建云文档',write:'写入正文与引用',screenshots:'插入会议截图',board:'写入纪要画板',transfer:'转交成员云文档',verify:'核对文档',completed:'文档已就绪'};

export function FeishuExport({record,footerTarget}:{record:RecordDetail;footerTarget?:HTMLElement|null}) {
  const [connection,setConnection]=useState<FeishuConnectionValue|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [title,setTitle]=useState(record.title),[folder,setFolder]=useState(''),[email,setEmail]=useState(''),[destination,setDestination]=useState('folder'),[board,setBoard]=useState(true),[notes,setNotes]=useState(false),[evidence,setEvidence]=useState(true),[screenshots,setScreenshots]=useState(false);
  const visualRevision=minutesForShare(record)?.visualRevision;
  const [receipt,setReceipt]=useState<Receipt|null>(null),[confirmed,setConfirmed]=useState(false),pending=useRef(false);
  const {frames,unavailable}=useMinutesScreenshots(record.id,receipt?.status==='draft'&&receipt.includeScreenshots?receipt.source.visualRevision:undefined);
  const pictureInserts=useMemo(()=>receipt?.pictureSlots?.map(({line,revisions,heading})=>({
    line,content:<>{heading&&<h3>{heading}</h3>}<MinutesScreenshots frames={revisions.flatMap(revision=>frames.filter(frame=>frame.revision===revision))}/></>,
  })),[receipt?.pictureSlots,frames]);
  const picturesReady=!receipt?.includeScreenshots || Boolean(receipt.pictureSlots?.length&&frames.length===receipt.source.visualRevision);
  useEffect(()=>{
    if(receipt?.status!=='publishing')return;let active=true,loading=false;
    const poll=()=>{if(loading||document.visibilityState==='hidden')return;loading=true;api<Receipt>(`${endpoint}/exports/${receipt.id}`).then(value=>{if(active){setReceipt(value);setError('');}}).catch(failure=>{if(active)setError(messageOf(failure));}).finally(()=>{loading=false;});};
    const timer=setInterval(poll,1500);
    const visible=()=>{if(document.visibilityState==='visible')poll();};
    document.addEventListener('visibilitychange',visible);
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',visible);};
  },[receipt?.id,receipt?.status]);
  const perform=async(action:()=>Promise<void>)=>{if(pending.current)return;pending.current=true;setBusy(true);setError('');try{await action();}catch(failure){setError(messageOf(failure));}finally{pending.current=false;setBusy(false);}};
  const actions=(content:ReactNode)=>footerTarget?createPortal(content,footerTarget):content;
  const reset=()=>{setReceipt(null);setConfirmed(false);};
  return <section className="feishu-export" aria-label="导出到飞书云文档">
    {!receipt&&<FeishuConnection onChange={setConnection}/>}
    {connection?.connected&&!receipt&&<>
      <label>文档标题<input value={title} maxLength={200} onChange={event=>setTitle(event.target.value)}/></label>
      <div className="feishu-fields"><label>导出位置<Select label="导出位置" value={destination} onChange={setDestination} options={[{value:'member',label:'成员云文档'},{value:'folder',label:'飞书文件夹'}]}/></label>{destination==='member'?<label>成员飞书邮箱<input type="email" value={email} onChange={event=>setEmail(event.target.value)} placeholder="name@company.com"/></label>:<label>文件夹链接<input value={folder} onChange={event=>setFolder(event.target.value)} placeholder="粘贴应用可写的文件夹链接"/></label>}</div>
      <fieldset className="feishu-options"><legend>附带内容</legend><label className="checkbox-label"><input type="checkbox" checked={board} onChange={event=>setBoard(event.target.checked)}/><span>纪要画板</span></label><label className="checkbox-label"><input type="checkbox" checked={evidence} onChange={event=>setEvidence(event.target.checked)}/><span>引用原文</span></label>{Boolean(visualRevision)&&<label className="checkbox-label"><input type="checkbox" checked={screenshots} onChange={event=>setScreenshots(event.target.checked)}/><span>会议截图</span></label>}<label className="checkbox-label"><input type="checkbox" checked={notes} onChange={event=>setNotes(event.target.checked)}/><span>随手笔记</span></label></fieldset>
      {destination==='member'&&<p className="feishu-target-hint">文档将归该成员所有。</p>}
      {destination==='folder'&&!folder.trim()&&<p className="feishu-target-hint">未指定文件夹时仅应用可见；可选择成员云文档。</p>}
      {actions(<div className="feishu-actions"><Button variant="primary" disabled={busy||!title.trim()||destination==='member'&&!email.trim()} onClick={()=>void perform(async()=>{setReceipt(await api<Receipt>(`/records/${record.id}/feishu/preview`,'POST',{title,folderToken:destination==='folder'?folder:'',destinationEmail:destination==='member'?email:'',includeBoard:board,boardTheme:document.documentElement.dataset.theme==='dark'?'dark':'light',includeNotes:notes,includeEvidence:evidence,includeScreenshots:screenshots}));setConfirmed(false);})}>预览文档</Button></div>)}
    </>}
    {receipt?.status==='draft'&&<div className="feishu-receipt"><p className="fine-print">{receipt.title} · {receipt.destinationEmail||receipt.folderToken||'应用文档'} · {receipt.includeNotes?'附带笔记':'不含笔记'} · {receipt.includeEvidence?'附带引用':'不含引用'}</p><div className="feishu-preview" tabIndex={0}>{receipt.includeBoard&&(receipt.boardPages?.length?receipt.boardPages.map((page,index)=><BoardPreview key={index} nodes={page.nodes} title={page.title}/>):receipt.boardNodes&&<BoardPreview nodes={receipt.boardNodes} title="图文总览"/>)}{receipt.summaryBlocks&&<MinutesSummaryPreview blocks={receipt.summaryBlocks}/>}<MarkdownPreview text={receipt.markdown||''} inserts={pictureInserts}/>{receipt.includeScreenshots&&!picturesReady&&<p role="status">{unavailable||!receipt.pictureSlots?.length?'无法加载会议截图，请重新预览。':'正在加载会议截图…'}</p>}</div><label className="checkbox-label"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/><span>确认将文档发送至上述位置</span></label>{actions(<div className="feishu-actions"><Button onClick={reset} disabled={busy}>返回修改</Button><Button variant="primary" disabled={busy||!confirmed||!picturesReady} onClick={()=>void perform(async()=>{setReceipt(await api<Receipt>(`${endpoint}/exports/${receipt.id}/publish`,'POST',{confirmed:true}));})}>确认导出到飞书</Button></div>)}</div>}
    {receipt&&receipt.status!=='draft'&&<div className={`feishu-progress ${receipt.status}`} role="status" aria-live="polite">{receipt.status==='publishing'?<CircleNotch className="feishu-progress-spinner" size={22} aria-hidden="true"/>:receipt.status==='succeeded'?<CheckCircle size={22} aria-hidden="true"/>:<WarningCircle size={22} aria-hidden="true"/>}<strong>{receipt.status==='publishing'?stages[receipt.stage]||'正在导出':states[receipt.status]||receipt.status}</strong>{receipt.url&&<ExternalLink href={receipt.url}>打开文档</ExternalLink>}{receipt.status==='failed'&&<Button onClick={reset}>返回设置</Button>}</div>}
    {receipt?.error&&<FeedbackNotice key={`${receipt.id}:${receipt.error}`} message={messageOf(new ApiError(receipt.error,502))} error/>}
    {!receipt&&<details className="feishu-history"><summary>导出记录</summary><TaskHistory<Receipt> key={record.id} endpoint={`/records/${record.id}/feishu`} itemsKey="exports" empty="暂无导出记录。">{items=>items.map(item=><button type="button" className="feishu-history-item" key={item.id} onClick={()=>void perform(async()=>{setConfirmed(false);setReceipt(await api<Receipt>(`${endpoint}/exports/${item.id}`));})}><span>{item.title}</span><span>{states[item.status]||item.status}</span></button>)}</TaskHistory></details>}
    {error&&<FeedbackNotice key={error} message={error} error/>}
  </section>;
}
