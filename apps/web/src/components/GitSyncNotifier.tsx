import {lazy,Suspense,useEffect,useRef,useState} from 'react';
import {invoke,isTauri} from '@tauri-apps/api/core';
import type {GitJob} from './GitAutomation';
import {api} from '../api';
import {gitSyncStatus,invalidateGitSyncStatus} from '../git-sync-feed';
import {FeedbackNotice} from './FeedbackNotice';
const Detail=lazy(()=>import('./GitAutomation').then(m=>({default:m.GitTask})));
export function GitSyncNotifier(){
  const [attention,setAttention]=useState<GitJob|null>(null),[detail,setDetail]=useState<GitJob|null>(null);
  const selected=useRef<string|null>(null),revision=useRef(0);
  const open=(job:GitJob)=>{selected.current=job.id;const version=++revision.current;setDetail(job);void api<GitJob>(`/integrations/git-sync/tasks/${encodeURIComponent(job.id)}`).then(value=>{if(version===revision.current&&selected.current===job.id)setDetail(value);}).catch(()=>{});};
  const close=()=>{selected.current=null;revision.current++;setDetail(null);};
  useEffect(()=>{
    let stopped=false, loading=false, refreshQueued=false, timer:ReturnType<typeof setTimeout>;
    let enabled=true, active=false;
    const notified=new Set<string>();
    const poll=async()=>{
      if(stopped||loading)return;
      loading=true;
      try {
        const id=selected.current, version=revision.current;
        const [value,task]=await Promise.all([
          gitSyncStatus(), id ? api<GitJob>(`/integrations/git-sync/tasks/${encodeURIComponent(id)}`) : Promise.resolve(null),
        ]);
        if(stopped)return;
        if(task&&id===selected.current&&version===revision.current)setDetail(task);
        const latest=new Map<string,GitJob>();
        for(const job of value.recent)if(!latest.has(job.recordId))latest.set(job.recordId,job);
        const jobs=[...latest.values()], waiting=jobs.find(job=>job.interaction);
        enabled=value.enabled;
        active=Boolean(waiting)||value.recent.some(job=>['queued','running','waiting'].includes(job.status));
        setAttention(waiting||jobs.find(job=>['failed','blocked','unknown'].includes(job.status))||null);
        if(waiting?.interaction){
          const key=`${waiting.id}:${waiting.interaction.id}`;
          if(!notified.has(key)){
            notified.add(key);
            if(isTauri())void invoke('client_attention').catch(()=>{});
            if(typeof Notification!=='undefined'&&Notification.permission==='granted'){
              try {
                const notice=new Notification('Git 同步等待你的回复',{body:waiting.title,tag:key});
                notice.onclick=()=>{open(waiting);window.focus();notice.close();};
              } catch { /* In-app notice remains available. */ }
            }
          }
        }
      } catch { /* Retry using the last known activity. */ }
      finally {
        loading=false;
        const hiddenIdle=!enabled&&!selected.current&&document.visibilityState==='hidden';
        const delay=active ? 1500 : hiddenIdle ? 60000 : 15000;
        if(!stopped)timer=setTimeout(()=>void poll(),refreshQueued ? 0 : delay);
        refreshQueued=false;
      }
    };
    const refresh=()=>{
      clearTimeout(timer);
      if(loading){refreshQueued=true;return;}
      void poll();
    };
    const onVisible=()=>{if(document.visibilityState==='visible')refresh();};
    window.addEventListener('lingji:git-sync-changed',refresh);
    window.addEventListener('focus',refresh);
    document.addEventListener('visibilitychange',onVisible);
    void poll();
    return()=>{
      stopped=true;
      clearTimeout(timer);
      window.removeEventListener('lingji:git-sync-changed',refresh);
      window.removeEventListener('focus',refresh);
      document.removeEventListener('visibilitychange',onVisible);
    };
  },[]);
  return <>{attention&&<FeedbackNotice key={`${attention.id}:${attention.interaction?.id||attention.status}`} message={attention.interaction?`Git 同步等待你的回复：${attention.title}`:`Git 同步${attention.status==='failed'?'失败':'待处理'}：${attention.title}`} persistent={Boolean(attention.interaction)} error={attention.status==='failed'} dismissalKey={`git-sync:${attention.id}:${attention.interaction?.id||attention.status}`} action={{label:attention.interaction?'回复 Agent':'查看同步任务',run:()=>open(attention)}}/>}{detail&&<Suspense fallback={null}><Detail job={detail} close={close} changed={job=>{revision.current++;selected.current=job.id;setDetail(job);invalidateGitSyncStatus();window.dispatchEvent(new Event('lingji:git-sync-changed'));}}/></Suspense>}</>;
}
