import { memo, useEffect, useRef, useState, type RefObject, type PointerEvent as ReactPointerEvent } from 'react';
import { Play, Pause, ArrowCounterClockwise, ArrowClockwise, ArrowsOutSimple, ArrowsInSimple, Gauge } from '@phosphor-icons/react';
import { Button } from './ui';
import { Select } from './Select';
import { Toast } from './Toast';
import { PlaybackTransport, PlaybackScrub, PlaybackClock } from '../audio/playback-transport';
import { api } from '../api';
import { mergeWaveforms, waveformProgress, waveformSeekTime, waveformTicks, type RecordingWaveform } from '../audio/playback-waveform';
import './AudioPlayer.css';

type Track = { id: string; src: string; label: string; startMs?: number };
export type DockControls = {
  title: string;
  seek?: { ms:number; play:boolean };
  expanded: boolean;
  toggleExpanded: () => void;
  reportTime: (ms:number) => void;
};
type Props = { dock?:DockControls; sources: Track[]; durationMs?: number; onError?: () => void };
const rates = [0.75, 1, 1.25, 1.5, 2];
const seekKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
function clock(value: number) {
  const seconds = Math.floor(Number.isFinite(value) ? Math.max(0, value) : 0);
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

const SavedWaveform=memo(function SavedWaveform({peaks,reveal,compact=false}:{peaks:number[];reveal:RefObject<HTMLSpanElement|null>;compact?:boolean}) {
  const count = compact ? 64 : 96;
  const pooled = peaks.length >= count ? Array.from({ length: count }, (_, i) => {
    const start = Math.floor(i * peaks.length / count);
    const end = Math.max(start + 1, Math.floor((i + 1) * peaks.length / count));
    let max = 0;
    for (let j = start; j < end; j++) if (peaks[j] > max) max = peaks[j];
    return max;
  }) : peaks;
  const viewW = pooled.length * 6;
  const maxBar = compact ? 40 : 42;
  const path = pooled.map((peak, index) => {
    const height = Math.max(6, Math.pow(Math.max(0, Math.min(1, peak)), 0.72) * maxBar);
    return `M${index * 6 + 3} ${((48 - height) / 2).toFixed(2)}v${height.toFixed(2)}`;
  }).join('');
  const bars = <path d={path} fill="none" stroke="currentColor" strokeWidth={compact ? '3.2' : '3.4'} strokeLinecap="round"/>;
  return <><svg className="player-waveform" viewBox={`0 0 ${viewW} 48`} preserveAspectRatio="none" aria-hidden="true">{bars}</svg><span className="player-wave-fill" ref={reveal}><span className="player-wave-reveal"><svg className="player-waveform player-waveform-played" viewBox={`0 0 ${viewW} 48`} preserveAspectRatio="none" aria-hidden="true">{bars}</svg></span></span></>;
});

const RateSelector=memo(function RateSelector({rate,change}:{rate:number;change:(value:string)=>void}){
  return (
    <div className="player-rate"><Select label={`播放速度，当前 ${rate} 倍`} triggerContent={<><Gauge size={17} aria-hidden="true"/><span className="player-rate-value">{rate}×</span></>} value={String(rate)} menuMinWidth={112}
      options={rates.map(value => ({ value: String(value), label: `${value}×` }))}
      onChange={change}/></div>
  );
});

export function AudioPlayer(props: Props) {
  return <PlaybackControls key={props.sources.map(source => source.src).join('|')} {...props}/>;
}

function PlaybackControls({ dock, sources, durationMs = 0, onError }: Props) {
  const audio = useRef<(HTMLAudioElement | null)[]>([]), operation = useRef(0);
  const [transport] = useState(() => new PlaybackTransport(() => audio.current.filter((media): media is HTMLAudioElement => Boolean(media)), durationMs / 1000,
    media => (sources[audio.current.findIndex(element => element === media)]?.startMs || 0) / 1000));
  const [playing, setPlaying] = useState(false), [starting, setStarting] = useState(false), [error, setError] = useState('');
  const [time, setTime] = useState(0), [duration, setDuration] = useState(durationMs / 1000), [rate, setRate] = useState(1);
  const [peaks, setPeaks] = useState<number[]>([]), [waveState, setWaveState] = useState('loading');
  const reveal=useRef<HTMLSpanElement>(null), cursor=useRef<HTMLSpanElement>(null), positionLabel=useRef<HTMLSpanElement>(null), dockTimeLabel=useRef<HTMLElement>(null), advancing=useRef(false);
  const [progressing,setProgressing]=useState(false), [scrubbing,setScrubbing]=useState(false);
  const [progressClock]=useState(()=>new PlaybackClock());
  const nowMs = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
  const computeProgress = typeof waveformProgress === 'function'
    ? waveformProgress
    : (value: number, total: number) => (Number.isFinite(value) && Number.isFinite(total) && total > 0 ? Math.max(0, Math.min(100, (value / total) * 100)) : 0);
  function paint(position=progressClock.read(transport.time,nowMs(),advancing.current&&transport.playing,transport.leader?.playbackRate || 1)) {
    const length=transport.duration;
    const percent=computeProgress(position, length);
    const progress = percent.toFixed(4);
    const remaining = (100 - percent).toFixed(4);
    const mask = reveal.current;
    if (mask && mask.dataset.progress !== progress) {
      mask.dataset.progress = progress;
      mask.style.clipPath = `inset(0 ${remaining}% 0 0)`;
    }
    if (cursor.current) {
      cursor.current.style.transform = `translate3d(clamp(0px,calc(${progress}% - 1px),calc(100% - 2px)),0,0)`;
    }
    const label = positionLabel.current?.firstElementChild, timeText = clock(position);
    if (label && label.textContent !== timeText) label.textContent = timeText;
    if (positionLabel.current) {
      positionLabel.current.style.transform = `translate3d(clamp(0px,calc(${progress}% - 30px),calc(100% - 60px)),0,0)`;
    }
    if (dockTimeLabel.current) {
      const dockText = `${timeText} / ${clock(length)}`;
      if (dockTimeLabel.current.textContent !== dockText) dockTimeLabel.current.textContent = dockText;
    }
  }
  const [changeRate]=useState(()=>(next:string)=>{const value=Number(next);transport.setRate(value);setRate(value);paint();});
  const drag = useRef<{input:HTMLInputElement; left:number; width:number} | null>(null);
  const [scrub] = useState(() => new PlaybackScrub(transport, position=>{
    progressClock.reset(position,nowMs());
    paint(position);
    const input = drag.current?.input;
    if (input) {
      input.value = String(position);
      input.setAttribute?.('aria-valuetext', `${clock(position)}，共 ${clock(transport.duration)}`);
    } else setTime(position);
  }));

  useEffect(() => () => { operation.current++; scrub.finish(false, false); transport.pause(); }, [transport, scrub]);

  const sourceUrls = JSON.stringify(sources.map(source => source.src));
  useEffect(() => {
    const abort = new AbortController();
    void Promise.all((JSON.parse(sourceUrls) as string[]).map(src => api<RecordingWaveform>(`${src.replace(/^\/api/, '')}${src.includes('?')?'&':'?'}waveform=1`, 'GET', undefined, abort.signal)))
      .then(tracks => { if (!abort.signal.aborted) { setPeaks(mergeWaveforms(tracks)); setWaveState('ready'); } })
      .catch(() => { if (!abort.signal.aborted) setWaveState('error'); });
    return () => abort.abort();
  }, [sourceUrls]);
  useEffect(()=>{paint();},[peaks]);

  const sync = () => {
    transport.syncLevels();
    setPlaying(transport.playing);
    setDuration(transport.duration);
    if (!scrub.active) { setTime(transport.playing ? Math.floor(transport.time) : transport.time); paint(); }
  };
  useEffect(() => {
    if (!playing || !progressing) return;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cadence=reduced?150:1000/30;
    let frame = 0, lastPaint = 0;
    const update = (now: number) => {
      if (!scrub.active && now-lastPaint>=cadence-1) {
        lastPaint = now;
        paint();
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [playing, progressing, transport, scrub]);
  const mediaState=(media:HTMLAudioElement, progressing:boolean, seek=false)=>{
    progressing=progressing && !media.paused && !media.ended && media.readyState>=media.HAVE_FUTURE_DATA;
    if(media===transport.leader){advancing.current=progressing;setProgressing(progressing);if(seek)progressClock.reset(transport.time,nowMs());}
    sync();
  };
  const run = async (action: () => Promise<unknown>) => {
    const current = ++operation.current;
    setStarting(true);
    try {
      await action();
      if (current === operation.current) { sync(); setError(''); }
    } catch {
      if (current === operation.current) { sync(); setError('播放未成功，请检查网络后重试。'); }
    } finally { if (current === operation.current) setStarting(false); }
  };
  const play = () => run(async () => {
    if (transport.duration && transport.time >= transport.duration) transport.seek(0);
    await transport.play();
  });
  const pause = () => { operation.current++; transport.pause(); setStarting(false); sync(); };
  const beginScrub = () => { operation.current++; setStarting(false); scrub.begin(); setScrubbing(scrub.active); sync(); };
  const finishScrub = (commit = true) => {
    drag.current = null;
    const resume=scrub.finish(commit);
    setScrubbing(false);
    if (resume) void run(() => transport.play());
    else sync();
  };
  const previewPointer = (event: ReactPointerEvent<HTMLInputElement>) => {
    const bounds = drag.current;
    if (bounds) scrub.move(waveformSeekTime(event.clientX, bounds.left, bounds.width, duration));
  };

  const request=dock?.seek;
  useEffect(()=>{
    if(!request)return;
    transport.seek(request.ms/1000);
    progressClock.reset(transport.time,nowMs());
    if(request.play&&!transport.playing)void run(()=>transport.play());
    else sync();
  },[request,transport]);
  useEffect(()=>{dock?.reportTime(time*1000);},[dock?.reportTime,time]);

  return <div className="audio-player" data-dock={dock?dock.expanded?'expanded':'compact':undefined} data-playing={playing || starting} data-animating={playing && progressing || scrubbing} role="group" aria-label="原音播放">
    {sources.map((source, index) => <audio key={source.id} ref={element => { audio.current[index] = element; }}
      preload="none" src={source.src} aria-label={source.label}
      onLoadedMetadata={() => { sync(); setError(''); }} onDurationChange={sync}
      onTimeUpdate={event => {
        const media = event.currentTarget;
        if (media === transport.leader && transport.playing && !media.paused && !media.ended && media.readyState >= media.HAVE_FUTURE_DATA && !advancing.current) {
          advancing.current = true;
          setProgressing(true);
        }
        sync();
      }} onPlay={event=>mediaState(event.currentTarget,false)} onPlaying={event=>mediaState(event.currentTarget,true)}
      onWaiting={event=>mediaState(event.currentTarget,false)} onSeeking={event=>mediaState(event.currentTarget,false,true)}
      onSeeked={event=>mediaState(event.currentTarget,transport.playing,true)} onPause={event=>mediaState(event.currentTarget,false)} onEnded={event=>mediaState(event.currentTarget,false,true)}
      onError={() => { pause(); onError?.(); setError('原音加载失败，请检查网络与留存状态后重试。'); }}/>) }
    <div className="player-timeline">
      <div className="player-wave-track" data-waveform-state={waveState}>
        {peaks.length > 0 ? <SavedWaveform peaks={peaks} reveal={reveal} compact={Boolean(dock && !dock.expanded)}/> : <span className="player-wave-status" role="status">{waveState === 'error' ? '波形暂不可用，仍可定位播放' : '正在读取录音波形…'}</span>}
        <span className="player-wave-progress" aria-hidden="true"><span className="player-wave-cursor" ref={cursor}/></span>
        <span className="player-wave-position" ref={positionLabel} aria-hidden="true"><span>00:00</span></span>
    <input className="player-seek" type="range" min={0} max={duration || 1} step="any" value={drag.current ? Number(drag.current.input.value) : Math.min(time, duration || 0)} disabled={!duration}
      aria-label="录音进度" aria-valuetext={duration ? `${clock(time)}，共 ${clock(duration)}` : '正在读取录音时长'}
      onPointerDown={event => { if (!event.isPrimary || event.button !== 0) return; event.preventDefault(); event.currentTarget.focus({preventScroll:true}); event.currentTarget.setPointerCapture(event.pointerId);
        const {left, width} = event.currentTarget.getBoundingClientRect();
        drag.current = {input:event.currentTarget,left,width};
        beginScrub(); previewPointer(event); }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) previewPointer(event); }}
      onChange={event => { const immediate = !scrub.active; if (immediate) beginScrub(); scrub.move(Number(event.currentTarget.value)); if (immediate) finishScrub(); }}
      onPointerUp={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; previewPointer(event); finishScrub(); event.currentTarget.releasePointerCapture(event.pointerId); }} onPointerCancel={() => finishScrub(false)} onLostPointerCapture={() => finishScrub(false)}
      onKeyDown={event => { if (seekKeys.has(event.key)) beginScrub(); else if (event.key === 'Escape') { event.preventDefault(); finishScrub(false); } }}
      onKeyUp={event => { if (seekKeys.has(event.key)) finishScrub(); }} onBlur={() => finishScrub()}/>
      </div>
      <div className="player-wave-ticks" aria-hidden="true">{waveformTicks(duration).map((tick, index) => <span key={index}>{clock(tick)}</span>)}</div>
    </div>
    {dock&&<div className="studio-player-readout"><strong title={dock.title}>{dock.title}</strong><small ref={dockTimeLabel}>{clock(time)} / {clock(duration)}</small></div>}
    <div className="player-bottomline">
    <div className="player-buttons">
      <Button className="player-control player-jump" disabled={!duration} aria-label="后退 15 秒" title="后退 15 秒" onClick={() => void run(() => transport.skip(-15))}>
        <ArrowCounterClockwise size={25} aria-hidden="true"/><span aria-hidden="true">15</span>
      </Button>
      <Button className="player-control player-toggle" aria-label={playing || starting ? '暂停原音' : '播放原音'} title={playing || starting ? '暂停原音' : '播放原音'} aria-busy={starting}
        onClick={() => { if (playing || starting) pause(); else void play(); }}>
        {playing || starting ? <Pause size={18} weight="fill" aria-hidden="true"/> : <Play size={18} weight="fill" aria-hidden="true"/>}
      </Button>
      <Button className="player-control player-jump" disabled={!duration} aria-label="快进 15 秒" title="快进 15 秒" onClick={() => void run(() => transport.skip(15))}>
        <ArrowClockwise size={25} aria-hidden="true"/><span aria-hidden="true">15</span>
      </Button>
    </div>
    <RateSelector rate={rate} change={changeRate}/>
      {dock&&<Button className="player-control studio-player-expand" aria-label={dock.expanded?'收起沉浸回听':'沉浸回听'} aria-expanded={dock.expanded} onClick={dock.toggleExpanded}>{dock.expanded?<ArrowsInSimple size={17}/>:<ArrowsOutSimple size={17}/>}</Button>}
    </div>
    {error && <Toast message={error} error dismiss={() => setError('')} action={{ label: '重试播放', run: () => void play(), disabled: starting }}/>}
  </div>;
}
