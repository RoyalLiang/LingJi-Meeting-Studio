import {SpeakerPanel} from './SpeakerPanel';
import {ClipPlayButton,useClipPlayback} from './ClipPlayback';
import {recordingPlaybackState,segmentAudioUrl} from '../audio/recording-playback';
import {ContentFollowAction} from './ContentFollowAction';
import { createPortal } from 'react-dom';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CorrectionSuggestions } from './CorrectionSuggestions';
import { Check, PencilSimple, TextAlignLeft, X } from '@phosphor-icons/react';
import { Button, Empty } from './ui';
import { Select } from './Select';
import { topicTone } from './TopicMap';
import type { RecordDetail, Segment, Topic } from '../model';
import { timecode } from '../model';
import { useTranscriptFollow } from './useTranscriptFollow';
import { cleanSpeechDisplay } from '../../../../packages/records/src/learning-display.mjs';
import {VirtualSegments} from './VirtualSegments';
type TranscriptProps = { changed?:()=>void; visible?:boolean; record: RecordDetail; highlighted: string; save: (s: Segment, text: string, speaker: string) => Promise<boolean> };

type TranscriptSegmentsProps = {
  segments:Segment[];topicIndex:{first:Map<string,Topic>;members:Map<Topic,Set<string>>;starts:Set<string>};
  sourceLabels:Map<string,string>;translationTarget?:string;highlighted:string;concise:boolean;
  editing:Segment|null;text:string;speaker:string;busy:boolean;knownSpeakers:string[];resetKey:string;
 setEditing:(value:Segment|null)=>void;setText:(value:string)=>void;setSpeaker:(value:string)=>void;cancel:()=>void;submit:()=>Promise<void>;
  recordId:string; playback:ReturnType<typeof recordingPlaybackState>; visible:boolean; voiceId:string; onSpeakerSaved:(before:Segment,after:Segment)=>void;
  onVoice:(id:string,opener:HTMLElement)=>void; closeVoice:()=>void;
};
const TranscriptSegments=memo(function TranscriptSegments({segments,topicIndex,sourceLabels,translationTarget,highlighted,concise,editing,text,speaker,busy,knownSpeakers,resetKey,setEditing,setText,setSpeaker,cancel,submit,recordId,playback,visible,voiceId,onSpeakerSaved,onVoice,closeVoice}:TranscriptSegmentsProps){
  const {status,toggle,stop}=useClipPlayback(visible&&playback.available);
  const validClip=!status||segments.some(segment=>`${segment.id}:${segment.revision}`===status.key);
  useEffect(()=>{if(!validClip)stop();},[validClip,stop]);
  return <VirtualSegments active={visible} className="segments" segments={segments} pinned={voiceId||editing?.id} highlighted={highlighted} resetKey={resetKey}>{(segment)=>{
      const displayText=concise&&!segment.edited?cleanSpeechDisplay(segment.text):segment.text;
      const topic=topicIndex.first.get(`${segment.id}:${segment.revision}`);
      const startsTopic=topicIndex.starts.has(`${segment.id}:${segment.revision}`);
      const playable=playback.available&&playback.sources.some(source=>source.id===segment.sourceId)&&Number.isFinite(segment.startMs)&&Number.isFinite(segment.endMs)&&segment.endMs>segment.startMs;
      const unavailable=segment.sourceId==='text-import'?'文本转录无原音':playback.available?'此段原音不可用':playback.label;
      const key=`${segment.id}:${segment.revision}`;
      const clipState=status?.key===key?status.state:undefined;
      const play=()=>toggle(key,segmentAudioUrl(recordId,segment));
      return <article data-tone={topic ? topicTone(topic) : undefined} id={`segment-${segment.id}`} key={segment.id} className={`segment ${highlighted===segment.id ? 'highlighted' : ''}`}>
        {topic && startsTopic && <header className="transcript-topic"><h3>{topic.title}</h3><p>{topic.summary}</p></header>}
        <div className="segment-meta"><span className="segment-time">{segment.sourceId!=='text-import'&&<ClipPlayButton label={playable?`${timecode(segment.startMs)} 发言`:unavailable} state={clipState} disabled={!playable} toggle={play}/>}<time>{segment.sourceId==='text-import'?'文本':timecode(segment.startMs)}</time></span><button type="button" className="speaker-annotation-trigger" aria-label={`标注 ${segment.speaker||'说话人'}`} title={`标注 ${segment.speaker||'说话人'}`} aria-expanded={voiceId===segment.id} onClick={event=>onVoice(segment.id,event.currentTarget)}><span className="avatar">{segment.speaker.match(/\d+$/)?.[0] || (segment.speaker ? segment.speaker[0] : '?')}</span><b>{segment.speaker || '说话人待确认'}</b></button>{!segment.speaker && <span className="source-badge">{sourceLabels.get(segment.sourceId) || '导入转录'}</span>}{segment.languageDetection && <span className="muted" title="原音批次的模型识别语种；混语句仍完整翻译">{({zh:'中文',en:'English',ja:'日本語',ko:'한국어',yue:'粤语'} as Record<string,string>)[segment.languageDetection.language] || segment.languageDetection.language}</span>}{segment.overlappingSpeech&&<span className="muted">重叠发言 · 身份待确认</span>}{segment.edited && <span className="muted">{segment.correction?.revision===segment.revision ? '已校对' : '已编辑'}</span>}<Button variant="ghost" className="edit-segment" aria-label="编辑转录与说话人" onClick={()=>setEditing(segment)}><PencilSimple size={16}/></Button></div>
        {editing?.id===segment.id ? <div className="segment-editor"><label>归属说话人<Select label="归属说话人" value={speaker} onChange={setSpeaker} options={[{value:'',label:'待确认'},...knownSpeakers.map(value=>({value,label:value}))]}/></label><label>说话人名称<input aria-label="说话人名称" value={speaker} onChange={e=>setSpeaker(e.target.value)} placeholder="例如：说话人 1" maxLength={80}/></label><label>转录内容<textarea value={text} onChange={e=>setText(e.target.value)} maxLength={8000}/></label><div className="actions"><Button disabled={busy || !text.trim()} variant="primary" onClick={submit}><Check size={16}/>保存</Button><Button onClick={cancel}><X size={16}/>取消</Button><Button type="button" disabled={busy} onClick={event=>onVoice(segment.id,event.currentTarget)}>标注说话人</Button></div></div> : <><p>{displayText}</p>{displayText!==segment.text && <details className="transcript-original"><summary>识别原文</summary><p>{segment.text}</p></details>}{segment.recognitionText && segment.recognitionText!==segment.text && <details className="transcript-original"><summary>识别原文</summary><p>{segment.recognitionText}</p></details>}{segment.translation && segment.translationLanguage===translationTarget && <p className="translation" lang={translationTarget}>{segment.translation}</p>}</>}
        {clipState==='failed'&&<div className="transcript-clip-error" role="status">此段原音不可用，或转录已更新，请重新试听。</div>}
        {visible&&voiceId===segment.id&&<SpeakerPanel key={segment.id} recordId={recordId} segment={segment} playable={playable} onSaved={onSpeakerSaved} close={closeVoice} unavailable={unavailable}/>}
      </article>;}}</VirtualSegments>;
});

