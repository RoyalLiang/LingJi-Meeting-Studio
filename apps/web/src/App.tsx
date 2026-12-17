import { setReducedTransparency } from './native-theme';
import { isTauri } from '@tauri-apps/api/core';
import { MeetingActionsPopover } from './components/MeetingActionsPopover';
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { CopySummary } from './sync/journal';
import type { AccountOverview } from './components/PrivateSyncSettings';
import {useMeetingScreenshots} from './audio/meeting-screenshots';
import type {MeetingTarget} from './meeting-automation';
import {MeetingWindowPicker} from './components/MeetingWindowPicker';
import { Auth, type AccountLogin } from './components/AccountLogin';
const loadPrivateSyncSettings = () => import('./components/PrivateSyncSettings').then(module => ({ default: module.PrivateSyncSettings }));
const PrivateSyncSettings = memo(lazy(loadPrivateSyncSettings));
const emptySyncedCopies: CopySummary[] = [];
const emptyContextRecords: RecordListItem[] = [];
import type { SettingsTab } from './components/SettingsPage';
const SettingsPage=lazy(()=>import('./components/SettingsPage').then(module=>({default:module.SettingsPage})));
import {RecordingProgress,RecordingRuntime,createCaptureSignals} from './components/RecordingProgress';
import { WorkbenchContext } from './components/WorkbenchContext';
import type { WorkspaceOverview } from './workspace-model';
import { createPortal } from 'react-dom';
import { GlassNavigation } from './components/AccountNavigation';
import { MeetingSearch } from './components/MeetingSearch';
import { AppSidebar, type WorkspacePage } from './components/AppSidebar';
import { MinutesUsage } from './components/MinutesUsage';
const VoiceprintDialog=lazy(()=>import('./components/VoiceprintDialog').then(module=>({default:module.VoiceprintDialog})));
import { setNativeAudioTransport, nativeCaptureSessions } from './audio/native-runtime';
import { recordingPlaybackState } from './audio/recording-playback';
import { SearchHighlights } from './components/SearchHighlights';
import {knowledgeCitationSelection} from './citation-context';
import type {KnowledgeReference,Minutes as MinutesModel} from './model';
import {minutesAvailable} from './provider-settings';
import {useMeetingAutomation} from './useMeetingAutomation';
import { manualMinutesContent } from '../../../packages/records/src/minutes-quality.mjs';
import { ConnectionStatus } from './components/ConnectionStatus';
import {useLearningService} from './useLearningService';

import { TranscriptionNotice } from './components/TranscriptionNotice';
import { FeedbackNotice } from './components/FeedbackNotice';
import {GitSyncNotifier} from './components/GitSyncNotifier';
import { useClientUpdates } from './useClientUpdates';
import { ClientVersion } from './components/ClientUpdates';
import { useNativeMenuBar } from './useNativeMenuBar';
import { trace, traceCommit, diagnosticTrace } from './telemetry';
import { Archive, ArrowDown, ArrowLeft, ArrowSquareOut, Folder, FolderPlus, House, Check, FileText, GearSix, Moon,
  Plus, SidebarSimple, Translate, MagnifyingGlass, ShareNetwork, SignOut, Sparkle, Sun, Trash, TreeStructure, WarningCircle, Waveform, X } from '@phosphor-icons/react';
import { api, messageOf, setCsrf, setAudioTransport, ApiError } from './api';
import { applyRecordDelta, subscribeToRecord, type ConnectionState } from './record-subscription';
import type { Bootstrap, RecordDetail, RecordListItem, Segment, Evidence } from './model';
import { timecode } from './model';
import type { WorkspaceDirectory } from './workspace-model';
import { WorkspaceHome } from './components/WorkspaceHome';
import { WorkspaceEditor, ArchiveRecords } from './components/WorkspaceDialogs';
import { Toast } from './components/Toast';
import { Brand } from './components/Brand';
import { ScrollToTop } from './components/ScrollToTop';
import { Select } from './components/Select';
import { RecordingPlayback } from './components/RecordingPlayback';
import { CitationContext } from './components/CitationContext';
import type { CitationSelection } from './citation-context';
import { ShareDialog } from './components/ShareDialog';
import type {SharedMeetingData} from './components/SharedMeeting';
import { currentMinutesJob } from './minutes-views';
import { VocabularySettings as VocabularySettingsForm } from './components/VocabularySettings';

import { TranslationSettings } from './components/TranslationSettings';
import { DeviceSettings as DeviceSettingsForm } from './components/DeviceSettings';
import { LiveMeetingControls as MeetingControls } from './components/RecordingProgress';
import { MeetingControls as BaseMeetingControls } from './components/MeetingControls';
import { MeetingFinish } from './components/MeetingFinish';
import { RecordTitle } from './components/RecordTitle';
import { LiveCaptureSetup as CaptureSetup } from './components/RecordingProgress';
import { Button, Modal, Empty, Status } from './components/ui';



import { Notes, type NoteDraft } from './components/Notes';
import { CaptureController, capabilities, importAudio, type CaptureIssue } from './audio/controller';
import type { CaptureSignal } from './audio/signal';
import { clearRecordAudio, setLocalQueueBackend, drainQueue, resetAudioUploadBackoff, localManifests, pendingCount, setQueueRecords, downloadPendingAudio } from './audio/queue';

const SharedMeeting=lazy(()=>import('./components/SharedMeeting').then(module=>({default:module.SharedMeeting})));
const TranscriptHistory=lazy(()=>import('./components/Transcript').then(module=>({default:module.TranscriptHistory})));
const LazyMinutesPanel=lazy(()=>import('./components/Minutes').then(module=>({default:module.MinutesPanel})));
const MemoNotes=memo(Notes,(prev,next)=>
  prev.record.id===next.record.id&&prev.record.notes===next.record.notes&&prev.record.notesRevision===next.record.notesRevision&&
  prev.active===next.active&&prev.drafts===next.drafts&&prev.save===next.save&&prev.getPlaybackTime===next.getPlaybackTime
);
const MinutesPanel=memo(LazyMinutesPanel,(prev,next)=>
  (!prev.visible&&!next.visible&&prev.record.id===next.record.id&&prev.settingsOpen===next.settingsOpen)||
  (['id','capture','jobs','minutes','liveMinutes','minuteVersions','minutesRevision','notesRevision','autoMinutes','realtime','realtimeAudioConsent','segments','speakers','transcriptRevision','pendingChunks'] as const).every(key=>prev.record[key]===next.record[key])&&
  prev.contextVisible===next.contextVisible&&prev.visible===next.visible&&prev.busy===next.busy&&prev.settingsOpen===next.settingsOpen&&
  prev.modelReady===next.modelReady&&prev.realtimeMode===next.realtimeMode&&prev.audioOnly===next.audioOnly&&
  prev.viewTarget===next.viewTarget&&prev.focusTarget===next.focusTarget&&prev.focusSuspended===next.focusSuspended&&
  prev.cite===next.cite&&prev.openTranscript===next.openTranscript&&prev.seekSource===next.seekSource&&
  prev.generate===next.generate&&prev.edit===next.edit&&prev.automate===next.automate&&prev.closeSettings===next.closeSettings&&prev.historyActionsRef===next.historyActionsRef
);
const CurrentDiscussion=lazy(()=>import('./components/CurrentDiscussion').then(module=>({default:module.CurrentDiscussion})));
const TranslationPanel=lazy(()=>import('./components/TranslationPanel').then(module=>({default:module.TranslationPanel})));
const LearningReview=lazy(()=>import('./components/LearningReview').then(module=>({default:module.LearningReview})));
const ProviderSettings = memo(lazy(() => import('./components/ProviderSettings').then(module=>({default:module.ProviderSettings}))));
const VocabularySettings = memo(VocabularySettingsForm);
const DeviceSettings = memo(DeviceSettingsForm);
const AudioBackupSettings=lazy(()=>import('./components/AudioBackupSettings').then(module=>({default:module.AudioBackupSettings})));
const MemoAppSidebar = memo(AppSidebar);
const MemoWorkbenchContext = memo(WorkbenchContext);
const MemoSettingsPage = memo(SettingsPage);


function SharedView({ token }: { token: string }) {
  const [data, setData] = useState<SharedMeetingData>(), [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController(); let loading = false;
    let retry:number|undefined,failures=0;
    setData(undefined);setError('');
    const load = async () => {
      if (loading) return; loading = true;
      try { const result = await api<SharedMeetingData>(`/shared/${token}`, 'GET', undefined, controller.signal); if (!controller.signal.aborted) { failures=0;window.clearTimeout(retry);setData(result); setError(''); } }
      catch (error) {
        if(controller.signal.aborted)return;
        const transient=!(error instanceof ApiError)||[408,429].includes(error.status)||error.status>=500;
        if(transient&&failures++===0){
          setError('连接中断，正在重新验证分享…');
          retry=window.setTimeout(()=>void load(),2000);
        }else{setError(messageOf(error));setData(undefined);}
      }
      finally { loading = false; }
    };
    void load(); const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15000);
    const visible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', visible);
    return () => { clearInterval(timer); window.clearTimeout(retry); document.removeEventListener('visibilitychange', visible); controller.abort(); };
  }, [token]);
  return <Suspense fallback={<p role="status">正在加载共享纪要…</p>}><SharedMeeting data={data} error={error}/></Suspense>;
}
export default function App() {
  const shared = location.pathname.match(/^\/share\/([A-Za-z0-9_-]+)$/);
  return shared ? <SharedView token={shared[1]}/> : <Workspace/>;
}
const ExportDialog = lazy(() => import('./components/ExportDialog').then(module=>({default:module.ExportDialog})));
const MeetingAgentCenter = memo(lazy(() => import('./components/MeetingAgentCenter')));

const meetingTabs = [
  { id:'minutes', label:'纪要', Icon:TreeStructure },
  { id:'transcript', label:'转录', Icon:Waveform },
  { id:'notes', label:'手记', Icon:FileText },
] as const;

