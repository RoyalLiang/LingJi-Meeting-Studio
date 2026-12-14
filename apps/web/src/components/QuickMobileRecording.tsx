import audioWorkletSource from '../../public/audio-worklet.js?raw';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BookmarkSimple, Microphone, Pause, Play, Stop } from '@phosphor-icons/react';
import { MOBILE_PCM_BYTES, WAV_PCM_LIMIT } from '../sync/mobile-pcm';
import { manualRecordingHandle, updateManualHandle, type MobileRecording } from '../sync/mobile-library';
import { pcmBytes } from '../audio/pcm';
import { deferredCheckpointKey, deferNativeMeeting, discoveredManual, meetingRecoveryIssue, readNativeCheckpoint, recoveryStoppedEarly, type NativeCheckpoint, type PhoneDelivery } from '../sync/native-recording-checkpoint';
import { Button } from './ui';

const waveSize = 28;
const meterInterval = 80;

function iosBridge() {
  return /\bLingJi-iOS\//.test(navigator.userAgent)
    ? (window as Window & { webkit?: { messageHandlers?: { lingjiMicrophone?: { postMessage: (value: string) => void } } } })
      .webkit?.messageHandlers?.lingjiMicrophone
    : undefined;
}

function findManualRecording(owner: string, signal: AbortSignal) {
  return new Promise<NativeCheckpoint | null>(resolve => {
    const done = (saved: NativeCheckpoint | null) => {
      clearTimeout(timer);
      removeEventListener('lingji:native-microphone-result', listen);
      signal.removeEventListener('abort', abort);
      resolve(saved);
    };
    const abort = () => done(null);
    const listen = (event: Event) => {
      const data = (event as CustomEvent<string>).detail;
      if (data.startsWith('native-found:' + owner + ':')) done(discoveredManual(owner, data));
    };
    const timer = window.setTimeout(abort, 2500);
    signal.addEventListener('abort', abort);
    addEventListener('lingji:native-microphone-result', listen);
    try { iosBridge()?.postMessage('native-find:' + owner); } catch { abort(); }
  });
}

