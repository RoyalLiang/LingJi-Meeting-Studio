import { useEffect, useRef, useState } from 'react';
import { Editor, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, rootCtx, serializerCtx } from '@milkdown/core';
import { commonmark, toggleStrongCommand, wrapInBlockquoteCommand, wrapInBulletListCommand, wrapInHeadingCommand } from '@milkdown/preset-commonmark';
import { gfm } from '@milkdown/preset-gfm';
import { history } from '@milkdown/plugin-history';
import { clipboard } from '@milkdown/plugin-clipboard';
import type { Node } from '@milkdown/prose/model';
import { Plugin } from '@milkdown/prose/state';
import { $prose, callCommand } from '@milkdown/utils';
import { FeedbackNotice } from './FeedbackNotice';

export type NoteCommand = 'heading'|'list'|'task'|'bold'|'quote'|'time';
export type FormatNote = (command:NoteCommand, timestamp?:string)=>void;
export function MarkdownEditor({value,onChange,onFormat}:{value:string;onChange:(value:string)=>void;onFormat?:(format:FormatNote|null)=>void}){
  const host=useRef<HTMLDivElement>(null),latest=useRef(onChange),[loading,setLoading]=useState(true),[error,setError]=useState(false);
  latest.current=onChange;
  useEffect(()=>{
    let active=true,ready=false;
    const root=document.createElement('div');
    host.current?.append(root);
    const editor=Editor.make().config(ctx=>{
      ctx.set(rootCtx,root);ctx.set(defaultValueCtx,value);
      ctx.update(editorViewOptionsCtx,options=>({...options,attributes:{...options.attributes,role:'textbox','aria-label':'会议随手笔记','aria-multiline':'true'},nodeViews:{...options.nodeViews,image:node=>{const span=document.createElement('span');span.className='markdown-image-alt';span.textContent=node.attrs.alt||'图片';return{dom:span};}}}));
    }).use(commonmark).use(gfm).use(history).use(clipboard).use($prose(ctx=>{
      let documentNode:Node|undefined,text='';
      const markdown=(doc:Node)=>{
        if(doc!==documentNode){text=ctx.get(serializerCtx)(doc);documentNode=doc;}
        return text;
      };
      return new Plugin({
        filterTransaction:transaction=>!ready||!transaction.docChanged||markdown(transaction.doc).length<=19999,
        view:()=>({update:(view,previous)=>{if(ready&&!view.state.doc.eq(previous.doc))latest.current(markdown(view.state.doc));}}),
      });
    }));
    const creating=editor.create();
    void creating.then(()=>{
      if(!active)return;
      ready=true;setLoading(false);
      onFormat?.((command,timestamp)=>{
        if(!active||!ready)return;
        switch(command){
          case 'heading':editor.action(callCommand(wrapInHeadingCommand.key,2));break;
          case 'list':case 'task':editor.action(callCommand(wrapInBulletListCommand.key));break;
          case 'bold':editor.action(callCommand(toggleStrongCommand.key));break;
          case 'quote':editor.action(callCommand(wrapInBlockquoteCommand.key));break;
        }
        editor.action(ctx=>{
          const view=ctx.get(editorViewCtx);
          if(command==='time'&&timestamp)view.dispatch(view.state.tr.insertText(timestamp));
          if(command==='task'){
            const position=view.state.selection.$from;
            for(let depth=position.depth;depth>0;depth--){
              const node=position.node(depth);
              if(node.type.name!=='list_item')continue;
              view.dispatch(view.state.tr.setNodeMarkup(position.before(depth),undefined,{...node.attrs,checked:false}));
              break;
            }
          }
          view.focus();
        });
      });
    },()=>{if(active){setError(true);setLoading(false);}});
    return()=>{active=false;ready=false;onFormat?.(null);root.remove();void creating.then(()=>editor.destroy()).catch(()=>{});};
  },[]);
  return <div className="notes-document-editor" aria-label="Markdown 即时预览编辑器"><div ref={host}/>{loading&&<p role="status">正在打开手记…</p>}{error&&<><FeedbackNotice error inline persistent message="编辑器暂不可用，已保留源码编辑。"/><textarea aria-label="会议随手笔记" value={value} maxLength={19999} onChange={event=>onChange(event.target.value)}/></>}</div>;
}
