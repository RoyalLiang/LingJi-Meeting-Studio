import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Check, Code, FloppyDisk, TextT } from '@phosphor-icons/react';
import { Button } from './ui';
import { timecode, type RecordDetail } from '../model';
import type { FormatNote, NoteCommand } from './MarkdownEditor';
const MarkdownEditor=lazy(()=>import('./MarkdownEditor').then(module=>({default:module.MarkdownEditor})));

const noteFormats:[NoteCommand,string,string][] = [
  ['heading','H2','二级标题'], ['list','列表','无序列表'], ['task','待办','待办事项'],
  ['bold','B','加粗'], ['quote','引用','引用块'], ['time','+ 时间','插入当前音频时间戳'],
];
export type NoteDraft={value:string;base:string;revision:number};
export function Notes({record,drafts,save,active=true,getPlaybackTime}:{record:RecordDetail;drafts?:Map<string,NoteDraft>;save:(text:string,revision:number)=>Promise<boolean>;active?:boolean;getPlaybackTime?:()=>number}){
  const initial=drafts?.get(record.id);
  const [value,setValue]=useState(initial?.value??record.notes),[revision,setRevision]=useState(initial?.revision??record.notesRevision),[busy,setBusy]=useState(false),[opened,setOpened]=useState(active);
  const [sourceStart,setSourceStart]=useState<string|null>(null),[editorRevision,setEditorRevision]=useState(0);
  const base=useRef(initial?.base??record.notes);
  const latest=useRef(value);
  const changed=value!==base.current;
  const conflict=!busy&&changed&&record.notesRevision>revision&&record.notes!==value;
  const update=(text:string)=>{
    latest.current=text;setValue(text);
    if(text===base.current&&!busy)drafts?.delete(record.id);
    else drafts?.set(record.id,{value:text,base:base.current,revision});
  };
  const acceptRemote=()=>{
    base.current=record.notes;latest.current=record.notes;
    setValue(record.notes);setRevision(record.notesRevision);
    drafts?.delete(record.id);
    if(value!==record.notes)setEditorRevision(current=>current+1);
    if(sourceStart!==null)setSourceStart(record.notes);
  };
  useEffect(()=>{
    if(!busy&&record.notesRevision>revision&&(!changed||record.notes===value))acceptRemote();
  },[busy,record.notesRevision,revision,record.notes,value,changed]);
  useEffect(()=>{if(active)setOpened(true);},[active]);
  const sourceMode=sourceStart!==null;
  const [format,setFormat]=useState<FormatNote|null>(null);
  const registerFormat=useCallback((action:FormatNote|null)=>setFormat(()=>action),[]);
  const persist=async()=>{
    if(busy||!changed||conflict)return;
    setBusy(true);
    try{
      if(await save(value,revision)){
        base.current=value;setRevision(revision+1);
        const current=drafts?.get(record.id);
        if(current?.revision===revision&&current.value===latest.current){
          if(current.value===value)drafts?.delete(record.id);
          else drafts?.set(record.id,{...current,base:value,revision:revision+1});
        }
      }
    }finally{setBusy(false);}
  };
  return <section className="notes-block notes-workbench" onKeyDown={event=>{if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='s'){event.preventDefault();void persist();}}}>
    <div className="notes-toolbar">
      {!sourceMode&&<div className="studio-note-formats" role="group" aria-label="Markdown 格式">
        {noteFormats.map(([command,caption,label])=><Button key={command} variant="ghost" disabled={!format}
          aria-label={label} title={label} onMouseDown={event=>event.preventDefault()}
          onClick={()=>format?.(command,command==='time'?`[${timecode(getPlaybackTime?.()||0)}]`:undefined)}>{caption}</Button>)}
      </div>}
      <Button className="notes-mode" variant="ghost" onClick={()=>{
        if (!sourceMode) { setSourceStart(value); return; }
        if (sourceStart!==value) setEditorRevision(current=>current+1);
        setSourceStart(null);
      }}>{sourceMode?<TextT size={16}/>:<Code size={16}/>}<span>{sourceMode?'返回正文编辑':'Markdown 源码'}</span></Button>
      <Button className="notes-save" variant={changed?'primary':'ghost'} disabled={busy||!changed||conflict} onClick={()=>void persist()}>{changed?<FloppyDisk size={15}/>:<Check size={15}/>}<span>{busy?'保存中…':changed?'保存笔记':'已保存'}</span></Button>
    </div>
    {conflict&&<div role="alert" className="notes-conflict">
      <details><summary>手记在其他窗口已更新，查看新版本</summary><pre>{record.notes}</pre></details>
      <Button onClick={acceptRemote}>放弃草稿，采用新版本</Button>
      <Button onClick={()=>{
        base.current=record.notes;setRevision(record.notesRevision);
        drafts?.set(record.id,{value,base:record.notes,revision:record.notesRevision});
      }}>保留草稿，下次保存覆盖新版本</Button>
    </div>}
    {sourceMode&&<textarea className="notes-source-editor" aria-label="手记 Markdown 源码" maxLength={19999} value={value} onChange={event=>update(event.target.value)}/>}
    {opened&&<div hidden={sourceMode}><Suspense fallback={<p role="status">正在打开手记…</p>}><MarkdownEditor key={`${record.id}:${editorRevision}`} value={value} onChange={update} onFormat={registerFormat}/></Suspense></div>}
  </section>;
}