export const TranscriptHistory = memo(function TranscriptHistory({record, save, changed, actionsTarget, expanded=false, visible=true, highlighted=''}: Pick<TranscriptProps,'record'|'save'> & {changed:()=>void;actionsTarget?:HTMLElement|null;expanded?:boolean;visible?:boolean;highlighted?:string}) {
  const [loaded,setLoaded]=useState(false),[open,setOpen]=useState(false);
  const details=useRef<HTMLDetailsElement>(null),visibleRecord=useRef(record),id=useId(),external=actionsTarget!==undefined;
  useEffect(()=>{if(expanded&&details.current){details.current.open=true;setLoaded(true);setOpen(true);}},[expanded]);
  if(visible && (!loaded || open))visibleRecord.current=record;
  // Keep mounted after the first opening so collapsing never discards an edit draft.
  return <details id={id} ref={details} className={`transcript-disclosure${external ? ' is-toolbar' : ''}`} onToggle={event=>{setOpen(event.currentTarget.open);if(event.currentTarget.open)setLoaded(true);}}>
    <summary role="button" tabIndex={0} aria-label={`逐字记录与纠错 · ${record.segments.length} 段`} title={`逐字记录与纠错 · ${record.segments.length} 段`}><TextAlignLeft size={18}/></summary>
    {loaded && <><CorrectionSuggestions record={visibleRecord.current} changed={changed} active={visible&&open}/><Transcript visible={visible&&open} record={visibleRecord.current} highlighted={highlighted} save={save} changed={changed}/></>}
    {actionsTarget && !expanded && createPortal(<Button variant="ghost" aria-label={`逐字记录与纠错 · ${record.segments.length} 段`} title="逐字记录与纠错" aria-controls={id} aria-expanded={open} onClick={()=>{if(details.current)details.current.open=!details.current.open;}}><TextAlignLeft size={18}/></Button>,actionsTarget)}
  </details>;
});
export const Transcript = memo(function Transcript({ record, highlighted, save, changed, visible=true }: TranscriptProps) {
  const [query, setQuery] = useState(''), [editing, setEditing] = useState<Segment | null>(null);
  const [concise, setConcise] = useState(true);
  const [text, setText] = useState(''), [speaker, setSpeaker] = useState(''), [busy, setBusy] = useState(false);
  const [voiceId,setVoiceId]=useState('');
  const opener=useRef<HTMLElement|null>(null);
  const closeVoice=useCallback(()=>{setVoiceId('');opener.current?.focus({preventScroll:true});},[]);
  const openVoice=useCallback((id:string,element:HTMLElement)=>{
    if(voiceId===id){closeVoice();return;}
    opener.current=element.closest('article')?.querySelector('.speaker-annotation-trigger')||element;
    beginEditing(null);setVoiceId(id);
  },[voiceId]);
 const drafts=useRef(new Map<string,{segment:Segment;text:string;speaker:string}>());
 const currentDraft=useRef({editing,text,speaker});currentDraft.current={editing,text,speaker};
 const onSpeakerSaved=useCallback((before:Segment,after:Segment)=>{
   const draft=drafts.current.get(before.id);
   if(draft?.segment.revision===before.revision&&after.text===before.text){
     drafts.current.set(before.id,{segment:after,text:draft.text,speaker:after.speaker});
   }
   changed?.();
 },[changed]);
 const beginEditing=useCallback((segment:Segment|null)=>{
  if(segment)setVoiceId('');
  const current=currentDraft.current;
  if(current.editing)drafts.current.set(current.editing.id,{segment:current.editing,text:current.text,speaker:current.speaker});
  const draft=segment&&drafts.current.get(segment.id);
  setEditing(draft?.segment||segment);setText(draft?.text??segment?.text??'');setSpeaker(draft?.speaker??segment?.speaker??'');
 },[]);
 const cancel=useCallback(()=>{if(editing)drafts.current.delete(editing.id);setEditing(null);},[editing]);
 const submit=useCallback(async()=>{
  if(!editing||busy)return;
  const submitted={editing,text,speaker};setBusy(true);
  try{
   if(await save(editing,text,speaker)){
    const current=currentDraft.current;
    const saved=drafts.current.get(editing.id);
    const updated={...editing,revision:editing.revision+1,text:text.trim(),speaker};
    if(saved){
     if(saved.text===text&&saved.speaker===speaker)drafts.current.delete(editing.id);
     else drafts.current.set(editing.id,{...saved,segment:updated});
    }
    if(current.editing?.id===editing.id){
     if(current.text===submitted.text&&current.speaker===submitted.speaker){drafts.current.delete(editing.id);setEditing(null);}
     else setEditing(updated);
    }
   }
  }finally{setBusy(false);}
 },[busy,editing,text,speaker,save]);
 useEffect(()=>{drafts.current.clear();setEditing(null);},[record.id]);

  useEffect(()=>setVoiceId(''),[record.id]);
  // Preview text changes several times a second. Live sources cannot be played until sealed.
  const playbackSources=record.capture==='completed'||record.capture==='sealed'?record.sources:undefined;
  const playback=useMemo(()=>recordingPlaybackState({
    capture:record.capture,retainAudio:record.retainAudio,audioPurged:record.audioPurged,audioCleanup:record.audioCleanup,
    sources:playbackSources||[]
  }),[playbackSources,record.capture,record.retainAudio,record.audioPurged,record.audioCleanup]);
  useEffect(()=>{if(highlighted)setQuery('');},[highlighted]);
  const previews = record.sources.filter(source=>source.asr?.preview?.text);
  const follow = useTranscriptFollow(`${record.transcriptRevision}:${previews.map(source=>source.asr!.preview!.text).join('|')}`, Boolean(!visible || record.capture !== 'recording' || query || editing || voiceId));
  useEffect(() => { if(highlighted)follow.pause(); }, [highlighted,follow.pause]);
  useEffect(() => { if(!highlighted&&record.capture==='recording')follow.enable(); }, [highlighted,record.capture,follow.enable]);
  const sorted=useMemo(()=>[...record.segments].sort((a,b)=>a.startMs-b.startMs),[record.segments]);
  const segments=useMemo(()=>{if(!query)return sorted;const needle=query.toLowerCase();return sorted.filter(s=>`${s.text} ${cleanSpeechDisplay(s.text)} ${s.speaker}`.toLowerCase().includes(needle));},[sorted,query]);

  const topics = (record.liveMinutes?.transcriptRevision === record.transcriptRevision ? record.liveMinutes : record.minutes || record.liveMinutes)?.topics;
  const topicIndex=useMemo(()=>{
    const first=new Map<string,Topic>(),members=new Map<Topic,Set<string>>();
    for(const topic of topics || []){
      const keys=new Set<string>();
      for(const ref of topic.evidence){const key=`${ref.segmentId}:${ref.revision}`;keys.add(key);if(!first.has(key))first.set(key,topic);}
      members.set(topic,keys);
    }
    const starts=new Set<string>(),seen=new Set<Topic>();
    for(let index=0;index<segments.length;index++){
      const segment=segments[index],key=`${segment.id}:${segment.revision}`,topic=first.get(key),previous=segments[index-1];
      if(topic&&!seen.has(topic)&&(!previous||!members.get(topic)?.has(`${previous.id}:${previous.revision}`))){starts.add(key);seen.add(topic);}
    }
    return {first,members,starts};
  },[topics,segments]);
  const knownSpeakers=useMemo(()=>[...new Set([...(record.speakers||[]).map(s=>s.label),...record.segments.map(s=>s.speaker)].filter(Boolean))],[record.speakers,record.segments]);
  const sourceLabelsKey=useMemo(()=>JSON.stringify(record.sources.map(source=>[source.id,source.label])),[record.sources]);
  const sourceLabels=useMemo(()=>{const labels=new Map<string,string>();for(const [id,label] of JSON.parse(sourceLabelsKey) as [string,string][])if(!labels.has(id))labels.set(id,label);return labels;},[sourceLabelsKey]);
  return <section ref={follow.root} className="transcript" aria-label="会议转录">
    <div className="section-heading"><div><h2>逐字记录 <span>{record.segments.length}</span></h2></div>{record.segments.length>0 && <><Button variant="ghost" onClick={()=>setConcise(!concise)}>{concise ? '显示识别原文' : '简洁阅读'}</Button><input className="transcript-search" aria-label="搜索本次转录" placeholder="查找本次会议…" value={query} disabled={Boolean(editing||voiceId)} onChange={e=>setQuery(e.target.value)}/></>}</div>
    {record.sources.some(source=>source.asr?.identityWarning==='local_diarization_unavailable')&&<p className="speaker-help" role="status">说话人识别暂时不可用，正文会继续更新，可手动指定发言人。</p>}
      {record.sources.some(source=>source.asr?.previewError)&&<p className="speaker-help" role="status">实时草稿暂时不可用，音频已保留。正文会按识别结果更新。</p>}
    {!segments.length && !previews.length && <Empty icon={<TextAlignLeft size={32}/>} title={query ? '没有匹配片段' : record.capture==='recording' ? '正在聆听' : '对话，留在这里'}>{record.capture === 'recording' ? '收到语音后会显示转录。' : '开始录音或导入文件，文字会在这里出现。'}</Empty>}
    <TranscriptSegments segments={segments} resetKey={query} topicIndex={topicIndex} sourceLabels={sourceLabels} translationTarget={record.translationTarget} highlighted={highlighted} concise={concise} editing={editing} text={text} speaker={speaker} busy={busy} knownSpeakers={knownSpeakers} setEditing={beginEditing} setText={setText} setSpeaker={setSpeaker} cancel={cancel} submit={submit} recordId={record.id} playback={playback} visible={visible} voiceId={voiceId} onSpeakerSaved={onSpeakerSaved} onVoice={openVoice} closeVoice={closeVoice}/>

    {previews.map(source=><section className="live-transcript" key={source.id} aria-label="实时转录草稿"><div className="live-transcript-heading"><span className="live-dot"/><b>实时转录</b><span>说话人确认中</span></div><p role="status" aria-live="polite" aria-atomic="true">{source.asr!.preview!.text}</p><small>草稿随识别修正，确认后归入逐字记录。</small></section>)}
    {(segments.length>0 || previews.length>0) && <div ref={follow.end} className="transcript-end"/>}
    <ContentFollowAction anchor={follow.root} visible={visible&&!follow.following&&!query&&!editing&&!voiceId} resume={follow.resume} label="回到最新转录"/>
  </section>;
},(previous,next)=>previous.visible===next.visible && previous.highlighted===next.highlighted && previous.save===next.save && previous.changed===next.changed &&
  (['id','segments','sources','speakers','capture','retainAudio','audioPurged','audioCleanup','transcriptRevision','liveMinutes','minutes','translationTarget'] as const).every(key=>previous.record[key]===next.record[key]));