function Workspace() {
  const [workspacePage,setWorkspacePage]=useState<WorkspacePage>('overview'),[sidebarOpen,setSidebarOpen]=useState(false),[voiceOpen,setVoiceOpen]=useState(false);
  const closeSidebar=useCallback(()=>setSidebarOpen(false),[]);
  const [sidebarCollapsed,setSidebarCollapsed]=useState(false);
  const [reduceTransparency,setReduceTransparency]=useState(()=>{try{return document.documentElement.hasAttribute('data-studio-opaque');}catch{return false;}});
  useEffect(()=>setReducedTransparency(reduceTransparency),[reduceTransparency]);
  useEffect(() => {
    if (!isTauri() || !/Mac/i.test(navigator.platform || navigator.userAgent || '')) return;
    document.documentElement.dataset.macosOverlay = 'true';
    let active = true;
    let unlisten: (() => void) | undefined;
    let onWindowResize: (() => void) | undefined;
    void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
      const win = getCurrentWindow();
      const syncFullscreen = async () => {
        try {
          const full = await win.isFullscreen();
          if (!active) return;
          if (full) document.documentElement.dataset.macosFullscreen = 'true';
          else delete document.documentElement.dataset.macosFullscreen;
        } catch { /* ignore unsupported window state reads */ }
      };
      onWindowResize = () => { void syncFullscreen(); };
      window.addEventListener('resize', onWindowResize);
      await syncFullscreen();
      if (!active) return;
      unlisten = await win.onResized(() => { void syncFullscreen(); });
    }).catch(() => undefined);
    return () => {
      active = false;
      if (onWindowResize) window.removeEventListener('resize', onWindowResize);
      unlisten?.();
      delete document.documentElement.dataset.macosOverlay;
      delete document.documentElement.dataset.macosFullscreen;
    };
  }, []);
  const [transcriptTarget,setTranscriptTarget]=useState<{recordId:string;segmentId:string}|null>(null);
  const [searchMatch,setSearchMatch]=useState<{recordId:string;query:string}|null>(null);
  const [playbackSeek,setPlaybackSeek]=useState<{recordId:string;ms:number;play:boolean}|null>(null);
  const [expandedPlayback,setExpandedPlayback]=useState(false);
  const playbackTime=useRef(0);
  const reportPlaybackTime=useCallback((ms:number)=>{playbackTime.current=ms;},[]);

  const [contextOpen,setContextOpen]=useState(false),[workspaceOverview,setWorkspaceOverview]=useState<WorkspaceOverview|null>(null);
  const closeContext=useCallback(()=>setContextOpen(false),[]);
  const [meetingPage,setMeetingPage]=useState<'minutes'|'transcript'|'notes'>('minutes'),[recordHeaderTarget,setRecordHeaderTarget]=useState<HTMLDivElement|null>(null);
  const [meetingViewsTarget,setMeetingViewsTarget]=useState<HTMLDivElement|null>(null);
  const [automationVisible,setAutomationVisible]=useState(false),[automationTasksTarget,setAutomationTasksTarget]=useState<HTMLDivElement|null>(null);
  const [agentOpen,setAgentOpen] = useState(() => new URLSearchParams(location.search).get('agent') === '1');
  const prevAutomationVisible=useRef(false);
  useEffect(()=>{
    if(prevAutomationVisible.current&&!automationVisible&&agentOpen)setContextOpen(false);
    prevAutomationVisible.current=automationVisible;
  },[automationVisible,agentOpen]);
  const discardAccountLogin = useCallback((login?: AccountLogin) => { login?.material.fill(0); }, []);
  const [boot, setBoot] = useState<Bootstrap | null>(null), [authReady, setAuthReady] = useState(false), [loading, setLoading] = useState(true);
  const syncCompanion = Boolean(boot?.privateSync && !boot.localAccount);
  const desktopAccount = Boolean(boot?.localAccount && boot.privateSync);
  const [syncEmail, setSyncEmail] = useState<string | null>();
  const [syncedCopies, setSyncedCopies] = useState<CopySummary[]>([]);
  const copyOpener = useRef<((copy: CopySummary, onFailure: (error: string) => void) => void) | null>(null);
  const [accountOverview, setAccountOverview] = useState<AccountOverview>();
  const [records, setRecords] = useState<RecordListItem[]>([]), [query, setQuery] = useState(''), [id, setId] = useState(new URLSearchParams(location.search).get('record') || ''), [record, setRecord] = useState<RecordDetail | null>(null);
  useEffect(()=>{playbackTime.current=0;setExpandedPlayback(false);setPlaybackSeek(null);},[id]);
  useEffect(()=>{
    if(!expandedPlayback)return;
    const key=(event:KeyboardEvent)=>{
      if(event.key==='Escape'&&!document.querySelector('dialog[open],[role=listbox]:popover-open'))setExpandedPlayback(false);
    };
    window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);
  },[expandedPlayback]);
  useEffect(()=>{setMeetingPage('minutes');},[id]);
  const receivingMobile = record?.id === id && record.syncRecording === true && record.capture === 'recording';
  useEffect(() => {
    if (receivingMobile) setMeetingPage('transcript');
  }, [id, receivingMobile]);
  const learningService=useLearningService(Boolean(authReady && boot?.learning?.enabled));
  const [uploadIssue, setUploadIssue] = useState('');
  const [localAudio, setLocalAudio] = useState<{recordId:string;manifests:Awaited<ReturnType<typeof localManifests>>}>({recordId:'',manifests:[]});
  const uploadingNow = useRef(false);
  const [requestError, setError] = useState(''), [busy, setBusy] = useState(false), [translationOpen, setTranslationOpen] = useState(false);
  const closeTranslation=useCallback(()=>setTranslationOpen(false),[]);
  const [backendExited, setBackendExited] = useState(false);
  const error = backendExited ? '本机记录服务已退出，请重新打开聆记以恢复连接。' : requestError;
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    let active = true;
    const listener = import('@tauri-apps/api/event').then(({listen}) =>
      listen<string>('client-backend-exited', () => {
        if (active) setBackendExited(true);
      })
    ).catch(() => undefined);
    return () => { active = false; void listener.then(stop => stop?.()); };
  }, []);

  const [capturePhase, setCapturePhase] = useState<'idle' | 'starting' | 'stopping'>('idle');
  const [minutesSettingsOpen, setMinutesSettingsOpen] = useState(false), [noticeVersion, setNoticeVersion] = useState(0);
  useEffect(() => { setMinutesSettingsOpen(false); }, [id]);
  const [toast, setToast] = useState({ message: '', key: 0 });
  const dismissToast = useCallback(() => { setToast(current => ({ ...current, message: '' })); setError(''); setCaptureIssues([]); }, []);
  const showToast = useCallback((message: string) => { setError(''); setToast(current => ({ message, key: current.key + 1 })); }, []);
  useEffect(()=>{if(record?.audioBackup?.status==='failed')showToast('音频备份未完成，请在设置中检查目录或磁盘。');},[record?.id,record?.audioBackup?.status,showToast]);
  const [knowledgeCitation,setKnowledgeCitation]=useState<({recordId:string}&KnowledgeReference)|null>(null);
  const selectRecord = useCallback((next: string,reference?:KnowledgeReference) => { dismissToast(); closeContext(); setTranscriptTarget(null); setAgentOpen(false); setKnowledgeCitation(reference?{recordId:next,minutesRevision:reference.minutesRevision,transcriptRevision:reference.transcriptRevision,evidence:reference.evidence}:null); setId(next); }, [closeContext,dismissToast]);
  const [directories,setDirectories] = useState<WorkspaceDirectory[]>([]), [scope,setScope] = useState(() => { const value=new URLSearchParams(location.search).get('workspace') || 'all'; return /^(all|[a-f0-9-]{36})$/.test(value) ? value : 'all'; });
  const [archiveIds,setArchiveIds] = useState<string[]>([]), [archiveInitial,setArchiveInitial] = useState<string|null>(null), [editingDirectory,setEditingDirectory] = useState<WorkspaceDirectory|undefined>(), [homeVersion,setHomeVersion] = useState(0);
  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const noteDrafts = useRef(new Map<string,NoteDraft>());
  const recordCache = useRef(new Map<string, RecordDetail>());
  const cacheEpoch = useRef(0);
  const listRequest = useRef(0), listView = useRef({query, scope});
  listView.current = {query, scope};
  const bootListReady = useRef(false);
  const [retryVersion, setRetryVersion] = useState(0);
  const rememberRecord = useCallback((detail: RecordDetail) => {
    const cache = recordCache.current, previous = cache.get(detail.id);
    // A late GET must not undo a newer durable ACK or completed capture.
    if (previous && BigInt(detail.cursor) < BigInt(previous.cursor)) return;
    cache.delete(detail.id); cache.set(detail.id, detail);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
    if (mounted.current && activeId.current === detail.id) setRecord(detail);
  }, []);
  const [minutesActions,setMinutesActions]=useState<HTMLDivElement|null>(null);
  const [focusTarget,setFocusTarget]=useState<HTMLDivElement|null>(null);
  const [gitActions,setGitActions]=useState<HTMLDivElement|null>(null);
  const [modal, setModal] = useState<'new' | 'settings' | 'share' | 'export' | 'delete' | 'import-text' | 'capture' | 'meeting-visual' | 'finish' | 'directory' | 'archive' | 'learning' | 'search' | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('models');
  const accountOpen = modal === 'settings' && settingsTab === 'account';
  function openSettings(tab?: SettingsTab) {
    closeContext();
    closeTranslation();
    setSidebarOpen(false);
    setSettingsTab(current => tab ?? (current === 'account' ? 'models' : current));
    setModal('settings');
  }
  const [settingsDirty,setSettingsDirty]=useState(false);
  const settingsVisible=modal==='settings'&&!accountOpen;
  const settingsRecord=useMemo(()=>record&&({
    id:record.id, language:record.language, pendingChunks:record.pendingChunks,
    translationTarget:record.translationTarget, capture:record.capture,
  }),[record?.id,record?.language,record?.pendingChunks,record?.translationTarget,record?.capture]);
  const [visited,setVisited]=useState({home:false,agent:false});
  const homeActive=!id&&!agentOpen&&workspacePage!=='workspaces'&&modal!=='settings';
  useEffect(()=>{setVisited(current=>{
    const next={home:current.home||homeActive,agent:current.agent||agentOpen};
    return next.home===current.home&&next.agent===current.agent?current:next;
  });},[homeActive,agentOpen]);

  const [signals]=useState(createCaptureSignals);
  const [connectedKinds,setConnectedKinds]=useState<CaptureSignal['kind'][]>([]);
  const setSignals=(next:CaptureSignal[])=>{signals.update(next);const kinds=next.map(signal=>signal.kind);setConnectedKinds(previous=>previous.join(',')===kinds.join(',')?previous:kinds);};
  const [captureIssues, setCaptureIssues] = useState<CaptureIssue[]>([]);
  const pendingQuickCleanup = useRef<{id:string;cursor:string}|null>(null);
  const [recording, setRecording] = useState(false), [pending, setPending] = useState(0), [online, setOnline] = useState(navigator.onLine);
  useEffect(()=>{if(recording)pendingQuickCleanup.current=null;},[recording]);
  useEffect(()=>{
    if(!authReady||recording||busy)return;
    const key=(event:KeyboardEvent)=>{
      if(!event.isComposing&&event.keyCode!==229&&(event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'&&!document.querySelector('dialog[open]')){
        event.preventDefault();setModal('search');
      }
    };
    window.addEventListener('keydown',key);
    return()=>window.removeEventListener('keydown',key);
  },[authReady,recording,busy]);
  useEffect(()=>{
    if(!searchMatch||record?.id!==searchMatch.recordId)return;
    const needle=searchMatch.query.normalize('NFKC').toLocaleLowerCase();
    const match=needle?record.segments.find(segment=>segment.text.normalize('NFKC').toLocaleLowerCase().includes(needle)):undefined;
    if(match){setTranscriptTarget({recordId:record.id,segmentId:match.id});setMeetingPage('transcript');}
    setSearchMatch(null);
  },[searchMatch,record]);
  const localBackend = Boolean(boot?.localAccount);
  const [evidence, setEvidence] = useState<CitationSelection | null>(null), [importProgress, setImportProgress] = useState<number | null>(null);
  const importRequest = useRef<AbortController | null>(null);
  const scrollRoot = useRef<HTMLDivElement>(null);
 const meetingScroll = useRef<Record<string,number>>({});
 const switchMeetingPage = (page:typeof meetingPage) => {
  if(page===meetingPage)return;
  meetingScroll.current[`${id}:${meetingPage}`]=scrollRoot.current?.scrollTop||0;
  if(page!=='transcript')setTranscriptTarget(null);
  setMeetingPage(page);
 };
 useLayoutEffect(()=>{
   if(meetingPage==='transcript' && transcriptTarget?.recordId===id)return;
   if(scrollRoot.current&&id)scrollRoot.current.scrollTop=meetingScroll.current[`${id}:${meetingPage}`]||0;},[id,meetingPage]);
  const stopping = useRef(false), capture = useRef<CaptureController | null>(null), activeId = useRef(''), mounted = useRef(true), fileInput = useRef<HTMLInputElement>(null);
  const [linkedMeeting,setLinkedMeeting]=useState<{id:string;app?:MeetingTarget['app']}>();
  const nativeWindows=localBackend && boot?.nativeAudioTransport==='native-file-v1' && isTauri() && /Mac/.test(navigator.userAgent);
  const screenshotSession = (nativeWindows && record?.id===activeId.current ? capture.current?.sources : record?.sources)?.find(source=>!source.stopped)?.sessionId;
  const targets=boot?.meetingAutomation;
  const linkedApp=linkedMeeting?.id===record?.id ? linkedMeeting?.app : undefined;
  const windowScope=linkedApp ? ((linkedApp==='feishu'?targets?.feishu:targets?.browser) ? linkedApp : undefined)
    : targets?.browser ? (targets.feishu?'all':'browser') : targets?.feishu?'feishu':undefined;
  const screenshots = useMeetingScreenshots(record?.id,screenshotSession,
    authReady&&recording&&!stopping.current&&record?.id===activeId.current&&(nativeWindows || record?.capture==='recording'),
    nativeWindows,targets?.screenshots && linkedMeeting?.id!=='' ? windowScope : undefined,Boolean(linkedApp && targets?.enabled));
  async function startLinkedMeeting(app?:MeetingTarget['app']) {
    setLinkedMeeting({id:'',app});
    let started;
    try { started=await quickRecord();return started; }
    finally { setLinkedMeeting(started ? {id:started,app} : undefined); }
  }
  const pendingStop = useRef<{recordId:string;mode:'pause'|'seal';title:string}|null>(null);
  // Keep ownership while a failed seal needs retry after capture has stopped.
  const sealing = pendingStop.current?.recordId===activeId.current && pendingStop.current?.mode==='seal';
  const meetingAutomation=useMeetingAutomation(authReady && !syncCompanion ? boot?.meetingAutomation : undefined,{
    id:record?.id || '',recording:recording || sealing,paused:record?.capture==='paused',
    busy:busy || stopping.current,startBlocked:loading || Boolean(modal),
    windowClosedAt:screenshots?.windowClosedAt,sealing:!recording && sealing
  },{
    start:app=>startLinkedMeeting(app),
    stop:async ownedId=>activeId.current===ownedId ? stopCapture('seal') : false,
    error:setError
  });
  useNativeMenuBar({ authenticated: authReady, recordTitle: record?.title || '', capture: record?.capture || 'idle', recording, busy: loading || busy || stopping.current,
    connection: !online && !localBackend ? 'offline' : !id ? 'idle' : connectionState }, {
    pause: () => { if (!stopping.current) void stopCapture('pause'); },
    resume: () => { void startCapture('meeting'); },
    finish: () => { setError(''); setModal('finish'); },
    settings: () => openSettings(),
    microphone: () => { void toggleMicrophone(); }
  });
  const updates = useClientUpdates({ authenticated: authReady, recording, paused: record?.capture === 'paused', busy: busy || stopping.current });
  const bootRequest = useRef<Promise<boolean> | null>(null);
  const loadBoot = useCallback(() => {
    if (bootRequest.current) return bootRequest.current;
    const request = (async () => {
    cacheEpoch.current++; recordCache.current.clear(); bootListReady.current=false; setError(''); try { const b = await api<Bootstrap>('/bootstrap'); setCsrf(b.csrf);
        if (b.privateSync && !b.localAccount) {
          setBoot(b); setAuthReady(true); return true;
        }
        setAudioTransport(b.audioTransport); setNativeAudioTransport(b.nativeAudioTransport); setLocalQueueBackend(Boolean(b.localAccount)); const [list, folders] = await Promise.all([api<{records: RecordListItem[]}>('/records'), api<{workspaces:WorkspaceDirectory[]}>('/workspaces')]);
        setQueueRecords(list.records.map(r => r.id)); setDirectories(folders.workspaces);
        bootListReady.current = !listView.current.query && listView.current.scope === 'all';
        if (bootListReady.current) setRecords(list.records);
        setBoot(b); setAuthReady(true);
        const native = await nativeCaptureSessions();
        const current = native.find(source => !source.stopped) || native.at(-1);
        if (current && !capture.current) {
          let detail: RecordDetail;
          try { detail = await api<RecordDetail>(`/records/${current.recordId}`); }
          catch (error) { if (error instanceof ApiError && [404,410].includes(error.status)) return true; throw error; }
          selectRecord(detail.id); activeId.current = detail.id; rememberRecord(detail);
          if (['recording','paused'].includes(detail.capture)) {
            const controller = controllerFor(detail.id);
            if ('restore' in controller) { capture.current = controller; await controller.restore(native.filter(source => source.recordId === detail.id)); setRecording(controller.active); }
          }
        }
        return true; }
    catch (e) { if (!(e instanceof ApiError && e.status === 401) && (localBackend || navigator.onLine)) setError(messageOf(e));
        setAuthReady(false);
        return false; } finally { setLoading(false); }
    })();
    bootRequest.current = request;
    void request.then(() => { if (bootRequest.current === request) bootRequest.current = null; });
    return request;
  }, []);
  const refreshProviders = useCallback((state: Pick<Bootstrap,'providers'|'meetingAutomation'|'audioMinutesDefault'>) => {
    setBoot(current => current ? {...current,...state} : current);
  }, []);
  useEffect(() => { void loadBoot(); mounted.current = true; return () => { mounted.current = false; importRequest.current?.abort(); void capture.current?.stop(); }; }, [loadBoot]);
  const loadList = useCallback(async (signal?: AbortSignal) => {
    if (listView.current.query !== query || listView.current.scope !== scope) return;
    const version = ++listRequest.current, epoch = cacheEpoch.current;
    const result = await api<{ records: RecordListItem[] }>(`/records?q=${encodeURIComponent(query)}&workspace=${encodeURIComponent(scope)}`, 'GET', undefined, signal);
    if (!signal?.aborted && version === listRequest.current && epoch === cacheEpoch.current && listView.current.query === query && listView.current.scope === scope) setRecords(result.records);
  }, [query,scope]);
  const refresh = useCallback(async () => {
    const current = activeId.current; if (!current) return;
    const epoch = cacheEpoch.current; const detail = await api<RecordDetail>(`/records/${current}`); if (epoch === cacheEpoch.current) rememberRecord(detail);
  }, [rememberRecord]);
  useEffect(() => {
    if (!authReady || syncCompanion) return;
    if (bootListReady.current) {
      bootListReady.current = false;
      if (!query && scope === 'all') return;
    }
    const controller = new AbortController(); const timer = setTimeout(() => { loadList(controller.signal).catch(e => { if (e.name !== 'AbortError') setError(messageOf(e)); }); }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [loadList, authReady, syncCompanion]);
  useEffect(() => {
    if (activeId.current !== id || !authReady) { void capture.current?.stop(); capture.current = null; setSignals([]); }
    activeId.current = id; if (!authReady) { cacheEpoch.current++; recordCache.current.clear(); noteDrafts.current.clear(); } setRecord(recordCache.current.get(id) || null); setTranslationOpen(false); setEvidence(null);
  }, [id, authReady]);
  useEffect(() => { const params=new URLSearchParams({workspace:scope});if(id)params.set('record',id); history.replaceState(null,'',`?${params}`); }, [id,scope]);
  useEffect(() => {
    if (!id || !authReady || syncCompanion) { setConnectionState('idle'); return; }
    const epoch = cacheEpoch.current;
    return subscribeToRecord<RecordDetail>({
      recordId: id, localBackend, heartbeatExpected: true,
      applyDelta: applyRecordDelta,
      loadRecord: signal => api<RecordDetail>(`/records/${id}`, 'GET', undefined, signal),
      onRecord: detail => { if (epoch === cacheEpoch.current && mounted.current && activeId.current === id){trace('view.received',{recordId:detail.id,cursor:detail.cursor});rememberRecord(detail);} },
      onState: setConnectionState,
      onFatal: error => { recordCache.current.delete(id); setRecord(null); setError(messageOf(error)); if (error instanceof ApiError && error.status === 401) setAuthReady(false); }
    });
  }, [id, authReady, online, localBackend, retryVersion, rememberRecord, syncCompanion]);
  useEffect(() => {
    if (!authReady || id || syncCompanion) return;
    const controller = new AbortController();
    const probe = async () => {
      try { await api('/health', 'GET', undefined, controller.signal); if (!controller.signal.aborted) setConnectionState('connected'); }
      catch { if (!controller.signal.aborted) setConnectionState('unavailable'); }
    };
    void probe(); const timer = setInterval(() => { if (document.visibilityState === 'visible') void probe(); }, 15000);
    const visible = () => { if (document.visibilityState === 'visible') void probe(); };
    document.addEventListener('visibilitychange', visible);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [authReady, id, online, retryVersion, syncCompanion]);
  const refreshLocalAudio = useCallback(async () => {
    const recordId=activeId.current;
    const [count,manifests]=await Promise.all([pendingCount(recordId),recordId ? localManifests(recordId) : Promise.resolve([])]);
    if(activeId.current===recordId) {setPending(count);setLocalAudio(current => current.recordId===recordId && JSON.stringify(current.manifests)===JSON.stringify(manifests) ? current : {recordId,manifests});}
  },[]);
  const upload = useCallback(async () => {
    if(uploadingNow.current) return;
    uploadingNow.current=true;
    try { await drainQueue(()=>{void refreshLocalAudio();}); await refreshLocalAudio();setUploadIssue(''); }
    catch(e) {
      if(e instanceof ApiError && (e.code==='service_unavailable'||e.status>=500)) setUploadIssue('记录服务连接中断，音频正缓存在本机，将自动重试保存。请保持应用开启。');
      else if(navigator.onLine||localBackend) setError(messageOf(e));
    } finally {uploadingNow.current=false;}
  },[localBackend,refreshLocalAudio]);
  useEffect(()=>{if(authReady&&id)void refreshLocalAudio().catch(e=>setError(messageOf(e)));},[id,authReady,refreshLocalAudio]);
  useEffect(() => {
    if (!authReady) return; const network = () => { setOnline(navigator.onLine); if (navigator.onLine) resetAudioUploadBackoff(); if (navigator.onLine || localBackend) void upload(); };
    addEventListener('online', network); addEventListener('offline', network); const timer = setInterval(() => { if (recording || pending || document.visibilityState === 'visible') void upload(); }, recording || pending ? 2500 : 15000);
    const visible = () => { if (document.visibilityState === 'visible') void upload(); };
    document.addEventListener('visibilitychange', visible); void upload();
    return () => { removeEventListener('online', network); removeEventListener('offline', network); document.removeEventListener('visibilitychange', visible); clearInterval(timer); };
  }, [authReady, upload, localBackend, recording, Boolean(pending)]);
  useEffect(() => { const warn = (event: BeforeUnloadEvent) => { if (recording || pending || noteDrafts.current.size) { event.preventDefault(); event.returnValue = ''; } }; addEventListener('beforeunload', warn); return () => removeEventListener('beforeunload', warn); }, [recording, pending]);
  useEffect(() => { const escape = (e: KeyboardEvent) => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Escape' && !document.querySelector('dialog[open]')) setTranslationOpen(false); }; addEventListener('keydown', escape); return () => removeEventListener('keydown', escape); }, []);
  useEffect(() => { if(record) traceCommit(record.id,record.cursor); }, [record?.cursor]);
  useEffect(() => {
    if (!record) return;
    setRecords(current => {
      const item = current.find(item => item.id === record.id);
      if (!item || (item.title === record.title && item.capture === record.capture && item.hasMinutes === Boolean(record.minutes || record.liveMinutes))) return current;
      return current.map(item => item.id === record.id ? { ...item, title: record.title, capture: record.capture, hasMinutes: Boolean(record.minutes || record.liveMinutes) } : item);
    });
  }, [record?.id, record?.title, record?.capture, record?.minutesRevision, record?.liveMinutes]);
  useEffect(() => { if (!authReady) dismissToast(); }, [authReady, dismissToast]);
  const mutate = useCallback(async (path: string, method: string, body?: unknown, blocking = true) => {
    if (blocking) setBusy(true); setError(''); try { await api(path, method, body); try { await Promise.all([method === 'DELETE' && path === `/records/${activeId.current}` ? Promise.resolve() : refresh(), loadList()]); } catch { showToast('修改已保存，页面更新暂时失败；连接恢复后将自动刷新。'); } return true; }
    catch (e) { setError(messageOf(e)); return false; } finally { if (blocking) setBusy(false); }
  }, [refresh,loadList,showToast]);
  const saveTranscript = useCallback((segment: Segment,text: string,speaker: string) => mutate(`/records/${id}/segments/${segment.id}`, 'PATCH', {revision:segment.revision,text,speaker}), [id,mutate]);
  const refreshTranscript = useCallback(() => void refresh().catch(e => setError(messageOf(e))), [refresh]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget); setBusy(true); setError('');
    try { const r = await api<RecordDetail>('/records', 'POST', { workspaceId: scope==='all'?null:scope, title: form.get('title'), language: form.get('language'), retentionDays: Number(form.get('retentionDays')), retainAudio: true, autoMinutes: form.has('autoMinutes'), realtimeAudioConsent: form.has('autoMinutes') && form.has('audioConsent') && ['openai-realtime', 'doubao-audio', 'doubao-audio-only'].includes(boot?.providers.minutesMode || '') });
      const list = await api<{records: RecordListItem[]}>('/records'); setQueueRecords(list.records.map(r => r.id)); await loadList(); selectRecord(r.id); setModal(null); await loadList(); } catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  }
  async function stopCapture(mode: 'pause' | 'seal' = 'seal', title = '', interrupted = false) {
    if (stopping.current) return false;
    const controller = capture.current; let completed = false;
    if (pendingStop.current?.recordId === activeId.current) { if (pendingStop.current.mode === 'seal') mode = 'seal'; if (!title.trim()) title = pendingStop.current.title; }
    pendingStop.current = {recordId:activeId.current,mode,title};
    const finishingScreenshots = screenshots.stop();
    stopping.current = true; setBusy(true); setCapturePhase('stopping'); setError('');
    try {
      try {
        if (mode === 'pause' && controller && 'pause' in controller) await controller.pause();
        else await controller?.stop();
      } catch (error) { if (!interrupted || controller && 'finishNative' in controller) throw error; }
      setRecording(false);
      if (controller && 'finishNative' in controller) await controller.finishNative(mode);
      await finishingScreenshots;
      if (!activeId.current) return false;
      const current = await api<RecordDetail>(`/records/${activeId.current}`, 'GET', undefined, AbortSignal.timeout(15000));
      const manifests = [...await localManifests(current.id), ...(controller && 'nativeManifests' in controller ? controller.nativeManifests : [])];
      if (title.trim() && title.trim() !== current.title) await api(`/records/${current.id}`, 'PATCH', {title:title.trim()}, AbortSignal.timeout(15000));
      const alreadyEnded = ['sealed','completed'].includes(current.capture);
      const saved = mode === 'pause' && alreadyEnded ? current : await api<RecordDetail>(`/records/${current.id}/${mode}`, 'POST', {
        sources: current.sources.map(source => ({ sourceId: source.id, sessionId: source.sessionId, epoch: source.epoch, lastSequence: source.lastSequence ?? manifests.find(m => m.sourceId === source.id)?.lastSequence ?? source.watermark }))
      }, AbortSignal.timeout(15000));
      rememberRecord(saved); setModal(null);
      // Local persistence and sealing are the finish barrier. Network upload
      // and ASR continue independently, including after a lost connection.
      void upload().catch(e => setError(messageOf(e)));
      void Promise.allSettled([refresh(), loadList()]);
      completed = true; pendingStop.current = null;
      showToast(mode === 'pause' && !alreadyEnded ? '已暂停' : '会议已结束');
      return true;
    } catch (e) { setError(messageOf(e)); return false; }
    finally { stopping.current = false; setRecording(completed ? false : Boolean(controller?.active)); setBusy(false); setCapturePhase('idle'); if (completed && mode === 'seal' && capture.current === controller) capture.current = null; }
  }
  function captureAllowed() {
    if (!boot?.providers.asr && !boot?.providers.fixture) { setError(boot?.providers.minutesMode === 'doubao-audio-only' ? '请先在设置中连接豆包音频模型。' : boot?.providers.asrProvider === 'sensevoice-local' ? '本地模型未安装或尚未就绪。请选择云端转录服务，或重新安装并勾选本地模型。' : '请先在设置中连接转录服务。'); return false; }
    if (!capabilities().secure || !capabilities().worklet) { setError('当前环境不支持安全音频采集，请使用 HTTPS 的现代浏览器或导入文件。'); return false; }
    return true;
  }
  function controllerFor(recordId: string | Promise<string>) {
    const controller = new CaptureController(recordId, () => {}, (error, continuing) => {
      if (capture.current !== controller) return;
      if (continuing) { setRecording(controller.active); setError(messageOf(error)); return; }
      setRecording(false);
      void stopCapture('pause', '', true).finally(() => { if (capture.current === controller) setError(messageOf(error)); });
      setError(messageOf(error));
    }, () => { void refreshLocalAudio().catch(e=>setError(messageOf(e))); void upload(); }, () => {
      if (capture.current === controller) void stopCapture('pause');
    }, setSignals);
    return controller;
  }
  async function quickRecord() {
    if (recording || busy || !captureAllowed()) return;
    setError(''); setCaptureIssues([]); setBusy(true); setCapturePhase('starting');
    void capture.current?.stop(); capture.current = null;
    const audioMode = ['openai-realtime', 'doubao-audio', 'doubao-audio-only'].includes(boot?.providers.minutesMode || '');
    const created = api<RecordDetail>('/records', 'POST', { workspaceId: scope==='all'?null:scope, retainAudio: true, autoMinutes: Boolean(minutesAvailable(boot?.providers)) && (!audioMode || boot?.audioMinutesDefault || Boolean(boot?.providers.textMinutes) && boot?.providers.minutesMode!=='doubao-audio-only'), realtimeAudioConsent: audioMode && boot?.audioMinutesDefault===true });
    const controller = capture.current = controllerFor(created.then(next => next.id));
    // Request permissions in this click, before waiting for the new record ID.
    const started = controller.startMeeting();
    void started.catch(() => {}); // Creation and microphone permissions settle independently.
    try {
      const next = await created;
      activeId.current = next.id; selectRecord(next.id); rememberRecord(next); setModal(null);
      const issues = await started; setCaptureIssues(issues); setRecording(controller.active);
      if (issues.length) {
        if (controller.active) setError(issues.map(issue => issue.message).join('；'));
        else {
          pendingQuickCleanup.current={id:next.id,cursor:next.cursor};
          setModal('capture');
        }
      }
      // Refresh failure must not stop an already active capture or suppress automation.
      void (async () => {
        const list = await api<{records: RecordListItem[]}>('/records');
        setQueueRecords(list.records.map(item => item.id));
        await loadList(); await refresh();
      })().catch(e => setError(messageOf(e)));
      return controller.active ? next.id : undefined;
    } catch (e) {
      try { await started; } catch { /* Preserve the original create/start error. */ }
      let message = messageOf(e);
      try { await controller.stop(); } catch (failure) { message += '；停止采集失败：' + messageOf(failure); }
      capture.current = null; setRecording(false); setError(message);
    } finally { setBusy(false); setCapturePhase('idle'); if (!controller.active) capture.current = null; }
  }
  async function startCapture(kind: 'microphone' | 'display' | 'meeting') {
    if (!record || busy || !captureAllowed()) return;
    if (record.capture === 'sealed' || record.capture === 'completed') { void quickRecord(); return; }
    setError(''); dismissToast(); setAgentOpen(false);
    const controller = capture.current ||= controllerFor(record.id);
    const started = kind === 'meeting' ? controller.startMeeting() : controller.start(kind);
    setBusy(true); setCapturePhase('starting');
    try {
      const result = await started;
      const issues = kind === 'meeting' ? result as CaptureIssue[] : [];
      setCaptureIssues(issues); setRecording(controller.active);
      if (issues.length) setError(issues.map(issue => issue.message).join('；')); else if (modal === 'capture') setModal(null);
    } catch (e) {
      setCaptureIssues([{ kind: kind === 'microphone' ? 'microphone' : 'display', message: messageOf(e) }]);
      setError(messageOf(e)); setRecording(controller.active);
    } finally { setBusy(false); setCapturePhase('idle'); if (controller.active) void refresh().catch(e => setError(messageOf(e))); else capture.current = null; }
  }
  async function toggleMicrophone() {
    if (busy) return;
    const controller = capture.current;
    if (!controller?.sources.some(source => source.kind === 'microphone')) { await startCapture('microphone'); return; }
    setBusy(true); setError('');
    try {
      await controller.disconnect('microphone');
      if (!controller.active) await stopCapture('pause');
      else showToast('麦克风已关闭，继续记录系统／会议音频。');
    } catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  }
  async function onImport(file: File) {
    if (!record) return;
    setBusy(true); setImportProgress(0); setError('');
    const controller = new AbortController(); importRequest.current = controller;
    try { await importAudio(file, record, setImportProgress, controller.signal); controller.signal.throwIfAborted(); setImportProgress(null); await stopCapture(); }
    catch (e) { setImportProgress(null); await stopCapture('pause'); if (controller.signal.aborted) showToast('已停止导入，已保存的片段会继续补传。'); else setError(messageOf(e)); await refresh(); }
    finally { importRequest.current = null; setBusy(false); setImportProgress(null); }
  }
  useEffect(()=>{
    if(!knowledgeCitation || record?.id!==knowledgeCitation.recordId)return;
    const controller=new AbortController();
    void api<MinutesModel>(`/records/${knowledgeCitation.recordId}/minutes/versions/${knowledgeCitation.minutesRevision}`,'GET',undefined,controller.signal).then(minutes=>{
      if(!controller.signal.aborted){setEvidence(knowledgeCitationSelection(knowledgeCitation,minutes));setKnowledgeCitation(null);}
    }).catch(error=>{if(!controller.signal.aborted){setError(messageOf(error));setKnowledgeCitation(null);}});
    return()=>controller.abort();
  },[knowledgeCitation,record?.id]);
  const currentEvidenceSnapshot=record?.minutes?.evidenceSnapshot;
  const cite=useCallback((ref: Evidence, snapshotOverride?: Segment[], transcriptRevision?: number)=>{
    window.dispatchEvent(new Event('meeting:pause-follow'));
    const snapshot = snapshotOverride || currentEvidenceSnapshot || [];
    setEvidence({ reference: { ...ref }, snapshot: structuredClone(snapshot), transcriptRevision });
  },[currentEvidenceSnapshot]);
  const directoryName = scope==='all'?'所有会议':directories.find(w=>w.id===scope)?.name || '工作空间';
  const workspaceNameOf = useCallback((workspaceId:string|null|undefined) => directories.find(directory=>directory.id===workspaceId)?.name || '未归档', [directories]);
  const chooseScope = useCallback((next:string) => {
    if(recording)return;
    setWorkspacePage('overview');setSidebarOpen(false);setContextOpen(false);if(next!==scope)setWorkspaceOverview(null);setModal(null);setScope(next);selectRecord('');setQuery('');scrollRoot.current?.scrollTo({top:0,behavior:'instant'});
  }, [recording, scope, selectRecord]);
  const browseAllMeetings = useCallback(() => { chooseScope('all'); setWorkspacePage('meetings'); }, [chooseScope]);
  const newDirectory = useCallback(() => {setEditingDirectory(undefined);setModal('directory');}, []);
  const editCurrentDirectory = useCallback(() => {setEditingDirectory(directories.find(w=>w.id===scope));setModal('directory');}, [directories, scope]);
  const openArchive = useCallback((ids:string[]) => {setArchiveIds(ids);setArchiveInitial(record?.workspaceId || (scope==='all'?null:scope));setModal('archive');}, [record?.workspaceId, scope]);
  const openAgentContext = useCallback(() => { setSidebarOpen(false); setContextOpen(true); }, []);
  const closeModal = useCallback(() => setModal(null), []);
  const toggleSidebarCollapsed = useCallback(() => setSidebarCollapsed(current => !current), []);
  const openMobileSidebar = useCallback(() => { setContextOpen(false); setSidebarOpen(true); }, []);
  const openVoices = useCallback(() => { setSidebarOpen(false); setVoiceOpen(true); }, []);
  const openSearch = useCallback(() => { setSidebarOpen(false); closeContext(); setModal('search'); }, [closeContext]);
  const openNewModal = useCallback(() => { setSidebarOpen(false); setModal('new'); }, []);
  const openExtensions = useCallback(() => { setModal(null); setSidebarOpen(false); setTranslationOpen(false); setAgentOpen(true); }, []);
  const closeMinutesSettings = useCallback(() => setMinutesSettingsOpen(false), []);
  const openSettingsCallback = useCallback((tab?: SettingsTab) => {
    closeContext();
    closeTranslation();
    setSidebarOpen(false);
    setSettingsTab(current => tab ?? (current === 'account' ? 'models' : current));
    setModal('settings');
  }, [closeContext, closeTranslation]);
  const openAccountSettings = useCallback(() => openSettingsCallback('account'), [openSettingsCallback]);
  const openDefaultSettings = useCallback(() => openSettingsCallback(), [openSettingsCallback]);
  const selectRecordFromSidebar = useCallback((next:string) => { setModal(null); setSidebarOpen(false); selectRecord(next); }, [selectRecord]);
  const navigateSidebar = useCallback((page:WorkspacePage) => { chooseScope(page==='workspaces'?'all':scope); setWorkspacePage(page); }, [chooseScope, scope]);
  const openSyncedCopyCallback = useCallback((copy:CopySummary) => { if(copyOpener.current) copyOpener.current(copy, setError); }, []);
  const playSourceSegment = useCallback((segment:Segment) => setPlaybackSeek({recordId:activeId.current, ms:segment.startMs, play:true}), []);
  const noopClose = useCallback(() => {}, []);
  const startQuickRecordRef = useRef<() => void>(() => {});
  const startQuickRecord = useCallback(() => startQuickRecordRef.current(), []);
  const guardSettingsExit=useCallback(<A extends unknown[]>(go:(...args:A)=>void)=>(...args:A)=>{
    if(!settingsVisible||!settingsDirty||window.confirm('设置还未保存。暂时离开并保留草稿？'))go(...args);
  },[settingsVisible,settingsDirty]);
  const sidebarNavigation=useMemo(()=>({
    chooseScope:guardSettingsExit(chooseScope), navigate:guardSettingsExit(navigateSidebar),
    selectRecord:guardSettingsExit(selectRecordFromSidebar), prepare:guardSettingsExit(openNewModal),
    quick:guardSettingsExit(startQuickRecord), extensions:guardSettingsExit(openExtensions),
    openAccount:guardSettingsExit(openAccountSettings), search:guardSettingsExit(openSearch),
  }),[guardSettingsExit,chooseScope,navigateSidebar,selectRecordFromSidebar,openNewModal,startQuickRecord,openExtensions,openAccountSettings,openSearch]);
  const studioShellActive = Boolean(!loading && authReady && boot && !syncCompanion);
  useEffect(() => {
    if (!studioShellActive) return;
    document.documentElement.dataset.studioShell = 'true';
    return () => { delete document.documentElement.dataset.studioShell; };
  }, [studioShellActive]);
  const sidebarVersion = useMemo(() => <ClientVersion updates={updates} compact/>, [updates]);
  const sidebarNotice = useMemo(() => boot?.providers.fixture ? <span className="fixture-badge">开发测试模式 · 测试数据</span> : undefined, [boot?.providers.fixture]);
  const canLogout = Boolean(boot && !boot.localAccount);
  const sidebarTools = useMemo(() => canLogout ? <Button aria-label="退出登录" disabled={recording} onClick={async()=>{try{await api('/auth/logout','POST');setCsrf('');setQueueRecords([]);setAuthReady(false);selectRecord('');}catch(e){setError(messageOf(e));}}}><SignOut size={16}/></Button> : undefined, [canLogout, recording, selectRecord]);
  const changeRecordLanguage = useCallback(async (language: string) => { await mutate(`/records/${activeId.current}`, 'PATCH', { language }); }, [mutate]);
  const handleRecordTranslated = useCallback((target: string) => { setRecord(current => current && current.id === activeId.current ? { ...current, translationTarget: target } : current); }, []);
  const diagnosticsRef = useRef<() => void>(() => {});
  const exportDiagnostics = useCallback(() => diagnosticsRef.current(), []);
  const backupPendingAudio = useCallback(() => { const currentId = activeId.current; void (currentId ? downloadPendingAudio(currentId) : Promise.resolve(false)).then(downloaded => { if (!downloaded) showToast('当前没有待传音频。'); }).catch(e => setError(messageOf(e))); }, [showToast]);
  const onPrivateSyncImported = useCallback(() => { void Promise.allSettled([loadList(), refresh()]); setHomeVersion(value => value + 1); }, [loadList, refresh]);
  const onPrivateSyncRestored = useCallback((restoredId: string) => { setModal(null); selectRecord(restoredId); void loadList().catch(failure => setError(messageOf(failure))); }, [selectRecord, loadList]);
  const getPlaybackTime=useCallback(()=>playbackTime.current,[]);
  const saveNotes=useCallback((notes:string,notesRevision:number)=>mutate(`/records/${id}`, 'PATCH', {notes, notesRevision}),[mutate,id]);
  const minutesMode=boot?.providers.minutesMode;
  const finalMinutes=record?.capture==='completed';
  const generateMinutes=useCallback(async(template:string,mode:string)=>{
    await mutate(`/records/${id}/minutes`,'POST',{template,mode,scope:finalMinutes?'final':'live',retry:true,
      realtimeAudioConsent:mode==='model'&&['openai-realtime','doubao-audio','doubao-audio-only'].includes(minutesMode||'')},false);
  },[mutate,id,finalMinutes,minutesMode]);
  const editMinutes=useCallback((minutes:MinutesModel)=>mutate(`/records/${id}/minutes`,'PATCH',{
    revision:minutes.revision,minutes:manualMinutesContent(minutes)
  }),[id,mutate]);
  const minutesCallbacksRef = useRef<{
    openTranscript: (segment: Segment) => void;
    automate: (enabled: boolean, intervalSeconds: number) => Promise<void>;
  }>({ openTranscript: () => {}, automate: async () => {} });
  const openMinutesTranscript = useCallback((segment: Segment) => minutesCallbacksRef.current.openTranscript(segment), []);
  const automateMinutes = useCallback((enabled: boolean, intervalSeconds: number) => minutesCallbacksRef.current.automate(enabled, intervalSeconds), []);
  async function saveDirectory(name:string,description:string) {
    try {
      const directory=await api<WorkspaceDirectory>(editingDirectory?`/workspaces/${editingDirectory.id}`:'/workspaces',editingDirectory?'PATCH':'POST',{name,description});
      const list=await api<{workspaces:WorkspaceDirectory[]}>('/workspaces');setDirectories(list.workspaces);setHomeVersion(v=>v+1);
      if(archiveIds.length){setArchiveInitial(directory.id);setModal('archive');}else{setModal(null);chooseScope(directory.id);}
      showToast(editingDirectory?'工作空间已保存。':'工作空间已创建。');
    }catch(e){throw new Error(messageOf(e));}
  }
  async function saveArchive(workspaceId:string|null) {
    try {
      await api('/workspaces/archive','POST',{recordIds:archiveIds,workspaceId});
      for (const recordId of archiveIds) { const cached = recordCache.current.get(recordId); if (cached) rememberRecord({...cached, workspaceId}); }
      let refreshed = true; try { await Promise.all([loadList(),refresh()]); } catch { refreshed = false; }
      setHomeVersion(v=>v+1);showToast(refreshed ? `已归档 ${archiveIds.length} 场会议。` : '归档已保存，列表将在连接恢复后更新。');setArchiveIds([]);setModal(null);
    }catch(e){throw new Error(messageOf(e));}
  }
  useEffect(()=>{const open=()=>{setModal(null);setSidebarOpen(false);setTranslationOpen(false);setAgentOpen(true);};window.addEventListener('lingji:git-configure',open);return()=>window.removeEventListener('lingji:git-configure',open);},[]);
  const showingMeeting=Boolean(record && !agentOpen && modal!=='settings');
  const showingTranslation=showingMeeting && translationOpen;
  const contextVisible=contextOpen || showingTranslation;
  const contextChildren=useMemo(()=>boot&&contextVisible&&modal!=='settings'&&!agentOpen&&record&&((!translationOpen&&id&&!['sealed','completed'].includes(record.capture))||showingTranslation)?<>      {!translationOpen && !agentOpen && id && record && !['sealed','completed'].includes(record.capture) && <Suspense fallback={<p role="status">正在加载讨论…</p>}><CurrentDiscussion audioOnly={boot.providers.minutesMode === 'doubao-audio-only'} key={`discussion:${record.id}`} record={record} minutes={(record.liveMinutes || record.minutes) || null} job={currentMinutesJob(record)} modelReady={minutesAvailable(boot.providers,record.realtimeAudioConsent)}/></Suspense>}
      {record && showingTranslation && <Suspense fallback={<p role="status">正在加载翻译…</p>}><TranslationPanel key={`translation:${record.id}`} record={record} ready={boot.providers.translation ?? minutesAvailable(boot.providers)} close={closeTranslation} configure={()=>openSettingsCallback('models')} save={async target=>{const recordId=record.id;const saved=await api<RecordDetail>(`/records/${recordId}`,'PATCH',{translationTarget:target});setRecord(current=>current?.id===recordId && (current.translationRevision||0)<=(saved.translationRevision||0)?{...current,translationTarget:saved.translationTarget,translationRevision:saved.translationRevision}:current);}} inspect={segment=>cite({segmentId:segment.id,revision:segment.revision},record.segments,record.transcriptRevision)}/></Suspense>}
</>:null,
    [boot,contextVisible,modal,agentOpen,record,translationOpen,id,showingTranslation,closeTranslation,openSettingsCallback,cite]);
  if (loading) return <main className="loading-page" role="status"><Brand markOnly/><p>正在打开会议空间…</p></main>;
  function logoutCompanion() {
    void api('/auth/logout', 'POST').then(() => {
      setAuthReady(false); setBoot(null);
    }).catch(failure => setError(messageOf(failure)));
  }
  if (authReady && syncCompanion) return <main className="sync-companion">
    <header className="surface-heading"><Brand /><h1>个人中心</h1>{online && <Button onClick={logoutCompanion}>退出账号</Button>}</header>
    {error && <FeedbackNotice key={error} message={error} error />}
    <p>请在聆记客户端管理账号、设备和存储。</p>
  </main>;
  if (!authReady || !boot) return <Auth ready={() => loadBoot()} accountLogin={discardAccountLogin} prepare={loadPrivateSyncSettings}/>;
  const sourceReady = boot.providers.asr || boot.providers.fixture;
  startQuickRecordRef.current=()=>{
    if(recording||busy)return;
    setSidebarOpen(false);
    if(!captureAllowed())return;
    closeContext();
    closeTranslation();
    setAgentOpen(false);
    setModal(null);
    void quickRecord();
  };
  const hasRecordingPlayback=Boolean(showingMeeting&&record&&['sealed','completed'].includes(record.capture)&&recordingPlaybackState(record).available);
  const hasPlaybackDock=Boolean(hasRecordingPlayback&&!expandedPlayback);
  const dismissContext=showingTranslation ? closeTranslation : closeContext;
  const documentHeading=record?.capture==='completed'||record?.capture==='sealed';
  const controlsState=record?BaseMeetingControls.meetingControlsState(record):null;
  const inlineHeader=Boolean(showingMeeting&&record&&(!documentHeading||(!receivingMobile&&(controlsState?.finishing||controlsState?.blocked))));
  diagnosticsRef.current=()=>{const blob=new Blob([JSON.stringify({trace:diagnosticTrace(),capabilities:capabilities(),storage:boot.storage,providers:boot.providers,pending,capture:record?.capture,transcription:record?.transcription},null,2)],{type:'application/json'});const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='meeting-diagnostics.json';link.click();URL.revokeObjectURL(url);};
  minutesCallbacksRef.current={
    openTranscript:segment=>{
      if(record&&record.segments.some(current=>current.id===segment.id&&current.revision===segment.revision)){
        setTranscriptTarget({recordId:record.id,segmentId:segment.id});switchMeetingPage('transcript');
      }else if(record)cite({segmentId:segment.id,revision:segment.revision},[segment],record.transcriptRevision);
    },
    automate:async(enabled,intervalSeconds)=>{ await mutate(`/records/${id}/automation`,'PATCH',{enabled,intervalSeconds,realtimeAudioConsent:enabled&&(record?.realtimeAudioConsent||!boot.providers.textMinutes||boot.providers.minutesMode==='doubao-audio-only')&&['openai-realtime','doubao-audio','doubao-audio-only'].includes(boot.providers.minutesMode||'')}); },
  };
  const meetingDate=new Date(record?.createdAt||records.find(item=>item.id===id)?.createdAt||Date.now());
  const meetingHeading=record&&(
    <div className="meeting-heading-row"><div className="meeting-heading-title"><RecordTitle key={record.id} title={record.title} save={async title => { const saved = await mutate(`/records/${id}`, 'PATCH', {title}); if (saved) { await loadList(); showToast('会议标题已保存。'); } return saved; }}/></div><div className="record-meta" title={`${meetingDate.toLocaleDateString('zh-CN')} · 转录 v${record.transcriptRevision} · ${record.retentionDays} 天留存 · ${new Date(record.deleteAt).toLocaleDateString('zh-CN')} 到期 · ${directories.find(w=>w.id===record.workspaceId)?.name || '未归档'}`}><Status tone={record.capture === 'recording' ? 'live' : ''}>{recording ? '正在记录' : record.capture === 'recording' ? receivingMobile ? '手机录音同步中' : '正在记录' : record.capture === 'completed' ? '已完成' : record.capture === 'sealed' ? '整理中' : record.capture === 'paused' ? '已暂停' : '待开始'}</Status>{['blocked','failed'].includes(record.transcription) && <Button className="record-warning" variant="ghost" aria-label="查看语音处理提示" title="查看语音处理提示" onClick={()=>setNoticeVersion(value=>value+1)}><WarningCircle size={15}/></Button>}<span className="record-start" title={meetingDate.toLocaleString('zh-CN')}>{meetingDate.toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'})} · {meetingDate.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</span><RecordingProgress record={record} recording={recording} signals={signals} manifests={localAudio.recordId===record.id?localAudio.manifests:[]}/></div></div>
  );
  const screenshotStatus = record && (screenshots?.issue || record.visualRevision)
    ? <p className="meeting-screenshot-status" role="status">{screenshots?.issue || (record.minutes?.screenshotInput || record.liveMinutes?.screenshotInput
      ? ((record.minutes?.screenshotInput || record.liveMinutes?.screenshotInput)?.used ? '纪要已参考会议截图' : '本次纪要未使用截图')
      : `已保存 ${record.visualRevision} 张会议截图`)}{nativeWindows&&recording&&screenshots.issue&&screenshots.active&&
        <Button variant="ghost" disabled={busy} onClick={()=>{void screenshots.stop();setModal('meeting-visual');}}>选择窗口</Button>}</p>
    : null;
  const showContextToggle = (homeActive || (agentOpen && automationVisible)) && modal !== 'settings';
  const contextLabel = agentOpen && automationVisible ? '自动化任务' : '速览';
  return <div className={sidebarCollapsed?'app-shell is-sidebar-collapsed sidebar-collapsed':'app-shell'} data-context-open={contextVisible||undefined} data-showing-meeting={showingMeeting?'true':undefined} data-has-usage={showingMeeting?'true':undefined} data-has-playback={hasRecordingPlayback?'true':undefined}><div className="macos-traffic-rail" data-tauri-drag-region="deep" aria-hidden="true"/><Button variant="ghost" className="macos-sidebar-toggle" aria-label={sidebarCollapsed?'展开项目导航':'折叠项目导航'} aria-controls="project-sidebar" aria-expanded={!sidebarCollapsed} onClick={toggleSidebarCollapsed}><SidebarSimple size={17}/></Button><a className="skip-link" href="#workspace">跳到会议内容</a>
    <RecordingRuntime record={record} recording={recording} busy={busy||stopping.current} suppressAutoMinimize={captureIssues.length>0} signals={signals} manifests={localAudio.recordId===record?.id?localAudio.manifests:[]} onError={setError}/><MemoAppSidebar directories={directories} scope={scope} records={records} syncedCopies={syncEmail ? syncedCopies : emptySyncedCopies} openSyncedCopy={openSyncedCopyCallback} recordId={id} page={workspacePage} extensionOpen={agentOpen} settingsOpen={modal==='settings'&&!accountOpen} voiceOpen={voiceOpen} starting={capturePhase==='starting'} open={sidebarOpen} disabled={recording||busy} canRecord={true} name={desktopAccount ? (online ? accountOverview?.displayName || syncEmail || '' : '') : localBackend ? '我的会议空间' : boot.email.split('@')[0]} account={desktopAccount ? (online ? syncEmail || '' : '') : localBackend ? '本机账户' : boot.email} openAccount={desktopAccount ? sidebarNavigation.openAccount : undefined} accountOpen={accountOpen} collapsed={sidebarCollapsed} toggleCollapse={toggleSidebarCollapsed} version={sidebarVersion} notice={sidebarNotice} tools={sidebarTools} chooseScope={sidebarNavigation.chooseScope} navigate={sidebarNavigation.navigate} selectRecord={sidebarNavigation.selectRecord} prepare={sidebarNavigation.prepare} quick={sidebarNavigation.quick} extensions={sidebarNavigation.extensions} settings={openDefaultSettings} voices={openVoices} search={sidebarNavigation.search} close={closeSidebar}/>
    <main id="workspace" data-inline-header={inlineHeader?'true':undefined} className={`workspace ${showingTranslation ? 'with-translation' : ''} ${modal==='settings'?'showing-settings':''} ${id&&!agentOpen?'showing-record':''} ${agentOpen?'showing-extensions':''} ${!id&&!agentOpen&&workspacePage==='meetings'?'is-meeting-list':''}`}><header className="topbar workbench-topbar studio-page-topbar" data-tauri-drag-region="deep">
      <div className="topbar-start">
        <Button className="mobile-navigation" aria-label="打开项目导航" aria-controls="project-sidebar" aria-expanded={sidebarOpen} onClick={()=>{closeContext();setSidebarOpen(true);}}><SidebarSimple size={18}/></Button>
        <Button className="meeting-sidebar-toggle" aria-label={sidebarCollapsed?'展开项目导航':'折叠项目导航'} aria-controls="project-sidebar" aria-expanded={!sidebarCollapsed} onClick={()=>setSidebarCollapsed(!sidebarCollapsed)}><SidebarSimple size={18}/></Button>
        <div className="workbench-page-identity"><Brand markOnly/><div><span className="workbench-page-title">{agentOpen?'扩展与助手':workspacePage==='workspaces'?'工作空间':workspacePage==='meetings'?'会议记录':!id&&workspacePage==='overview'?'项目概览':directoryName}</span></div></div>
      </div>
      <div className="topbar-end">
        <div className="studio-page-tools liquid-material">
          <Button className="studio-topbar-search" aria-label="快速搜索" disabled={recording||busy} onClick={()=>{closeContext();setModal('search');}}><MagnifyingGlass size={17}/></Button>
          {showContextToggle && <Button className="context-toggle" aria-label={agentOpen && automationVisible ? '自动化任务' : '项目速览'} aria-controls="workbench-context" aria-expanded={contextOpen} onClick={()=>{setSidebarOpen(false);setContextOpen(!contextOpen);}}><SidebarSimple size={17} style={{transform:'scaleX(-1)'}}/><span>{contextLabel}</span></Button>}
        </div>
        <div className="workspace-automation-actions" ref={setGitActions}/>
        <div className="sync-state" title="页面与记录服务的连接状态" data-connection-state={connectionState}><ConnectionStatus state={connectionState} localBackend={localBackend} online={online} pending={pending}/>{!showingMeeting&&<ScrollToTop root={scrollRoot}/>}</div>
      </div>
    </header>
      <div className="record-header-host" ref={setRecordHeaderTarget} hidden={!record||agentOpen||modal==='settings'}/><GitSyncNotifier/><div className="workspace-body" data-playback-dock={hasPlaybackDock?'true':undefined}>{desktopAccount&&<div className="settings-route" hidden={!accountOpen}><section className="settings-page account-surface" onKeyDown={event=>{if(event.key==='Escape'&&!document.querySelector('dialog[open]'))setModal(null);}} aria-label={online&&syncEmail?'个人中心':'本地空间'}>
        <header className="surface-heading" data-tauri-drag-region="deep"><Button variant="ghost" className="mobile-navigation" aria-label="打开项目导航" aria-controls="project-sidebar" aria-expanded={sidebarOpen} onClick={()=>{setContextOpen(false);setSidebarOpen(true);}}><SidebarSimple size={18}/></Button><Button variant="ghost" className="meeting-sidebar-toggle" aria-label={sidebarCollapsed?'展开项目导航':'折叠项目导航'} aria-controls="project-sidebar" aria-expanded={!sidebarCollapsed} onClick={()=>setSidebarCollapsed(!sidebarCollapsed)}><SidebarSimple size={18}/></Button><Button variant="ghost" className="settings-back" aria-label="返回工作台" title="返回工作台" onClick={()=>setModal(null)}><ArrowLeft size={17}/></Button><div><h1>{online&&syncEmail?'个人中心':'本地空间'}</h1></div><Button className="context-toggle account-context-toggle" aria-controls="workbench-context" aria-expanded={contextOpen} onClick={()=>{setSidebarOpen(false);setContextOpen(!contextOpen);}}><SidebarSimple size={17} style={{transform:'scaleX(-1)'}}/><span>{online&&syncEmail?'同步概览':'本地概览'}</span></Button></header>
        <div className="settings-pages account-page"><div><Suspense fallback={<p role="status" className="account-muted">正在加载账号…</p>}><PrivateSyncSettings desktop online={online} visible={accountOpen} record={record} recording={recording||busy} imported={onPrivateSyncImported} restored={onPrivateSyncRestored} accountChanged={setSyncEmail} overviewChanged={setAccountOverview} onCopies={setSyncedCopies} copyOpener={copyOpener} localRecords={records} directories={directories}/></Suspense></div></div>
      </section></div>}{(settingsDirty||settingsVisible)&&<div className="settings-route" hidden={modal!=='settings'||accountOpen}><Suspense fallback={null}><MemoSettingsPage visible={settingsVisible} onPending={setSettingsDirty} sidebarCollapsed={sidebarCollapsed} toggleSidebar={toggleSidebarCollapsed} openMobileSidebar={openMobileSidebar} reduceTransparency={reduceTransparency} setReduceTransparency={setReduceTransparency} tab={settingsTab} setTab={setSettingsTab} voices={openVoices} openContext={openAgentContext} close={closeModal} boot={boot} record={settingsVisible?settingsRecord:null} recording={recording} busy={busy} updates={updates} saved={refreshProviders} language={changeRecordLanguage} translated={handleRecordTranslated} diagnostics={exportDiagnostics} backup={backupPendingAudio}/></Suspense></div>}<div className="workspace-reading-row" data-has-usage={showingMeeting?'true':undefined} data-has-playback={hasRecordingPlayback?'true':undefined} data-playback-dock={hasPlaybackDock?'true':undefined} inert={modal==='settings'}><div className="meeting-highlights-slot" ref={setFocusTarget}/><div ref={scrollRoot} className={`workspace-scroll ${!agentOpen && record ? 'record-reading' : ''}`} tabIndex={0} aria-label="会议内容滚动区">
      {uploadIssue && !error && <FeedbackNotice key="audio-upload-retry" message={uploadIssue} action={{label:'立即重试',run:()=>{resetAudioUploadBackoff();void upload();}}}/>}
      {id && !uploadIssue && connectionState==='reconnecting' && <FeedbackNotice key="connection-retry" message="实时更新暂时中断，正在重连记录服务。"/>}
      {id && record && connectionState==='unavailable' && <FeedbackNotice key="connection-unavailable" message="记录服务暂时不可用，正在自动重试。" action={{label: '重新连接', run: () => setRetryVersion(v=>v+1)}}/>}

      {(visited.home||homeActive)&&<div className="workspace-surface" hidden={!homeActive}><WorkspaceHome workspaceName={workspaceNameOf} changeQuery={setQuery} active={homeActive} browseAll={browseAllMeetings} overviewChanged={setWorkspaceOverview} key={scope} refreshVersion={homeVersion} scope={scope} section={workspacePage==='workspaces'?'overview':workspacePage} records={records} query={query} modelReady={boot.providers.textMinutes ?? minutesAvailable(boot.providers)} disabled={recording||busy} open={selectRecord} archive={openArchive} create={newDirectory} edit={editCurrentDirectory} quick={startQuickRecord}/></div>}{(visited.agent||agentOpen)&&<div className="workspace-surface" hidden={!agentOpen}><Suspense fallback={<p role="status">正在打开扩展中心…</p>}><MeetingAgentCenter isVisible={agentOpen&&modal!=='settings'} automationChanged={setAutomationVisible} tasksTarget={agentOpen?automationTasksTarget:null} openContext={openAgentContext} records={records} openRecord={selectRecord} footerTarget={agentOpen?gitActions:null}/></Suspense></div>}
      {agentOpen ? null : !id&&workspacePage==='workspaces' ? <section className="directory-gallery"><header className="surface-heading"><div><h1>所有工作空间</h1></div><Button disabled={recording||busy} onClick={newDirectory}><FolderPlus size={17}/>新建工作空间</Button></header><div className="directory-grid"><button onClick={()=>chooseScope('all')}><span className="studio-folder-card-head"><Folder size={23}/><span className="studio-meta">{records.length} 场</span></span><strong>所有会议</strong></button>{directories.map(directory=><button key={directory.id} onClick={()=>chooseScope(directory.id)}><span className="studio-folder-card-head"><Folder size={23}/><span className="studio-meta">{records.filter(item=>item.workspaceId===directory.id).length} 场</span></span><strong>{directory.name}</strong>{directory.description&&<span>{directory.description}</span>}</button>)}</div></section> : !id ? null : !record ? <div className="empty" role="status">{connectionState==='unavailable' ? <><p>记录服务暂时不可用，正在自动重试。</p><Button onClick={()=>setRetryVersion(v=>v+1)}>重新连接</Button></> : connectionState==='inaccessible' ? '当前记录不可访问，请选择其他记录。' : '正在读取记录…'}</div> : <>{recordHeaderTarget&&createPortal(<section className="meeting-header glass" data-capture={record.capture} aria-label="会议头部"><div className="meeting-glass-topbar" data-tauri-drag-region="deep">
             <div className="meeting-topbar-start">
               <Button className="mobile-navigation" aria-label="打开项目导航" aria-controls="project-sidebar" aria-expanded={sidebarOpen} onClick={()=>{closeContext();setSidebarOpen(true);}}><SidebarSimple size={18}/></Button>
               <Button className="meeting-sidebar-toggle" aria-label={sidebarCollapsed?'展开项目导航':'折叠项目导航'} aria-controls="project-sidebar" aria-expanded={!sidebarCollapsed} onClick={()=>setSidebarCollapsed(!sidebarCollapsed)}><SidebarSimple size={18}/></Button>
               <div className="meeting-project-identity" title={directories.find(w=>w.id===record.workspaceId)?.name||directoryName}><Brand markOnly/><span><strong>{directories.find(w=>w.id===record.workspaceId)?.name||directoryName}</strong></span></div>
             </div>
             <GlassNavigation className="meeting-navigation" label="会议内容" tabs={meetingTabs} value={meetingPage} change={switchMeetingPage}/>
             <div className="meeting-glass-actions liquid-material">
               <div className="meeting-views-slot" ref={setMeetingViewsTarget} aria-hidden={meetingPage!=='minutes'}/>
               <ScrollToTop root={scrollRoot}/>
               <Button className="meeting-icon" aria-label="分享" title="分享" disabled={busy} onClick={()=>setModal('share')}><ShareNetwork size={17}/></Button>
               <MeetingActionsPopover>
                 <Button className="meeting-icon" aria-label="导出" title="导出" disabled={busy} onClick={()=>setModal('export')}><ArrowDown size={17}/><span>导出</span></Button><Button className="meeting-icon" aria-label="实时翻译" title="实时翻译" aria-controls="workbench-context" aria-expanded={translationOpen} onClick={()=>{closeContext();setTranslationOpen(!translationOpen);}}><Translate size={17}/>{record.translationTarget && <span className="live-dot"/>}<span>实时翻译</span></Button><Button className="meeting-icon" aria-label="归档" title={recording ? '录音结束后可归档' : '归档'} disabled={recording||busy} onClick={()=>openArchive([id])}><Archive size={17}/><span>归档</span></Button><Button className="meeting-icon" aria-label="整理设置" title="整理设置" aria-expanded={minutesSettingsOpen} aria-controls="minutes-settings" onClick={()=>setMinutesSettingsOpen(!minutesSettingsOpen)}><GearSix size={17}/><span>整理设置</span></Button>{boot.learning?.enabled && <Button className="meeting-icon meeting-learning" aria-label="学习评审" title={!learningService.available ? learningService.status==='checking' ? '正在检测学习评审服务' : '学习评审服务未连接，恢复后自动启用' : record.learning?.status==='ready' ? `学习评审 · ${record.learning.groups}` : record.learning?.status==='running' || record.learning?.status==='queued' ? '待标注准备中' : '学习评审'} disabled={busy || !learningService.available || record.capture!=='completed'} onClick={()=>setModal('learning')}><Sparkle size={17}/>{record.learning?.status==='ready' && <span className="live-dot"/>}<span>学习评审</span></Button>}<Button className="meeting-icon" variant="danger" aria-label="删除本次记录" disabled={recording||busy} onClick={() => setModal('delete')}><Trash size={17}/><span>删除本次记录</span></Button>
               </MeetingActionsPopover>
               <Button className="meeting-icon context-toggle" aria-label="本场会议速览" aria-controls="workbench-context" aria-expanded={contextVisible} onClick={()=>{setSidebarOpen(false);dismissContext();if(!contextVisible)setContextOpen(true);}}><SidebarSimple size={17} style={{transform:'scaleX(-1)'}}/><span>速览</span></Button>
             </div>
           </div>
           {!documentHeading&&meetingHeading}
                {!receivingMobile && <MeetingControls record={record} recording={recording} busy={busy} phase={capturePhase} ready={sourceReady} signals={signals} cancelImport={importProgress !== null ? () => importRequest.current?.abort() : undefined} progress={importProgress === 1 ? '音频已读取，正在完成上传…' : importProgress !== null ? `正在导入音频 ${Math.round(importProgress * 100)}%` : undefined}
      start={kind => void startCapture(kind)} quick={() => void quickRecord()} sources={() => setModal('capture')}
        screenshots={screenshots.supported&&screenshotSession?{active:screenshots.active,picking:screenshots.picking,toggle:()=>{if(screenshots.active)void screenshots.stop();else setModal('meeting-visual');}}:undefined}
        microphone={() => void toggleMicrophone()}
        finish={() => { setError(''); setModal('finish'); }} importAudio={() => fileInput.current?.click()}/>}{!documentHeading&&screenshotStatus}</section>,recordHeaderTarget)}
      {documentHeading&&<section className="meeting-header meeting-document-heading" data-capture={record.capture} aria-label="会议信息">{meetingHeading}{screenshotStatus}</section>}
          {!['sealed','completed'].includes(record.capture) && !sourceReady && !receivingMobile && <FeedbackNotice key={`provider:${id}`} message="语音服务尚未配置。可先导入已有转录；录音前请在设置与诊断中配置服务。" action={{label: boot.canConfigure ? '检查配置' : '导入转录', run: () => { if (boot.canConfigure) openSettings(); else setModal('import-text'); }}}/>}
        {record.capture === 'recording' && !recording && !receivingMobile && <FeedbackNotice key={`recovery:${id}`} message="检测到上次未结束的采集。可继续录音，或封存本机已保存的片段。" action={{label: '整理本场记录', disabled: busy, run: () => setModal('finish')}}/>}
          <TranscriptionNotice active={['blocked', 'failed'].includes(record.transcription)} key={`transcription:${record.id}`} recordId={record.id} issue={record.transcriptionIssue} reopenVersion={noticeVersion} audioOnly={boot.providers.minutesMode === 'doubao-audio-only'} busy={busy} retained={record.retainAudio && !record.audioPurged && record.usage.samples > 0} retry={() => mutate(`/records/${id}/retry`, 'POST')} configure={boot.canConfigure ? () => openSettings() : undefined}/>
    {!recording&&!receivingMobile&&!['sealed','completed'].includes(record.capture)&&<div className="record-processing"><Button variant="ghost" onClick={()=>setModal('import-text')}><FileText size={16}/>导入文字</Button></div>}
        {record.capture === 'completed' && record.usage.samples > 0 && record.pendingChunks === 0 && record.segments.length === 0 && <FeedbackNotice key={`empty:${id}:${record.transcriptRevision}`} message="音频已处理完成，但未识别出可用语音。请检查麦克风输入、系统权限或共享音轨，再开始一段试录。"/>}<div className="meeting-page-panels"><div hidden={meetingPage!=='minutes'}><Suspense fallback={<p className="meeting-loading" role="status">正在加载纪要…</p>}><MinutesPanel
          openTranscript={openMinutesTranscript}
          seekSource={playSourceSegment}
          contextVisible={contextVisible} viewTarget={meetingPage==='minutes'?meetingViewsTarget:null} visible={meetingPage==='minutes'&&modal!=='settings'} focusTarget={focusTarget} focusSuspended={contextVisible||translationOpen||modal==='settings'||expandedPlayback} historyActionsRef={setMinutesActions} key={`minutes:${record.id}`} audioOnly={boot.providers.minutesMode === 'doubao-audio-only'} inline settingsOpen={minutesSettingsOpen} closeSettings={closeMinutesSettings} modelReady={minutesAvailable(boot.providers,record.realtimeAudioConsent)} realtimeMode={['openai-realtime', 'doubao-audio', 'doubao-audio-only'].includes(boot.providers.minutesMode || '') && (record.realtimeAudioConsent || !boot.providers.textMinutes || boot.providers.minutesMode==='doubao-audio-only')} automate={automateMinutes} record={record} busy={busy} onClose={noopClose} cite={cite} generate={generateMinutes} edit={editMinutes}/>
        </Suspense></div><div hidden={meetingPage!=='transcript'}><Suspense fallback={<p role="status">正在加载转录…</p>}><TranscriptHistory visible={meetingPage==='transcript'&&modal!=='settings'} expanded={meetingPage==='transcript'} actionsTarget={null} highlighted={transcriptTarget?.recordId===record.id?transcriptTarget.segmentId:undefined} key={`transcript:${record.id}`} record={record} changed={refreshTranscript} save={saveTranscript}/></Suspense>
          </div><div hidden={meetingPage!=='notes'}><MemoNotes drafts={noteDrafts.current} getPlaybackTime={getPlaybackTime} key={`notes:${record.id}`} active={meetingPage==='notes'} record={record} save={saveNotes}/>

      </div></div></>}
      </div>{showingMeeting&&record&&<><div className={`meeting-playback-dock${expandedPlayback?'':' liquid-material liquid-dock'}`}><RecordingPlayback key={record.id} record={record} dock={{
          title:record.title, seek:playbackSeek?.recordId===record.id?playbackSeek:undefined, expanded:expandedPlayback,
          toggleExpanded:()=>setExpandedPlayback(!expandedPlayback), reportTime:reportPlaybackTime,
        }}/></div><MinutesUsage record={record} job={currentMinutesJob(record)}/></>}</div><div className="content-follow-actions" data-content-follow-actions/></div>
    </main><MemoWorkbenchContext account={accountOverview} tasksRef={setAutomationTasksTarget} recordId={record?.id} record={contextVisible?record:null} records={contextVisible?records:emptyContextRecords} overview={workspaceOverview} name={record?directories.find(w=>w.id===record.workspaceId)?.name||directoryName:directoryName}
      playSource={playSourceSegment} mode={accountOpen?'account':modal==='settings'?'settings':agentOpen?automationVisible?'automation':'extensions':record?'meeting':'workspace'} open={contextVisible} close={dismissContext} cite={cite} selectRecord={selectRecord} translation={showingTranslation}>{contextChildren}</MemoWorkbenchContext><input ref={fileInput} className="sr-only" type="file" accept="audio/*" aria-label="导入音频文件" onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void onImport(file); }}/>
      {meetingAutomation && <Toast key={meetingAutomation.key} message={meetingAutomation.message} persistent warning dismiss={meetingAutomation.cancel} action={{label:'取消联动',run:meetingAutomation.cancel}}/>}
      <Toast message={error || toast.message} error={Boolean(error)} messageKey={error || toast.key} dismiss={dismissToast} action={error && !sourceReady && boot.canConfigure ? { label: '配置语音服务', run: () => { dismissToast(); openSettings('models'); } } : error && recording && captureIssues.length > 0 ? { label: '查看音频来源', run: () => { setModal('capture'); } } : undefined}/>
    {voiceOpen&&<Suspense fallback={null}><VoiceprintDialog scope="all" close={()=>setVoiceOpen(false)} open={recording||busy?undefined:next=>{setVoiceOpen(false);setModal(null);chooseScope('all');selectRecord(next);}}/></Suspense>}
    {modal === 'directory' && <WorkspaceEditor directory={editingDirectory} save={saveDirectory} close={()=>{setModal(archiveIds.length?'archive':null);}}/>}
    {modal === 'archive' && <ArchiveRecords key={archiveInitial||'inbox'} directories={directories} count={archiveIds.length} initial={archiveInitial} save={saveArchive} close={()=>{setModal(null);setArchiveIds([]);}} create={newDirectory}/>}
      {modal==='meeting-visual' && nativeWindows && recording && screenshotSession &&
        <MeetingWindowPicker key={screenshotSession} close={()=>setModal(null)} select={key=>{setModal(null);screenshots.selectWindow(key);}}/>}
      {modal === 'meeting-visual' && !nativeWindows && <Modal title="会议画面" onClose={()=>setModal(null)}><p>选择飞书或 Chrome 会议窗口，也可选择 Chrome 会议标签页。录制期间会自动截取变化的画面，并发送给配置的纪要模型作为补充资料。</p><div className="actions"><Button variant="primary" disabled={!recording||!screenshotSession} onClick={()=>{setModal(null);void screenshots.start();}}>选择会议窗口</Button></div></Modal>}
      {modal === 'capture' && <CaptureSetup connected={connectedKinds} signals={signals} issues={captureIssues} busy={busy} onConnect={kind => void startCapture(kind)} onMicrophoneOff={() => void toggleMicrophone()} onClose={() => {
        setModal(null);
        const pending=pendingQuickCleanup.current;
        const shouldClean = pending && record && pending.id===record.id && pending.cursor===record.cursor && !busy &&
          !recording && !capture.current?.active && record.capture === 'idle' && record.sources.length === 0 &&
          record.segments.length === 0 && !record.notes?.trim() && !noteDrafts.current.has(record.id);
        pendingQuickCleanup.current = null;
        if (shouldClean && pending && record) {
          const orphanId = record.id;
          selectRecord('');
          void api(`/records/${orphanId}?emptyAt=${encodeURIComponent(pending.cursor)}`, 'DELETE')
            .then(() => {recordCache.current.delete(orphanId);return loadList();})
            .catch(error => setError(messageOf(error)));
        }
      }}/>}
    {modal === 'export' && record && <Suspense fallback={<Modal title="导出会议" onClose={()=>setModal(null)}><p role="status">正在打开导出选项…</p></Modal>}><ExportDialog key={record.id} record={record} close={()=>setModal(null)}/></Suspense>}
    {modal === 'finish' && record && <MeetingFinish title={record.title} paused={record.capture === 'paused'} busy={busy} error={error} pause={title => void stopCapture('pause',title)} finish={title => void stopCapture('seal',title)} close={() => setModal(null)}/>}
    {modal === 'new' && <Modal title="新建一段记录" initialFocus="field" onClose={() => setModal(null)}><form onSubmit={create}><label><span className="field-label">记录标题 <span className="muted">可稍后填写</span></span><input autoFocus name="title" maxLength={160} placeholder="例如：产品周会"/></label><div className="form-grid"><label>识别语言<Select label="识别语言" name="language" defaultValue="auto" options={boot.providers.asrProvider === "sensevoice-local" ? [{value:"auto",label:"自动识别 · 中英日韩粤"}] : [{value:"auto",label:"自动识别"},{value:"zh",label:"中文"},{value:"en",label:"English"},{value:"ja",label:"日本語"},{value:"ko",label:"한국어"},{value:"yue",label:"粤语"}]}/></label><label>记录留存<Select label="记录留存" name="retentionDays" defaultValue="30" options={[{"value": "1", "label": "1 天"}, {"value": "7", "label": "7 天"}, {"value": "30", "label": "30 天"}, {"value": "90", "label": "90 天"}]}/></label></div><label className="checkbox-label"><input type="checkbox" name="autoMinutes" defaultChecked={minutesAvailable(boot.providers) && (!['openai-realtime', 'doubao-audio', 'doubao-audio-only'].includes(boot.providers.minutesMode || '') || boot.audioMinutesDefault || Boolean(boot.providers.textMinutes) && boot.providers.minutesMode!=='doubao-audio-only')} disabled={!minutesAvailable(boot.providers)}/><span>自动生成 AI 纪要<small>{['openai-realtime', 'doubao-audio', 'doubao-audio-only'].includes(boot.providers.minutesMode || '') ? boot.providers.textMinutes&&boot.providers.minutesMode!=='doubao-audio-only'?'默认根据转录生成；音频直连需单独勾选。':'需单独勾选本场音频直连后生成纪要。' : '会中持续归纳主题，停止后整理终稿；转录和笔记将发送到已配置模型。'}</small></span></label>{['openai-realtime','doubao-audio','doubao-audio-only'].includes(boot.providers.minutesMode||'')&&<label className="checkbox-label"><input type="checkbox" name="audioConsent" defaultChecked={boot.audioMinutesDefault}/><span>本场使用音频直连模型</span></label>}<Button disabled={busy} variant="primary" type="submit"><Plus size={18}/>创建记录</Button></form></Modal>}

    {modal === 'search' && <MeetingSearch directories={directories} close={()=>setModal(null)} open={(meeting,query)=>{
  chooseScope(meeting.workspaceId||'all');selectRecord(meeting.id);setSearchMatch({recordId:meeting.id,query});
}}/>}
{modal === 'delete' && record && <Modal title="删除这条记录？" onClose={() => setModal(null)}><p>“{record.title}”将停止本机访问，旧处理任务失效，后台随后清理原音。公网加密链接不会自动撤销，请先在分享窗口撤销；否则仍可读取至到期。</p><div className="actions"><Button variant="danger" disabled={busy} onClick={async () => { const deletedId = id; if (await mutate(`/records/${id}`, 'DELETE')) { noteDrafts.current.delete(deletedId); selectRecord(''); setModal(null); try { await clearRecordAudio(deletedId); } catch { setError('云端已禁访；本机音频缓冲清理失败，请在浏览器设置中清理此站点数据。'); } await loadList(); } }}>删除记录</Button><Button onClick={() => setModal(null)}>保留记录</Button></div></Modal>}
    {modal === 'import-text' && record && <Modal title="导入已有转录" onClose={() => setModal(null)} wide><form onSubmit={async e => { e.preventDefault(); const text = new FormData(e.currentTarget).get('text'); if (await mutate(`/records/${id}/import-text`, 'POST', { text })) setModal(null); }}><label>转录正文<textarea name="text" rows={12} required maxLength={100000} placeholder="按自然段粘贴已有转录。导入文本不会生成虚构的音频时间。"/></label><Button disabled={busy} variant="primary" type="submit">导入文字</Button></form></Modal>}
    {modal === 'learning' && record && <Suspense fallback={<p role="status">正在加载学习评审…</p>}><LearningReview record={record} service={learningService} close={()=>setModal(null)}/></Suspense>}
    {modal === 'share' && record && <ShareDialog key={record.id} record={record} localAccount={localBackend} close={() => setModal(null)} notify={showToast}/>}
    {evidence && <CitationContext key={`${evidence.reference.segmentId}:${evidence.reference.revision}`} selection={evidence} record={record} close={() => setEvidence(null)}/>}
  </div>;
}
