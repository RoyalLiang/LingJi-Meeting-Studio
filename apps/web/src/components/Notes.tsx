import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Check, Code, FloppyDisk, TextT } from '@phosphor-icons/react';
import { Button } from './ui';
import { timecode, type RecordDetail } from '../model';
import type { FormatNote, NoteCommand } from './MarkdownEditor';
const MarkdownEditor=lazy(()=>import('./MarkdownEditor').then(module=>({default:module.MarkdownEditor})));

const noteFormats:[NoteCommand,string,string][] = [
  ['heading','H2','二级标题'], ['list','列表','无序列表'], ['task','待办','待办事项'],
  ['bold','B','加粗'], ['quote','引用','引用块'], ['time','+ 时间','插入当前音频时间戳'],
];
export function Notes({record,save,active=true,getPlaybackTime}:{record:RecordDetail;save:(text:string,revision:number)=>Promise<boolean>;active?:boolean;getPlaybackTime?:()=>number}){
  const [value,setValue]=useState(record.notes),[revision,setRevision]=useState(record.notesRevision),[busy,setBusy]=useState(false),[opened,setOpened]=useState(active);
  const [sourceStart,setSourceStart]=useState<string|null>(null),[editorRevision,setEditorRevision]=useState(0);
  useEffect(()=>{setValue(record.notes);setRevision(record.notesRevision);},[record.id]);
  useEffect(()=>{if(active)setOpened(true);},[active]);
  const changed=value!==record.notes;
  const sourceMode=sourceStart!==null;
  const [format,setFormat]=useState<FormatNote|null>(null);
  const registerFormat=useCallback((action:FormatNote|null)=>setFormat(()=>action),[]);
  const persist=async()=>{if(busy||!changed)return;setBusy(true);try{if(await save(value,revision))setRevision(revision+1);}finally{setBusy(false);}};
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
      <Button className="notes-save" variant={changed?'primary':'ghost'} disabled={busy||!changed} onClick={()=>void persist()}>{changed?<FloppyDisk size={15}/>:<Check size={15}/>}<span>{busy?'保存中…':changed?'保存笔记':'已保存'}</span></Button>
    </div>
    {sourceMode&&<textarea className="notes-source-editor" aria-label="手记 Markdown 源码" maxLength={19999} value={value} onChange={event=>setValue(event.target.value)}/>}
    {opened&&<div hidden={sourceMode}><Suspense fallback={<p role="status">正在打开手记…</p>}><MarkdownEditor key={`${record.id}:${editorRevision}`} value={value} onChange={setValue} onFormat={registerFormat}/></Suspense></div>}
  </section>;
}
