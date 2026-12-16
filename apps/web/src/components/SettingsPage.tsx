import { SectionNavigation } from './AccountNavigation';
import { ModuleConnectionCheck, type ModuleConnectionCheckState } from './ModuleConnectionCheck';
import { api } from '../api';
import { traceEnabled, setTraceEnabled } from '../telemetry';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, SidebarSimple, SlidersHorizontal, Translate, Waveform, Wrench } from '@phosphor-icons/react';
import type { Bootstrap, RecordDetail } from '../model';
import type { useClientUpdates } from '../useClientUpdates';
import { NetworkSettings } from './NetworkSettings';
import { ProviderSettings } from './ProviderSettings';
import { VocabularySettings } from './VocabularySettings';
import { DeviceSettings } from './DeviceSettings';
import { TranslationSettings } from './TranslationSettings';
import { ClientUpdatesPanel, ClientVersion } from './ClientUpdates';
import { Select } from './Select';
import { Button } from './ui';
import './SettingsPage.css';
const AudioBackupSettings=lazy(()=>import('./AudioBackupSettings').then(module=>({default:module.AudioBackupSettings})));
const tabs = [
  ['models','模型与转录', SlidersHorizontal],
  ['audio','音频与原音', Waveform],
  ['vocabulary','词表与翻译', Translate],
  ['updates','更新与诊断', Wrench],
] as const;
const settingsTabs = tabs.map(([id,label,Icon])=>({id,label,Icon}));
export type SettingsTab = typeof tabs[number][0] | 'account';
export type DirtyListener=(module:'providers'|'network'|'vocabulary'|'audio',dirty:boolean)=>void;
type Props={visible?:boolean;onPending?:(dirty:boolean)=>void;reduceTransparency?:boolean;setReduceTransparency?:(value:boolean)=>void;tab:SettingsTab;setTab:(tab:SettingsTab)=>void;voices?:()=>void;openContext?:()=>void;close:()=>void;boot:Bootstrap;record:Pick<RecordDetail,'id'|'language'|'pendingChunks'|'translationTarget'|'capture'>|null;recording:boolean;busy:boolean;updates:ReturnType<typeof useClientUpdates>;saved:(state:Pick<Bootstrap,'providers'|'meetingAutomation'|'audioMinutesDefault'>)=>void;language:(value:string)=>Promise<void>;translated:(value:string)=>void;diagnostics:()=>void;backup:()=>void;sidebarCollapsed?:boolean;toggleSidebar?:()=>void;openMobileSidebar?:()=>void};
export function SettingsPage({visible=true,onPending,reduceTransparency,setReduceTransparency,tab,setTab,close,boot,record,recording,busy,updates,saved,language,translated,diagnostics,backup,sidebarCollapsed,toggleSidebar,openMobileSidebar}:Props) {
  const [collectTrace,setCollectTrace]=useState(traceEnabled);
  const [diagState,setDiagState]=useState<ModuleConnectionCheckState>({status:'idle',message:'',passed:false});
  const handleDiagState=useCallback((next:ModuleConnectionCheckState)=>{setDiagState(current=>current.status===next.status&&current.message===next.message&&current.passed===next.passed?current:next);},[]);
  const [actions,setActions]=useState<HTMLDivElement|null>(null);
  const pagesRef=useRef<HTMLDivElement|null>(null);
  const [pending,setPending]=useState<Record<string,boolean>>({});
  const reportDirty=useCallback<DirtyListener>((key,dirty)=>{
    setPending(current=>Boolean(current[key])===dirty?current:{...current,[key]:dirty});
  },[]);
  const dirty=Object.values(pending).some(Boolean);
  useEffect(()=>{
    onPending?.(dirty);
    if(!visible||!dirty)return;
    const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=true;};
    window.addEventListener('beforeunload',guard);
    return()=>window.removeEventListener('beforeunload',guard);
  },[dirty,visible,onPending]);
  const leave=()=>{if(!dirty||window.confirm('设置还未保存。暂时离开并保留草稿？'))close();};
  const vocabularySave=useRef<(()=>Promise<void>)|null>(null);
  const registerVocabulary=useCallback((save:(()=>Promise<void>)|null)=>{vocabularySave.current=save;},[]);
  const backupSave=useRef<(()=>Promise<void>)|null>(null);
  const registerBackup=useCallback((save:(()=>Promise<void>)|null)=>{backupSave.current=save;},[]);
  const networkSave=useRef<(()=>Promise<void>)|null>(null);
  const registerNetwork=useCallback((save:(()=>Promise<void>)|null)=>{networkSave.current=save;},[]);
  const savePendingSettings=useCallback(async()=>{
    for(const [page,save] of [['models',networkSave],['audio',backupSave],['vocabulary',vocabularySave]] as const){
      try{await save.current?.();}catch(error){setTab?.(page);throw error;}
    }
  },[setTab]);
  const activeTab=tab==='account'?'models':tab;
  useEffect(()=>{if(pagesRef.current)pagesRef.current.scrollTop=0;},[activeTab]);
  return <section className="settings-page" aria-label="设置与诊断" onKeyDown={event=>{if(event.key==='Escape'&&!document.querySelector('dialog[open],[role=listbox]:popover-open,[role=menu]:popover-open')){event.preventDefault();leave();}}}><header className="surface-heading" data-tauri-drag-region="deep">{openMobileSidebar&&<Button variant="ghost" className="mobile-navigation" aria-label="打开项目导航" aria-controls="project-sidebar" onClick={openMobileSidebar}><SidebarSimple size={18}/></Button>}{toggleSidebar&&<Button variant="ghost" className="meeting-sidebar-toggle" aria-label={sidebarCollapsed?'展开项目导航':'折叠项目导航'} aria-controls="project-sidebar" aria-expanded={!sidebarCollapsed} onClick={toggleSidebar}><SidebarSimple size={18}/></Button>}<Button variant="ghost" className="settings-back" aria-label="返回工作台" title="返回工作台" onClick={leave}><ArrowLeft size={17}/></Button><div><h1>设置</h1></div><div className="surface-actions"><div className="settings-action-slot" ref={setActions}/></div></header>
    <SectionNavigation tabs={settingsTabs} value={activeTab} change={setTab} className="studio-section-tabs" label="设置分类"/>
    <div ref={pagesRef} data-active-tab={activeTab} className={activeTab==='vocabulary'?'settings-pages settings-language':'settings-pages'}>
      <div className="settings-tab-panel" hidden={activeTab!=='models'&&activeTab!=='vocabulary'}>{boot.canConfigure?<ProviderSettings localDesktop={boot.localAccount && boot.nativeAudioTransport==='native-file-v1'} section={activeTab==='vocabulary'?'translation':'models'} saved={saved} actionsTarget={activeTab==='updates'?null:actions} onDirty={reportDirty} otherDirty={pending.audio||pending.vocabulary||pending.network||false} beforeSave={savePendingSettings} initialProvider={boot.providers.asrProvider==='doubao-audio-only'?undefined:boot.providers.asrProvider} initialMinutesMode={boot.providers.minutesMode}/>:<p className="muted">当前账户无权修改模型配置。</p>}</div>
      <div className="settings-tab-panel" hidden={activeTab!=='models'}>{boot.canConfigure&&<NetworkSettings onDirty={reportDirty} registerSave={registerNetwork}/>}</div>
      <div className="settings-tab-panel" hidden={activeTab!=='audio'}><DeviceSettings disabled={recording}/>{boot.canConfigure&&<Suspense fallback={<p role="status">正在加载音频设置…</p>}><AudioBackupSettings onDirty={reportDirty} registerSave={registerBackup}/></Suspense>}{record&&<section className="provider-module"><div className="provider-module-copy"><h3>待传音频</h3></div><div className="provider-module-fields"><div className="settings-inline-action"><Button onClick={backup} disabled={busy}>备份待传音频</Button></div></div></section>}</div>
      <div className="settings-tab-panel" hidden={activeTab!=='vocabulary'}><VocabularySettings onDirty={reportDirty} registerSave={registerVocabulary} actionsTarget={!boot.canConfigure&&activeTab==='vocabulary'?actions:null}/>{record&&<><section className="provider-module"><div className="provider-module-copy"><h3>本场识别语言 · 即时生效</h3></div><div className="provider-module-fields"><Select label="当前记录识别语言" readOnly={boot.providers.asrProvider==='sensevoice-local'||busy||['recording','sealed'].includes(record.capture)||record.pendingChunks>0} value={boot.providers.asrProvider==='sensevoice-local'?'auto':record.language} onChange={value=>void language(value)} options={boot.providers.asrProvider==='sensevoice-local'?[{value:'auto',label:'自动识别 · 中英日韩粤'}]:[{value:'auto',label:'自动识别'},{value:'zh',label:'中文'},{value:'en',label:'English'},{value:'ja',label:'日本語'},{value:'ko',label:'한국어'},{value:'yue',label:'粤语'}]}/></div></section><TranslationSettings key={record.id} recordId={record.id} value={record.translationTarget||''} saved={translated}/></>}</div>
      <div className="settings-tab-panel" hidden={activeTab!=='updates'}><section className="provider-module"><div className="provider-module-copy"><h3>客户端更新</h3></div><div className="provider-module-fields"><div className="settings-heading-row"><ClientVersion updates={updates}/></div><ClientUpdatesPanel updates={updates}/></div></section>{setReduceTransparency&&<section className="provider-module"><div className="provider-module-copy"><h3>外观</h3></div><div className="provider-module-fields"><label className="checkbox-label studio-transparency-option"><input type="checkbox" checked={reduceTransparency} onChange={event=>setReduceTransparency(event.target.checked)}/>降低透明度</label></div></section>}<section className="provider-module settings-diagnostics"><div className="provider-module-copy"><h3>诊断信息</h3></div><div className="provider-module-fields"><div className="settings-diagnostics-row"><label className="checkbox-label"><input type="checkbox" checked={collectTrace} onChange={event=>setCollectTrace(setTraceEnabled(event.target.checked))}/><span>记录本次会话的性能数据</span></label><div className="diagnostic-check-actions"><ModuleConnectionCheck label="记录存储服务" revision="record-storage" hideInlineMessage onStateChange={handleDiagState} check={async signal=>{await api('/health','GET',undefined,signal);return '记录服务与存储可访问。';}}/><Button onClick={diagnostics}>导出诊断信息</Button></div></div><p className={`module-check-note is-${diagState.status}`} title={diagState.message||'待检测连接'} aria-hidden="true">{diagState.message||'待检测连接'}</p></div></section></div>
    </div></section>;
}
