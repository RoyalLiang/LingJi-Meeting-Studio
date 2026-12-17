import {useCallback, useEffect, useRef, useState} from 'react';
import {api, messageOf} from '../api';
import {meetingWindowClosed, readMeetingWindow, waitForMeetingSample, type WindowScope} from './meeting-window';

function meaningfullyChanged(previous: Uint8ClampedArray | undefined, next: Uint8ClampedArray) {
  if (!previous) return true;
  let difference = 0, changed = 0;
  for (let i = 0; i < next.length; i += 4) {
    const delta = Math.max(Math.abs(previous[i] - next[i]), Math.abs(previous[i+1] - next[i+1]), Math.abs(previous[i+2] - next[i+2]));
    difference += delta;
    if(delta>=28)changed++;
  }
  // A changed chart or paragraph can occupy only a small part of a slide.
  return difference / (next.length / 4) >= 6 || changed >= next.length / 4 * 0.04;
}

async function encodeScreenshot(canvas:HTMLCanvasElement) {
  const encode=(quality:number)=>new Promise<Blob>((resolve,reject)=>{
    canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('当前画面无法编码。')),'image/jpeg',quality);
  });
  let blob=await encode(0.72);
  if(blob.size>245760)blob=await encode(0.45);
  if(blob.size>245760)return null;
  const reader=new FileReader();
  return new Promise<string>((resolve,reject)=>{
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function useMeetingScreenshots(recordId: string | undefined, sessionId: string | undefined, enabled: boolean, native=false, autoScope?:WindowScope, linked=false) {
  const [active, setActive] = useState(false), [picking, setPicking] = useState(false), [issue, setIssue] = useState('');
  const generation = useRef(0), stream = useRef<MediaStream | null>(null), interval = useRef<number | undefined>(undefined);
  const pending = useRef<Promise<void> | undefined>(undefined);
  const stoppedSession=useRef<string|undefined>(undefined);
  const [closed,setClosed]=useState<{session:string;at:number}>();
  const player = useRef<HTMLVideoElement | null>(null);
  const upload = useRef<AbortController | null>(null);
  const stopTrack = useCallback(() => {
    generation.current++;
    window.clearInterval(interval.current);
    upload.current?.abort();
    upload.current=null;
    if(player.current){player.current.pause();player.current.srcObject=null;player.current=null;}
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
  }, []);
  useEffect(() => {
    stopTrack();
    setClosed(undefined);
    setActive(false);
    setPicking(false);
    setIssue('');
    if(enabled && native && autoScope && recordId && sessionId && stoppedSession.current!==sessionId)startNative(autoScope);
    return stopTrack;
  }, [recordId, sessionId, enabled, stopTrack, native, autoScope, linked]);

  async function stop() {
    stoppedSession.current=sessionId;
    stopTrack();
    setClosed(undefined);
    setActive(false);
    setPicking(false);
    setIssue('');
    await pending.current;
  }

  async function saveFrame(jpeg:string,surface:'browser'|'window',keepPresence=false) {
    const controller=upload.current=new AbortController();
    const timeout=window.setTimeout(()=>controller.abort(),6000);
    const saved = await api<{full:boolean;accepted?:boolean}>(`/records/${recordId}/screenshots`, 'POST', {sessionId, surface, jpeg, consent:true}, controller.signal)
      .finally(()=>{window.clearTimeout(timeout);if(upload.current===controller)upload.current=null;});
    if (saved.full && !controller.signal.aborted) {
      stoppedSession.current=sessionId;
      if(!keepPresence)stopTrack();
      setActive(false);
      setIssue('已保存 24 张会议截图。');
    }
    return saved;
  }

  function startNative(scope:WindowScope,selectedKey='') {
    if(!enabled || !native || !recordId || !sessionId)return;
    stopTrack();
    const current=generation.current;
    let key=selectedKey,savedAt=-Infinity,full=false;
    const keepPresence=linked && !selectedKey;
    let previous:Uint8ClampedArray|undefined;
    setClosed(undefined);
    setActive(true);
    setIssue('');
    const sample=async()=>{
      if(generation.current!==current)return;
      try{
        if(full || performance.now()-savedAt<15000){
          // A long meeting can reach its frame limit before it ends. Only
          // check window existence here, never request another image.
          if(keepPresence && key){
            const status=await meetingWindowClosed(recordId,sessionId,scope,key);
            if(generation.current!==current)return;
            setClosed(status.closed ? {session:sessionId,at:Date.now()} : undefined);
            if(status.denied){stopTrack();setActive(false);setIssue('录屏权限已关闭。');}
          }
          return;
        }
        const frame=await readMeetingWindow(recordId,sessionId,scope,!selectedKey,key);
        if(generation.current!==current)return;
        setClosed(frame.closed ? {session:sessionId,at:Date.now()} : undefined);
        if(frame.issue!==undefined){
          if(frame.denied){stopTrack();setActive(false);}
          setIssue(frame.issue);
          return;
        }
        key=frame.key;
        const next=frame.thumbnail;
        if(!meaningfullyChanged(previous,next)){setIssue('');return;}
        const saved=await saveFrame(frame.jpeg,'window',keepPresence);
        if(generation.current!==current)return;
        full=saved.full;
        if(full || saved.accepted===false)return;
        previous=next;savedAt=performance.now();
        setIssue('');
      }catch(error){
        if(generation.current===current){setClosed(undefined);setIssue(messageOf(error));}
      }
    };
    // The native call is a bounded one-shot. A late result must not delay
    // sealing audio or upload a frame into a different session.
    void (async()=>{
      while(generation.current===current){
        await sample();
        if(generation.current!==current)return;
        try{await waitForMeetingSample();}
        catch{
          // A transient IPC failure must not become a tight capture loop.
          await new Promise(resolve=>window.setTimeout(resolve,4500));
        }
      }
    })();
  }

  async function start() {
    if (!enabled || !recordId || !sessionId || active || picking || !navigator.mediaDevices?.getDisplayMedia) return;
    const current = ++generation.current;
    setPicking(true);
    setIssue('');
    try {
      const options = {video:{displaySurface:'window'}, audio:false, monitorTypeSurfaces:'exclude', surfaceSwitching:'exclude', selfBrowserSurface:'exclude'};
      const chosen = await navigator.mediaDevices.getDisplayMedia(options);
      if (generation.current !== current) {
        chosen.getTracks().forEach(track => track.stop());
        return;
      }
      stream.current = chosen;
      const track = chosen.getVideoTracks()[0];
      const surface = track?.getSettings().displaySurface;
      if (surface !== 'browser' && surface !== 'window') throw new Error('请选择飞书或 Chrome 会议窗口，或 Chrome 会议标签页。');
      const video = player.current = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = chosen;
      const thumbnail = document.createElement('canvas');
      thumbnail.width = 32;
      thumbnail.height = 18;
      const miniature = thumbnail.getContext('2d', {willReadFrequently:true});
      const picture = document.createElement('canvas');
      const context = picture.getContext('2d');
      if (!context || !miniature) throw new Error('当前环境无法生成会议截图。');
      miniature.imageSmoothingQuality = 'high';
      track.addEventListener('ended', () => {
        if (generation.current === current) {
          void stop();
          setIssue('会议画面共享已结束。');
        }
      }, {once:true});
      await video.play();
      if (generation.current !== current) return;
      setActive(true);
      let previous: Uint8ClampedArray | undefined;
      let savedAt = -Infinity;
      const capture = async () => {
        if (generation.current !== current || video.readyState < 2 || !video.videoWidth ||
            track.readyState !== 'live' || track.muted || pending.current || performance.now() - savedAt < 15000) return;
        try {
          miniature.drawImage(video, 0, 0, thumbnail.width, thumbnail.height);
          const next = miniature.getImageData(0, 0, thumbnail.width, thumbnail.height).data;
          if (!meaningfullyChanged(previous, next)) return;
          const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
          const width=Math.max(1, Math.round(video.videoWidth * scale));
          const height=Math.max(1, Math.round(video.videoHeight * scale));
          if(picture.width!==width)picture.width=width;
          if(picture.height!==height)picture.height=height;
          context.drawImage(video, 0, 0, width, height);
          const jpeg=await encodeScreenshot(picture);
          if(generation.current!==current)return;
          if(jpeg===null){
            previous=next;
            setIssue('当前画面过大，画面变化后会再试。');
            return;
          }
          const saved = await saveFrame(jpeg,surface);
          if (generation.current !== current) return;
          if(saved.accepted===false&&!saved.full)return;
          previous = next;
          savedAt = performance.now();
          setIssue('');
        } catch (error) {
          if (generation.current === current) setIssue(messageOf(error));
        }
      };
      const sample = () => {
        if (pending.current) return;
        pending.current = capture().finally(() => { pending.current = undefined; });
      };
      interval.current = window.setInterval(sample, 4500);
      sample();
    } catch (error) {
      if (generation.current === current) {
        stopTrack();
        setActive(false);
        setIssue(error instanceof DOMException && ['NotAllowedError','AbortError'].includes(error.name) ? '未选择会议画面。' : messageOf(error));
      }
    } finally {
      if (generation.current === current || !stream.current) setPicking(false);
    }
  }

  const windowClosedAt=enabled && autoScope && closed && closed.session===sessionId ? closed.at : undefined;
  return {active, picking, issue, windowClosedAt, start, stop, selectWindow:(key:string)=>startNative('all',key), supported:native||typeof navigator.mediaDevices?.getDisplayMedia === 'function'};
}