export function QuickMobileRecording({ vaultId, getNativeOwner, readSavedSamples, verifyPrefix, append, commit, status, visible, showRecorder, onActive, onLiveRecording, lockedSave, delivery }: {
  vaultId: string;
  getNativeOwner?: () => Promise<string>;
  readSavedSamples?: (id: string) => Promise<number>;
  delivery?: PhoneDelivery;
  verifyPrefix: (id: string, count: number, samples: number, signal?: AbortSignal) => Promise<boolean>;
  append: (entry: MobileRecording, sequence: number, offset: number, frames: Uint8Array<ArrayBuffer>[], route?: PhoneDelivery) => Promise<void>;
  commit: (entry: MobileRecording, sequence: number, route?: PhoneDelivery, nativeSamples?: number) => Promise<void>;
  visible: boolean;
  showRecorder: () => void;
  status: string;
  onActive?: (active: boolean) => void;
  onLiveRecording?: (id: string, route?: PhoneDelivery) => void;
  lockedSave?: number;
}) {
  const [lastMark, setLastMark] = useState(-1);
  const wave = useRef<HTMLDivElement>(null);
  const currentMarks = useRef<number[]>([]);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'checking' | 'recording' | 'paused' | 'saving'>('idle');
  const [progress, setProgress] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const mainControl = useRef<HTMLButtonElement>(null);
  const resumeControl = useRef<HTMLButtonElement>(null);
  const moveControlFocus = useRef(false);
  const draft = useRef<(() => Promise<void>) | null>(null);
  const closeCapture = useRef<(() => void) | null>(null);
  const finishCapture = useRef<(() => void) | null>(null);
  const setCapturePaused = useRef<((paused: boolean) => void) | null>(null);
  const mounted = useRef(false);
  const checkpointKey = 'lingji:native-recording:' + vaultId;
  const receipt = typeof navigator !== 'undefined' && /\bLingJi-PCM-Receipt\/1\b/.test(navigator.userAgent);
  const [recovery, setRecovery] = useState(() => readNativeCheckpoint(checkpointKey));
  const [checkingHandle, setCheckingHandle] = useState(receipt && !recovery);
  const [damaged, setDamaged] = useState('');
  const [confirmDeferral, setConfirmDeferral] = useState(false);
  const deferring = useRef('');
  const [meetingFile, setMeetingFile] = useState<{ id: string; bytes: number; lowSpace: boolean; legacy: boolean } | null>(null);

  const ownerSupported = receipt && /\bLingJi-PCM-Owner\/1\b/.test(navigator.userAgent);
  useEffect(() => {
    if (!checkingHandle) return;
    const cancel = new AbortController();
    const check = async () => {
      let handle: NativeCheckpoint | null = await manualRecordingHandle(vaultId);
      if (!handle && ownerSupported && getNativeOwner && iosBridge()) {
        const owner = await getNativeOwner();
        if (!cancel.signal.aborted) handle = await findManualRecording(owner, cancel.signal);
      }
      if (!cancel.signal.aborted && handle && !readNativeCheckpoint(checkpointKey)) setRecovery(handle);
    };
    void check().catch(failure => {
      if (!cancel.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取录音恢复信息');
    }).finally(() => { if (!cancel.signal.aborted) setCheckingHandle(false); });
    return () => cancel.abort();
  }, [checkingHandle, checkpointKey, vaultId, ownerSupported, getNativeOwner]);

  useLayoutEffect(() => {
    if (!moveControlFocus.current) return;
    moveControlFocus.current = false;
    const control = phase === 'paused' ? resumeControl : mainControl;
    if (visible) control.current?.focus({ preventScroll: true });
  }, [phase, visible]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; closeCapture.current?.(); onActive?.(false); };
  }, [onActive]);

  useEffect(() => {
    if (phase === 'idle' && !draft.current) return;
    const keepOpen = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    addEventListener('beforeunload', keepOpen);
    return () => removeEventListener('beforeunload', keepOpen);
  }, [phase]);

  async function persist(commit: () => Promise<void>) {
    draft.current = commit;
    setPhase('saving');
    setError('');
    try {
      await commit();
      draft.current = null;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败，请重试');
    } finally {
      if (mounted.current) { setPhase('idle'); onActive?.(Boolean(draft.current)); }
    }
  }

  const lastLockedAttempt = useRef(-1);
  useEffect(() => {
    if (lockedSave === undefined) { lastLockedAttempt.current = -1; return; }
    if (phase === 'recording' || phase === 'paused') finishCapture.current?.();
    else if (phase === 'idle' && draft.current && lockedSave !== lastLockedAttempt.current) {
      lastLockedAttempt.current = lockedSave;
      void persist(draft.current);
    }
  }, [phase, lockedSave]);

  const [canDetect, setCanDetect] = useState(() => typeof document !== 'undefined' && Boolean(document.documentElement?.hasAttribute?.('data-meeting-detection')));
  const [watching, setWatching] = useState(false);
  const retryMeetingWrites = useRef<(() => void) | null>(null);
  const meetingRequested = useRef(false);
  const armedId = useRef('');
  const meetingOwner = useRef('');
  function watchMeeting(enabled: boolean) {
    if (enabled && document.documentElement.hasAttribute('data-meeting-recovery')) {
      const id = crypto.randomUUID();
      // Register the recovery handle in the current vault before asking
      // Android to capture, including when the WebView goes to sleep.
      try {
        if (!meetingOwner.current || localStorage.getItem(checkpointKey)) throw new Error();
        localStorage.setItem(checkpointKey, JSON.stringify({ id, at: Date.now(), offset: 0, sequence: 0, marks: [], meeting: true, delivery }));
      } catch { setError('无法登记恢复信息，请检查本机存储并先恢复上次录音'); return; }
      armedId.current = id;
    }
    if (!enabled && armedId.current) setRecovery(readNativeCheckpoint(checkpointKey));
    meetingRequested.current = enabled;
    setWatching(enabled);
    setError('');
    if (enabled && armedId.current) {
      dispatchEvent(new CustomEvent('lingji:native-microphone', { detail: 'system-audio-arm:' + meetingOwner.current + ':' + armedId.current }));
      return;
    }
    dispatchEvent(new Event(enabled ? 'lingji:system-audio-arm' : 'lingji:system-audio-disarm'));
  }
  useEffect(() => {
    if (lockedSave !== undefined && meetingRequested.current) watchMeeting(false);
  }, [lockedSave]);
  const detectSystemAudio = useRef<(saved: NativeCheckpoint | null) => void>(() => {});
  useEffect(() => {
    let cancelled = false;
    const findMeeting = async () => {
      if (!document.documentElement?.hasAttribute?.('data-meeting-recovery')) return;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('lingji:meeting:' + vaultId));
      if (cancelled) return;
      const owner = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      meetingOwner.current = owner;
      const existing = readNativeCheckpoint(checkpointKey);
      if (!existing || existing.meeting) {
        dispatchEvent(new CustomEvent('lingji:native-microphone', { detail: 'system-audio-find:' + owner }));
      }
    };
    const detect = (event: Event) => {
      const message = (event as CustomEvent<string>).detail;
      if (message === 'system-audio-supported') setCanDetect(true);
      if (deferring.current && message === 'system-audio-deferred:' + meetingOwner.current + ':' + deferring.current) {
        const id = deferring.current;
        deferring.current = '';
        try {
          if (!deferNativeMeeting(checkpointKey, id)) return;
          setRecovery(null);
          setDamaged('');
          setError('临时文件已保留，重启应用后可再次恢复');
        } catch { setError('请检查手机存储空间后重试'); }
      }
      if (message === 'system-audio-recovery-supported') void findMeeting();
      if (meetingOwner.current && message.startsWith('system-audio-found:' + meetingOwner.current + ':')
          && !closeCapture.current && !armedId.current) {
        const [, , id, at, length, free, disk, format] = message.split(':');
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !/^\d{1,13}$/.test(at)) return;
        const existing = readNativeCheckpoint(checkpointKey);
        if (existing && (!existing.meeting || existing.id !== id)) return;
        if (/^\d{1,10}$/.test(length)) {
          const bytes = Number(length);
          setMeetingFile({ id, bytes: /^\d{1,10}$/.test(disk) ? Number(disk) : bytes, lowSpace: Number(free) < 120_000_000, legacy: format === 'legacy' });
          if (existing) {
            const issue = meetingRecoveryIssue(existing, bytes);
            if (issue) setError(issue);
          }
        }
        if (existing) return;
        const deferred = readNativeCheckpoint(deferredCheckpointKey(checkpointKey, id));
        const saved: NativeCheckpoint = deferred?.meeting && deferred.id === id
          ? deferred : { id, at: Number(at), offset: 0, sequence: 0, marks: [], meeting: true };
        setRecovery(saved);
        try { localStorage.setItem(checkpointKey, JSON.stringify(saved)); }
        catch { setError('请腾出存储空间后恢复会议录音'); }
      }
      if (message.startsWith('system-audio-error:') || message.startsWith('system-audio-warning:')) {
        setError(message.slice(message.indexOf(':') + 1));
      }
      if (armedId.current && message === 'system-audio-empty:' + armedId.current) {
        if (readNativeCheckpoint(checkpointKey)?.id === armedId.current) localStorage.removeItem(checkpointKey);
        armedId.current = '';
        setRecovery(null);
      }
      const detected = message === (armedId.current ? 'system-audio-detected:' + armedId.current : 'system-audio-detected');
      if (detected && meetingRequested.current) {
        const saved = armedId.current ? readNativeCheckpoint(checkpointKey) : null;
        if (!armedId.current || saved?.id === armedId.current && saved.meeting) detectSystemAudio.current(saved);
        else dispatchEvent(new Event('lingji:system-audio-disarm'));
        armedId.current = '';
      }
      if (detected || message === 'system-audio-ended' || message.startsWith('system-audio-error:')) {
        if (armedId.current) setRecovery(readNativeCheckpoint(checkpointKey));
        meetingRequested.current = false;
        setWatching(false);
      }
    };
    addEventListener('lingji:system-audio', detect);
    void findMeeting();
    return () => {
      cancelled = true;
      removeEventListener('lingji:system-audio', detect);
      if (meetingRequested.current) dispatchEvent(new Event('lingji:system-audio-disarm'));
    };
  }, []);
  useLayoutEffect(() => {
    detectSystemAudio.current = saved => {
      if (lockedSave === undefined && !recovery && phase === 'idle' && !draft.current && !closeCapture.current) void start(true, saved);
      else {
        if (saved) setRecovery(saved);
        dispatchEvent(new Event('lingji:system-audio-disarm'));
      }
    };
  });

  async function start(system = false, saved: NativeCheckpoint | null = null) {
    setConfirmDeferral(false);
    setPhase('starting');
    onActive?.(true);
    setElapsed(0);
    setProgress(0);
    setLastMark(saved?.marks.at(-1) ?? -1);
    currentMarks.current = saved?.marks.slice() ?? [];
    setError('');
    const iosMicrophone = system ? undefined : iosBridge();
    const meetingID = saved?.meeting ? saved.id : undefined;
    const meeting = Boolean(meetingID);
    const owner = meetingOwner.current;
    const restoringMeeting = meeting && !system;
    const restoringManual = Boolean(saved && !meeting && (iosMicrophone || receipt));
    const batchRead = /\bLingJi-PCM-Batch\/1\b/.test(navigator.userAgent);
    // A legacy checkpoint with a prefix already used the v2 outbox if
    // the server capability was unknown at recording start.
    const route = saved?.delivery ?? (saved?.sequence && delivery === 'local' ? 'live' : delivery);
    const native = meeting ? Boolean(owner) : Boolean(iosMicrophone) || !system && /\bLingJi-Android\/(?:0\.4-preview\.(?:2[7-9]|[3-9]\d|\d{3,}))\b/.test(navigator.userAgent);
    if (saved && !native) { setPhase('idle'); setError('请在录制这段音频的客户端恢复'); onActive?.(false); return; }
    const nativeMeter = native && !/\bLingJi-Android\/0\.4-preview\.27\b/.test(navigator.userAgent);
    let context: AudioContext | undefined, stream: MediaStream | undefined;
    let systemListener: ((event: Event) => void) | undefined;
    let systemEnded = false;
    let nativeListener: ((event: Event) => void) | undefined;
    let pollMeter: (() => void) | undefined;
    let readNative: (() => void) | undefined;
    let nativePoll = 0, nativeDeadline = 0, meterTimer = 0, meterFrame = 0;
    const sendNative = (detail: string) => {
      if (iosMicrophone) iosMicrophone.postMessage(detail);
      else dispatchEvent(new CustomEvent('lingji:native-microphone', { detail }));
    };
    const recoveryCheck = new AbortController();
    const close = (saving = false) => {
      recoveryCheck.abort();
      stream?.getTracks().forEach(track => track.stop());
      closeCapture.current = null;
      if (systemListener) removeEventListener('lingji:system-audio', systemListener);
      if (nativeListener) removeEventListener('lingji:native-microphone-result', nativeListener);
      if (pollMeter) document.removeEventListener('visibilitychange', pollMeter);
      if (readNative) document.removeEventListener('visibilitychange', readNative);
      clearTimeout(nativePoll);
      clearTimeout(nativeDeadline);
      clearTimeout(meterTimer);
      cancelAnimationFrame(meterFrame);
      if (meetingID) sendNative('system-audio-finish:' + owner + ':' + meetingID);
      else if (!system) { if (!saving) dispatchEvent(new Event('lingji:recording-closed')); }
      else if (systemEnded) dispatchEvent(new Event('lingji:system-audio-disarm'));
      else dispatchEvent(new Event('lingji:system-audio-finish'));
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    };
    closeCapture.current = close;
    try {
      let node: AudioWorkletNode | undefined;
      if (!system && !native) {
        if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) throw new Error('此浏览器暂不支持录音');
        context = new AudioContext({ latencyHint: 'interactive' });
        const resumed = context.resume();
        void resumed.catch(() => {});
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 }, noiseSuppression: true, echoCancellation: true, autoGainControl: false },
        });
        dispatchEvent(new Event('lingji:recording-opened'));
        if (!mounted.current) { close(); return; }
        await resumed;
        if (/\bLingJi-iOS\//.test(navigator.userAgent)) {
          const module = URL.createObjectURL(new Blob([audioWorkletSource], { type: 'text/javascript' }));
          try { await context.audioWorklet.addModule(module); } finally { URL.revokeObjectURL(module); }
        } else await context.audioWorklet.addModule('/audio-worklet.js?v=2');
        if (!mounted.current) { close(); return; }
        node = new AudioWorkletNode(context, 'meeting-pcm');
        const mute = context.createGain();
        mute.gain.value = 0;
        const rumble = context.createBiquadFilter();
        rumble.type = 'highpass';
        rumble.frequency.value = 70;
        rumble.Q.value = 0;
        const hiss = context.createBiquadFilter();
        hiss.type = 'lowpass';
        hiss.frequency.value = 7000;
        hiss.Q.value = 0;
        context.createMediaStreamSource(stream).connect(rumble).connect(hiss).connect(node).connect(mute).connect(context.destination);
      }
      const pending: Uint8Array<ArrayBuffer>[] = [];
      const id = saved?.id ?? crypto.randomUUID(), at = system ? Date.now() : saved?.at ?? Date.now();
      const manual = native && !meeting && receipt ? { id, at, delivery: route } : null;
      const nativeTag = manual && iosMicrophone && ownerSupported && getNativeOwner && !saved && route
        ? ':' + await getNativeOwner() + ':' + at + ':' + route : '';
      if (recoveryCheck.signal.aborted) return;
      let completedSamples = 0;
      if (manual) {
        const handle = saved ? await manualRecordingHandle(vaultId) : null;
        if (handle && handle.id !== id) throw new Error('本机有其他待恢复录音，已保留录音与保存进度');
        if (saved) {
          completedSamples = handle?.offset || await readSavedSamples?.(id) || 0;
          recoveryCheck.signal.throwIfAborted();
          if (completedSamples) {
            if (saved.offset > completedSamples) throw new Error('本机录音进度超过已保存长度，已保留录音与恢复信息');
            saved = { ...saved, offset: completedSamples, sequence: Math.ceil(completedSamples * 2 / MOBILE_PCM_BYTES) };
          }
        }
        if (!handle) await updateManualHandle(vaultId, manual);
      }
      let prefixMissing = false;
      if (saved && (saved.offset || manual) && native && receipt) {
        // On a surviving iOS shell the old engine may still be active.
        // Seal it when recovery is requested, before verifying a long prefix.
        if (restoringManual && iosMicrophone) sendNative('native-finish:' + id);
        setPhase('checking');
        prefixMissing = !await verifyPrefix(id, saved.sequence, saved.offset, recoveryCheck.signal);
        recoveryCheck.signal.throwIfAborted();
      }
      if (!mounted.current || recoveryCheck.signal.aborted) return;
      const name = (system || meeting ? '会议录音' : '手机录音') + ' · ' + new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      let queued = saved?.sequence ?? 0, offset = saved?.offset ?? 0;
      const checkpoint = () => {
        if (!native) return;
        try {
          localStorage.setItem(checkpointKey, JSON.stringify({ id, at, sequence: queued, offset, marks: currentMarks.current, meeting: meeting || undefined, delivery: route }));
        } catch {
          // Never start a capture without a durable handle. On a later
          // failure the previous offset is safe for idempotent replay.
          if (readNativeCheckpoint(checkpointKey)?.id !== id) throw new Error('无法登记录音进度，请检查手机存储空间');
          setError('保存进度未能更新，中断后会从上次保存位置重试');
        }
      };
      let missing = false;
      const release = async () => {
        if (!native) return;
        if (!missing && (meeting || receipt)) await new Promise<void>((resolve, reject) => {
          const finishRelease = (success: boolean) => {
            clearTimeout(timer);
            removeEventListener('lingji:native-microphone-result', result);
            if (success) resolve();
            else reject(new Error('尚未确认原生录音已清理，请重试'));
          };
          const result = (event: Event) => {
            const data = (event as CustomEvent<string>).detail;
            if (data === id + ':released' || data === id + ':retained') finishRelease(data.endsWith(':released'));
          };
          const timer = window.setTimeout(() => finishRelease(false), 5000);
          addEventListener('lingji:native-microphone-result', result);
          try { sendNative((meeting ? 'system-audio-release:' + owner + ':' : 'native-release:') + id + ':' + offset * 2); }
          catch { finishRelease(false); }
        });
        else if (!meeting && !missing) sendNative('native-release:' + id);
        if (meeting) localStorage.removeItem(deferredCheckpointKey(checkpointKey, id));
        // Keep the strict receipt until the less durable progress key is gone.
        if (readNativeCheckpoint(checkpointKey)?.id === id) localStorage.removeItem(checkpointKey);
        if (manual) await updateManualHandle(vaultId, manual, true);
        setRecovery(null);
      };
      let writing: Promise<void> | null = null;
      let stoppedReason = '';
      let progressAt = 0;
      function drain() {
        // Publish the in-flight write before append can synchronously
        // re-enter read() through a visibility or native callback.
        return writing ??= Promise.resolve().then(async () => {
          while (pending.length && (!native || !ending || finished || pending.length >= 8)) {
            // Acknowledge an entire bounded batch only after both durable stores commit.
            const frames = pending.slice(0, 8);
            const samples = frames.reduce((sum, frame) => sum + frame.byteLength / 2, 0);
            await append({ id, title: name, at, seconds: Math.floor((offset + samples) * 2 / MOBILE_PCM_BYTES),
              marks: currentMarks.current.slice() }, queued, offset, frames, route);
            queued += frames.length;
            offset += samples;
            pending.splice(0, frames.length);
            for (const frame of frames) frame.fill(0);
            if (ending && performance.now() - progressAt > 150) {
              setProgress(Math.floor(offset * 2 / MOBILE_PCM_BYTES));
              progressAt = performance.now();
            }
            checkpoint();
          }
        }).finally(() => { writing = null; });
      }
      if (!completedSamples || prefixMissing) onLiveRecording?.(id, route);
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
      const levels = Array.from({ length: waveSize }, () => .15);
      const systemPacket = system && !native ? new Uint8Array(MOBILE_PCM_BYTES) : null;
      let systemBuffered = 0, systemFrames = 0, unconfirmedFrames = 0;
      let size = offset * 2, ending = restoringMeeting || restoringManual, finished = false, deadline = 0, capturePaused = false, systemSilenced = false;
      let displayedSeconds = Math.floor(size / MOBILE_PCM_BYTES), latestLevel = 0;
      setElapsed(displayedSeconds);
      const updateElapsed = (bytes: number) => {
        const seconds = Math.floor(bytes / MOBILE_PCM_BYTES);
        if (seconds > displayedSeconds) {
          displayedSeconds = seconds;
          setElapsed(seconds);
        }
      };
      setCapturePaused.current = paused => {
        if (ending) return;
        flushSystemPacket();
        if (finished) return;
        capturePaused = paused;
        if (iosMicrophone) sendNative((paused ? 'native-pause:' : 'native-resume:') + id);
        node?.port.postMessage({ type: paused ? 'pause' : 'resume' });
        for (const track of stream?.getAudioTracks() ?? []) track.enabled = !paused;
        dispatchEvent(new CustomEvent('lingji:recording-state', { detail: `${system ? 'system-' : ''}${paused ? 'pause' : 'resume'}:${displayedSeconds}` }));
        setPhase(paused ? 'paused' : 'recording');
      };
      const parkNative = (message: string) => {
        if (finished) return;
        finished = true;
        if (!meeting) sendNative('native-finish:' + id);
        clearTimeout(deadline);
        close();
        finishCapture.current = null;
        setCapturePaused.current = null;
        void (writing ?? Promise.resolve()).catch(() => {}).finally(() => {
          for (const pcm of pending) pcm.fill(0);
          pending.length = 0;
          if (!mounted.current) return;
          setRecovery(readNativeCheckpoint(checkpointKey));
          setPhase('idle');
          setError(message);
          onActive?.(false);
        });
      };
      const armDrainDeadline = () => {
        clearTimeout(deadline);
        // A suspended WebKit process cannot service its read timer.
        // Re-arm the watchdog on foregrounding, not while hidden.
        if (iosMicrophone && document.hidden) return;
        deadline = window.setTimeout(() => parkNative('录音尚未排空，可恢复后继续保存'), 15_000);
      };
      const finish = (interrupted = false) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        finishCapture.current = null;
        setCapturePaused.current = null;
        flushSystemPacket();
        if (node) node.port.onmessage = null;
        const keepService = native && !meeting && Boolean(size) && mounted.current;
        close(keepService);
        if (!mounted.current) return;
        if (!size) {
          onLiveRecording?.('', route);
          if (native && (meeting || receipt)) {
            void persist(async () => {
              await release();
              setError(stoppedReason || '没有录到音频');
            });
            return;
          }
          void release().catch(() => setRecovery(readNativeCheckpoint(checkpointKey)));
          setError('没有录到音频');
          setPhase('idle');
          onActive?.(false);
          return;
        }
        let committed = Boolean(completedSamples && !prefixMissing);
        void persist(async () => {
          if (meeting) await drain();
          else await drain().catch(() => drain());
          if (native && (pending.length || offset * 2 !== size)) {
            throw new Error('录音尚未写入完整，原生文件已保留，请重试保存');
          }
          if (!committed) {
            if (prefixMissing && saved && (offset < saved.offset ||
                !await verifyPrefix(id, queued, offset))) {
              throw new Error('恢复片段尚未通过校验，原生文件已保留，请重新打开并恢复录音');
            }
            await commit({ id, title: name, at, seconds: Math.floor(size / MOBILE_PCM_BYTES), marks: currentMarks.current.slice() }, queued, route, manual ? offset : undefined);
            committed = true;
          }
          await release();
          if (mounted.current) {
            if (stoppedReason || interrupted) setError(stoppedReason || '麦克风录音已中断，可用片段已保存');
          }
        }).finally(() => {
          if (keepService) dispatchEvent(new Event('lingji:recording-closed'));
        });
      };
      finishCapture.current = () => {
        if (ending) return;
        ending = true;
        setProgress(Math.floor(offset * 2 / MOBILE_PCM_BYTES));
        setPhase('saving');
        if (native) {
          sendNative((meeting ? 'system-audio-finish:' + owner + ':' : 'native-finish:') + id);
          armDrainDeadline();
          readNative?.();
          return;
        }
        if (system) {
          // Native owns the queued tail. Never time out into disarm while
          // local writes are blocked or waiting for explicit user retry.
          dispatchEvent(new Event('lingji:system-audio-finish'));
          return;
        }
        if (!node) { finish(); return; }
        node.port.postMessage({ type: 'pause', reason: 'finish' });
        deadline = window.setTimeout(() => finish(), 2000);
      };
      const onAudio = (data: { type: string; reason?: string; value?: number; buffer?: ArrayBuffer }) => {
        if (data.type === 'flushed') { if (ending && data.reason === 'finish') finish(); return; }
        if (data.type === 'meter') {
          if (capturePaused || ending || document.hidden || reducedMotion?.matches) return;
          latestLevel = Math.max(.15, Math.min(1, Math.sqrt(Math.max(0, data.value || 0)) * 2.5));
          if (!meterFrame) meterFrame = requestAnimationFrame(() => {
            meterFrame = 0;
            if (!wave.current || document.hidden || capturePaused || ending || reducedMotion?.matches) return;
            levels.shift();
            levels.push(latestLevel);
            for (let index = 0; index < levels.length; index++) {
              const bar = wave.current.children[index] as HTMLElement;
              bar.style.setProperty('--wave-level', String(levels[index]));
            }
          });
          return;
        }
        if (data.type !== 'pcm' || !data.buffer) return;
        const pcm = data.buffer;
        const available = Math.min(pcm.byteLength, WAV_PCM_LIMIT - size);
        if (available > 0) {
          pending.push(new Uint8Array(available === pcm.byteLength ? pcm : pcm.slice(0, available)));
          size += available;
          if (systemPacket) {
            if (!finished && !writing && !retryMeetingWrites.current) saveMeetingFrames();
          } else if (!writing && (!native || !ending || pending.length >= 8)) void drain().catch(() => {
            if (meeting) { parkNative('本机暂时无法写入，请腾出存储空间后恢复会议录音'); return; }
            if (mounted.current) setError('本机录音暂时无法写入，请检查可用空间');
              if (!ending) finishCapture.current?.();
          });
          if (!nativeMeter) updateElapsed(size);
        }
        if (size >= WAV_PCM_LIMIT || (!native && pending.length >= 48)) {
          stoppedReason = size >= WAV_PCM_LIMIT ? '已达到录音容量上限，现有片段已保存' : '本机写入过慢，录音已停止，现有片段已保存';
          if (!ending) finishCapture.current?.();
        }
      };

      function saveMeetingFrames() {
        if (finished || writing) return;
        retryMeetingWrites.current = null;
        setError('');
        void drain().then(() => {
          if (finished || writing || !mounted.current) return;
          if (pending.length) { saveMeetingFrames(); return; }
          const count = unconfirmedFrames;
          unconfirmedFrames = 0;
          for (let index = 0; index < count; index++) dispatchEvent(new Event('lingji:system-audio-ack'));
        }, () => {
          if (finished || !mounted.current) return;
          retryMeetingWrites.current = saveMeetingFrames;
          setError('本机暂时无法写入。请腾出存储空间后重试，保存前请勿关闭聆记。');
          if (!ending) finishCapture.current?.();
        });
      }
      function flushSystemPacket() {
        if (!systemPacket || !systemBuffered) return;
        const buffer = systemPacket.slice(0, systemBuffered).buffer;
        systemBuffered = 0;
        unconfirmedFrames += systemFrames;
        systemFrames = 0;
        onAudio({ type: 'pcm', buffer });
      }
      if (node) node.port.onmessage = ({ data }) => onAudio(data);
      else if (native) {
        let captured = size, ready = false, reading = false, waitingForWrite = false;
        let checkingRecovery = restoringMeeting || restoringManual;
        let expectedBytes = 0;
        let prefetched: Event | undefined;
        const read = () => {
          if (waitingForWrite) { clearTimeout(deadline); return; }
          if (!mounted.current || finished || checkingRecovery || reading || (nativeMeter && document.hidden && !ending)) return;
          clearTimeout(nativePoll);
          if (pending.length >= 8) {
            waitingForWrite = true;
            clearTimeout(deadline);
            void drain().then(() => {
              waitingForWrite = false;
              if (finished || !mounted.current) return;
              if (ending) armDrainDeadline();
              const next = prefetched;
              prefetched = undefined;
              if (next) nativeListener?.(next);
              else read();
            }, () => {
              prefetched = undefined;
              parkNative('本机存储暂不可用，恢复后可继续保存录音');
            });
            // Overlap one offset-tagged read with the current durable write.
            // Do not decode it, advance progress or accept EOF until commit.
            if (!ending || !batchRead || !receipt) return;
          }
          reading = true;

          nativePoll = window.setTimeout(() => { reading = false; read(); }, 2500);
          const command = (meeting ? 'system-audio-read' : 'native-read') + (ending && batchRead ? '-batch' : '');
          sendNative(command + ':' + (meeting ? owner + ':' : '') + id + ':' + captured);
        };
        const nativeError = (message: string) => {
          if (size) { finish(true); return; }
          stoppedReason = message;
          finish();
          setError(message);
        };
        nativeListener = event => {
          const result = (event as CustomEvent<string>).detail;
          if (!result.startsWith(id + ':') || finished) return;
          let data = result.slice(id.length + 1);
          if (data === 'released' || data === 'retained') return;
          const readReply = data.startsWith('read:');
          if (readReply) {
            if (checkingRecovery) return;
            const end = data.indexOf(':', 5);
            if (end < 0 || data.slice(5, end) !== String(captured)) return;
            if (waitingForWrite) {
              clearTimeout(nativePoll);
              prefetched ??= event;
              return;
            }
            data = data.slice(end + 1);
          }
          if (data === 'damaged') {
            if (meeting && saved) setDamaged(id);
            parkNative('录音密钥已失效或文件头损坏。已保留原文件，请勿清除应用数据');
            return;
          }
          if (data === 'locked' || data === 'unreadable') {
            parkNative(data === 'locked' ? '暂时无法解锁录音临时文件，请解锁手机后重试。请勿清除应用数据' : '录音临时文件读取或校验失败，已保留原文件与保存进度');
            return;
          }
          if (data === 'error') {
            if (ready || saved) parkNative('麦克风读取中断，可恢复后继续保存');
            else { missing = true; nativeError('麦克风录音中断，请重试'); }
            return;
          }
          if ((restoringManual || restoringMeeting || expectedBytes || captured) &&
              recoveryStoppedEarly(data, checkingRecovery, captured, expectedBytes, readReply)) {
            parkNative('尚未收到完整的录音，请保留本机数据并重试恢复');
            return;
          }
          if (data === 'missing') {
            if (prefixMissing) { parkNative('回听分片与原生文件均不完整，请保留本机数据并检查其他设备上的副本'); return; }
            missing = true;
            if (completedSamples) { finish(); return; }
            if (size) stoppedReason = '未找到录音临时文件，已保存此前写入的片段';
            nativeError(meeting ? '未找到会议临时文件。已有回听和待发副本不受影响' : '原生录音文件已不可用');
            return;
          }
          if (data === 'permission') { missing = true; nativeError('请允许麦克风权限后重试'); return; }
          if (data === 'interrupted') { nativeError('麦克风录音已中断'); return; }
          if (data === 'end') { finish(); return; }
          if (data === 'native-paused' || data === 'native-resumed') {
            if (!ending) {
              capturePaused = data === 'native-paused';
              setPhase(capturePaused ? 'paused' : 'recording');
            }
            return;
          }
          if (checkingRecovery && saved && data.startsWith('status:') && data !== 'status:starting') {
            const bytes = Number(data.split(':')[1]);
            if (completedSamples && bytes !== completedSamples * 2) {
              parkNative('录音临时文件与已保存的录音长度不符，已保留两份数据');
              return;
            }
            const issue = meeting ? meetingRecoveryIssue(saved, bytes)
              : !Number.isSafeInteger(bytes) || bytes < captured || bytes > WAV_PCM_LIMIT || bytes % 2
                ? '临时文件长度与保存进度不符，已暂停恢复' : '';
            if (issue) { parkNative(issue); return; }
            expectedBytes = bytes - bytes % 2;
            if (prefixMissing) {
              // Rebuild only if the original sequence has the same framing.
              if (saved.sequence !== Math.ceil(saved.offset * 2 / MOBILE_PCM_BYTES) ||
                  (bytes > captured && captured % MOBILE_PCM_BYTES)) {
                parkNative('录音分片与保存进度不匹配，请保留本机数据');
                return;
              }
              queued = offset = size = captured = 0;
              setProgress(0);
            }
            clearTimeout(nativePoll);
            checkingRecovery = false;
            ready = true;
            clearTimeout(nativeDeadline);
            sendNative((meeting ? 'system-audio-finish:' + owner + ':' : 'native-finish:') + id);
            armDrainDeadline();
            read();
            return;
          }
          if (data === 'status:starting') {
            if (checkingRecovery) {
              clearTimeout(nativePoll);
              nativePoll = window.setTimeout(() => sendNative((meeting ? 'system-audio-status:' + owner + ':' : 'native-status:') + id), 250);
            }
            return;
          }
          if (data !== 'starting' && !ready) {
            ready = true;
            clearTimeout(nativeDeadline);
            if (!ending) setPhase('recording');
          }
          if (data.startsWith('status:')) {
            const [, bytes, rms, inputState] = data.split(':');
            // A meter response is a lower bound even if Stop raced it.
            const length = Number(bytes);
            if (!Number.isSafeInteger(length) || length < 0 || length > WAV_PCM_LIMIT + 1) return;
            expectedBytes = Math.max(expectedBytes, length - length % 2);
            if (document.hidden || ending) return;
            if (inputState && (inputState === 'silenced') !== systemSilenced) {
              const silenced = inputState === 'silenced';
              systemSilenced = silenced;
              const message = '麦克风正被系统静音，恢复后会继续录音';
              setError(previous => silenced ? message : previous === message ? '' : previous);
            }
            updateElapsed(length);
            onAudio({ type: 'meter', value: Number(rms) });
            return;
          }
          clearTimeout(nativePoll);
          reading = false;
          if (data === 'wait' || data === 'starting') {
            nativePoll = window.setTimeout(read, ending ? 50 : iosMicrophone && capturePaused ? 750 : 250);
          } else {
            if (ending) armDrainDeadline();
            let bytes: Uint8Array<ArrayBuffer>;
            try { bytes = pcmBytes(data); }
            catch { parkNative('录音读取失败，请恢复后重试'); return; }
            if (!bytes.length || bytes.length % 2 || bytes.length > MOBILE_PCM_BYTES * (batchRead ? 8 : 1)
                || captured + bytes.length > WAV_PCM_LIMIT
                || (completedSamples > 0 && captured + bytes.length > completedSamples * 2)
                || (captured + bytes.length < expectedBytes && bytes.length % MOBILE_PCM_BYTES !== 0)) {
              bytes.fill(0);
              parkNative('录音片段长度无效，请恢复后重试');
              return;
            }
            captured += bytes.length;
            if (!nativeMeter) {
              const pcm = new Int16Array(bytes.buffer);
              const meanSquare = pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length / 32768 ** 2;
              onAudio({ type: 'meter', value: Math.sqrt(meanSquare) });
            }
            // The transport batch does not change the durable sequence or
            // offsets. A short frame can only occur at the sealed tail.
            if (bytes.length <= MOBILE_PCM_BYTES) onAudio({ type: 'pcm', buffer: bytes.buffer });
            else {
              for (let at = 0; at < bytes.length; at += MOBILE_PCM_BYTES) {
                onAudio({ type: 'pcm', buffer: bytes.slice(at, at + MOBILE_PCM_BYTES).buffer });
              }
              bytes.fill(0);
            }
            if (ending) read();
            else nativePoll = window.setTimeout(read, 0);
          }
        };
        closeCapture.current = () => {
          if (!meeting) sendNative('native-finish:' + id);
          close();
        };
        addEventListener('lingji:native-microphone-result', nativeListener);
        try { checkpoint(); }
        catch (error) {
          if (manual && !saved) await updateManualHandle(vaultId, manual, true);
          throw error;
        }
        if (restoringMeeting || restoringManual) {
          setPhase('saving');
          setProgress(Math.floor(offset * 2 / MOBILE_PCM_BYTES));
        }
        nativeDeadline = window.setTimeout(() => parkNative('原生录音未响应，可恢复后重试'), 15_000);
        sendNative((meeting ? 'system-audio-attach:' + owner + ':' : saved ? 'native-attach:' : 'native-start:') + id + nativeTag);
        if (nativeMeter) {
          pollMeter = function refreshMeter() {
            clearTimeout(meterTimer);
            if (document.hidden || finished || ending) return;
            sendNative((meeting ? 'system-audio-status:' + owner + ':' : 'native-status:') + id);
            meterTimer = window.setTimeout(refreshMeter, iosMicrophone ? 160 : meterInterval);
          };
          document.addEventListener('visibilitychange', pollMeter);
          readNative = () => {
            if (iosMicrophone && ending && !finished && !checkingRecovery && !waitingForWrite) armDrainDeadline();
            if (iosMicrophone && !document.hidden) reading = false;
            read();
          };
          document.addEventListener('visibilitychange', readNative);
          pollMeter();
        }
        read();
      }
      else if (systemPacket) {
        systemListener = event => {
          const data = (event as CustomEvent<string>).detail;
          if (finished) return;
          if (data === 'system-audio-ended') {
            systemEnded = true;
            retryMeetingWrites.current = null;
            finish();
            return;
          }
          if (data === 'system-audio-tail') {
            flushSystemPacket();
            return;
          }
          if (data.startsWith('system-audio-error:')) stoppedReason = data.slice(data.indexOf(':') + 1);
          if (!data.startsWith('system-audio-frame:')) return;
          // Pausing stops new input. Already captured backlog is still owed.
          const bytes = pcmBytes(data.slice('system-audio-frame:'.length));
          const pcm = new Int16Array(bytes.buffer);
          const meanSquare = pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length / 32768 ** 2;
          onAudio({ type: 'meter', value: Math.sqrt(meanSquare) });
          systemPacket.set(bytes, systemBuffered);
          systemBuffered += bytes.byteLength;
          systemFrames++;
          if (systemBuffered === systemPacket.length) flushSystemPacket();
        };
        addEventListener('lingji:system-audio', systemListener);
      }
      stream?.getAudioTracks()[0]?.addEventListener('ended', () => finishCapture.current?.(), { once: true });
      if (!native) setPhase('recording');
    } catch (failure) {
      close();
      if (!mounted.current) return;
      setRecovery(readNativeCheckpoint(checkpointKey) ?? saved);
      if (meeting && !saved?.offset) setError('无法登记保存进度，请检查手机存储空间后再恢复会议录音');
      else if (failure instanceof DOMException && failure.name === 'NotAllowedError') setError('请允许麦克风权限后重试');
      else if (failure instanceof DOMException && failure.name === 'NotReadableError') setError('麦克风暂时无法使用，请重试');
      else setError(failure instanceof Error ? failure.message : '无法启动录音');
      setPhase('idle');
      onActive?.(false);
    }
  }

  const time = String(Math.floor(elapsed / 60)).padStart(2, '0') + ':' + String(elapsed % 60).padStart(2, '0');
  const label = phase === 'recording' ? '暂停录音' : phase === 'paused' ? '继续录音' : phase === 'saving' ? '正在保存' : phase === 'checking' ? '正在核对录音' : phase === 'starting' ? '正在启动' : draft.current ? '重试保存' : recovery ? '恢复上次录音' : '开始录音';
  const paused = phase === 'paused';
  const capturing = phase === 'recording' || paused;
  const file = recovery?.meeting && meetingFile?.id === recovery.id ? meetingFile : null;
  const recoveryHint = file
    ? `${file.legacy ? '旧版未加密' : ''}会议临时文件约 ${(file.bytes / 1_000_000).toFixed(2)} MB，${file.lowSpace ? '剩余空间不足 120 MB，请腾出空间后恢复' : '保存后删除临时文件'}`
    : recovery?.meeting ? '点按恢复会议录音，保存后清理临时文件' : '点按恢复上次录音';
  const feedback = phase === 'checking' ? '正在校验已保存的录音片段' : phase === 'saving' ? (progress ? '正在保存到本机 · 已保存 ' + progress + ' 秒' : '正在保存到本机') : paused ? '已暂停' : phase === 'idle' && recovery ? recoveryHint : status;
  if (!visible) return (capturing || phase === 'checking' || phase === 'saving' || draft.current) && <aside className="quick-mobile-mini liquid-material liquid-dock" aria-label="录音状态">
    <span><i aria-hidden="true"/>{capturing ? time : label}</span>
    <Button variant="ghost" onClick={showRecorder}>返回记录</Button>
  </aside>;
  return <section className="quick-mobile-recording" data-phase={phase} aria-label="快速记录">
    <div className="quick-mobile-controls">
      <div className="quick-mobile-primary" inert={paused}>
        {capturing && <div className="quick-mobile-wave" ref={wave} aria-hidden="true">
          {Array.from({ length: waveSize }, (_, index) => <i key={index} style={{ transform: `rotate(${index * 360 / waveSize}deg)` }}/>)}
        </div>}
        <button ref={mainControl} type="button" className="button quick-mobile-control" aria-label={paused ? '暂停录音' : label}
          disabled={checkingHandle || watching || paused || phase === 'checking' || phase === 'starting' || phase === 'saving'} onClick={event => {
            if (phase === 'recording') {
              moveControlFocus.current = event.detail === 0;
              setCapturePaused.current?.(true);
            } else if (draft.current) void persist(draft.current);
            else void start(false, recovery);
          }}>
          <span key={capturing ? 'capture' : phase} className="quick-mobile-symbol" aria-hidden="true">
            {capturing ? <Pause size={29} weight="fill"/>
              : phase === 'saving' ? <Stop size={25} weight="fill"/>
              : <Microphone size={31} weight="fill"/>}
          </span>
        </button>
      </div>
      <div className="quick-mobile-paused-actions" inert={!paused}>
        <button ref={resumeControl} type="button" className="quick-mobile-action" aria-label="继续录音" disabled={!paused}
          onClick={event => {
            moveControlFocus.current = event.detail === 0;
            setCapturePaused.current?.(false);
          }}>
          <span className="quick-mobile-action-icon"><Play size={24} weight="fill" aria-hidden="true"/></span>
          <span>继续</span>
        </button>
        <button type="button" className="quick-mobile-action quick-mobile-action-end" aria-label="结束录音" disabled={!paused}
          onClick={() => finishCapture.current?.()}>
          <span className="quick-mobile-action-icon"><Stop size={23} weight="fill" aria-hidden="true"/></span>
          <span>结束</span>
        </button>
      </div>
    </div>
    <div className="quick-mobile-details">
      {(capturing || phase === 'saving') && <div className="quick-mobile-clock">
        <time className="quick-mobile-time" aria-label={`录音用时 ${time}`}>{time}</time>
        {phase === 'recording' && <button type="button" className="button quick-mobile-mark" aria-label="标重点"
          aria-pressed={lastMark === elapsed} onClick={() => {
            if (currentMarks.current.includes(elapsed)) return;
            currentMarks.current = [...currentMarks.current, elapsed];
            setLastMark(elapsed);
          }}><BookmarkSimple size={17} weight={lastMark === elapsed ? 'fill' : 'regular'}/></button>}
      </div>}
      {phase === 'saving' && retryMeetingWrites.current &&
        <Button type="button" onClick={() => retryMeetingWrites.current?.()}>重试保存会议录音</Button>}
      {phase === 'idle' && !draft.current && recovery?.meeting && recovery.id === damaged &&
        <Button type="button" variant="ghost" onClick={() => {
          if (!confirmDeferral) { setConfirmDeferral(true); return; }
          setConfirmDeferral(false);
          deferring.current = recovery.id;
          dispatchEvent(new CustomEvent('lingji:native-microphone', { detail: 'system-audio-defer:' + meetingOwner.current + ':' + recovery.id }));
        }}>{confirmDeferral ? '保留文件，重启应用后再恢复' : '暂缓恢复这场会议'}</Button>}
      {canDetect && !checkingHandle && phase === 'idle' && !draft.current && !recovery && lockedSave === undefined &&
        <Button variant="ghost" aria-pressed={watching} onClick={() => watchMeeting(!watching)}>
          {watching ? '取消会议检测' : '自动记录下一场会议'}
        </Button>}
      <div className="quick-mobile-feedback">
        {error ? <p className="quick-mobile-issue" role="alert">{error}</p> : (capturing || phase === 'checking' || phase === 'saving' || (phase === 'idle' && (Boolean(recovery) || elapsed > 0))) && feedback && <p role="status" aria-live={phase === 'saving' && progress ? 'off' : 'polite'}>{feedback}</p>}
      </div>
    </div>
  </section>;
}
