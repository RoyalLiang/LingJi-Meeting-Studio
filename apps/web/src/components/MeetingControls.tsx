import './MeetingControls.css';
import { Camera, Headphones, Microphone, MicrophoneSlash, Play, Plus, Record, Square, FileAudio } from '@phosphor-icons/react';
import type { RecordDetail } from '../model';
import type { CaptureSignal } from '../audio/signal';
import { Button } from './ui';
import { CaptureSignals } from './CaptureSignals';

const recordingTitle = '对话正在被记住';
const recordingCaption = <><span className="sr-only">{recordingTitle}</span><span className="capture-remembering" aria-hidden="true">{Array.from(recordingTitle).map((letter,index)=><span key={index} className="capture-remembering-letter" style={{animationDelay:`${index*80}ms`}}>{letter}</span>)}</span></>;

function meetingControlsState(record: RecordDetail) {
  const ended = record.capture === 'sealed' || record.capture === 'completed';
  const jobs = record.jobs || [];
  let job, latest;
  for (let i = jobs.length - 1; i >= 0; i--) {
    const current = jobs[i];
    if (current.status === 'cancelled') continue;
    latest ??= current;
    if (current.status === 'queued' || current.status === 'running') { job = current; break; }
  }
  const failed = ['failed','stale'].includes(latest?.status || '') && latest?.transcriptRevision===record.transcriptRevision && !(latest?.status==='stale' && record.minutes?.edited);
  const audioFailed = ended && record.transcription==='failed';
  const awaitingSummary = !audioFailed && record.autoMinutes?.enabled && Boolean(record.segments?.length) && !record.minutes?.edited && (!record.minutes || record.minutes.transcriptRevision!==record.transcriptRevision) && !failed;
  const finishing = ended && (Boolean(job) || (!audioFailed && (record.capture==='sealed' || record.pendingChunks > 0 || awaitingSummary)));
  const blocked = ended && (audioFailed || failed);
  return { ended, job, failed, audioFailed, finishing, blocked };
}

export function MeetingControls({ record, recording, busy, phase = 'idle', ready, signals, progress, start, quick, sources, microphone, finish, importAudio, cancelImport, screenshots }: {
  record: RecordDetail; recording: boolean; busy: boolean; phase?: 'idle' | 'starting' | 'stopping'; ready: boolean; signals: CaptureSignal[]; progress?: string;
  start: (kind: 'meeting' | 'microphone') => void; quick: () => void; sources: () => void;
  microphone: () => void; finish: () => void; importAudio: () => void; cancelImport?: () => void; screenshots?: {active:boolean;picking:boolean;toggle:()=>void};
}) {
  const paused = record.capture === 'paused';
  const repairing = paused && record.sources.some(s => s.watermark !== s.lastSequence);
  const microphoneOn = signals.some(signal => signal.kind === 'microphone');
  const { ended, job, failed, audioFailed, finishing, blocked } = meetingControlsState(record);
  const nodes = job?.progress?.total ? `（${job.progress.completed}/${job.progress.total} 个节点）` : '';
  const title = progress ? '正在导入音频' : recording ? recordingTitle : audioFailed ? '录音已结束，尾段转录待重试' : finishing ? '录音已结束，正在后台收尾' : ended && failed ? '录音已结束，纪要待重试' : ended ? '本场已收好' : paused ? '录音已暂停' : '准备录音';
  const summaryProgress = job?.status==='queued' ? '纪要与重点速览已排队。' : job?.progress?.stage==='synthesis' ? `正在汇总${job.scope==='live' ? '本轮纪要' : '会议终稿'}与重点速览${nodes}。` : `正在整理纪要与重点速览${nodes}。`;
  const description = repairing ? '音频补传完成后即可继续。' : progress || (audioFailed ? job ? `尾段转录已暂停。${summaryProgress}请在转录提示中重试。` : '尾段转录已暂停，请在转录提示中重试。' : finishing ? record.pendingChunks > 0 ? `正在处理尾段转录（${record.pendingChunks} 个音频包），纪要与重点速览将继续更新。` : record.capture==='sealed' ? '正在补传并转录尾段音频。' : summaryProgress : ended && failed ? '整理未完成，已保存的转录和重点仍可查看。' : record.pendingChunks > 0 ? '正在处理音频…' : recording ? '正在聆听' : '');
  const remembering=recording&&!progress;
  const quietStatus=remembering&&!repairing&&!ended;
  return <section className={`meeting-controls glass${finishing ? ' is-processing' : ''}${blocked ? ' is-blocked' : ''}`} aria-label="会议录音控制">
    <div className="meeting-controls-main">
      <div className="capture-status"><span className={`record-indicator ${recording ? 'on' : ''}`}><Record size={22} weight="fill"/></span><div><b>{remembering?recordingCaption:title}</b>{description && <small className={quietStatus?'sr-only':undefined} role="status" title={record.pendingChunks > 0 ? `${record.pendingChunks} 个音频包${audioFailed ? '等待重试' : '正在处理'}` : undefined}>{description}</small>}</div></div>
      {recording && <div className="meeting-source-strip"><CaptureSignals signals={signals}/></div>}
      <div className="capture-controls">{cancelImport && <Button variant="ghost" onClick={cancelImport}>停止导入</Button>}
        {phase === 'stopping' ? <Button disabled aria-live="polite"><Square size={16} weight="fill"/>正在收尾…</Button> : recording ? <><Button disabled={busy} variant="ghost" aria-label="音频来源" title="音频来源" onClick={sources}><Headphones size={17}/><span className="capture-action-label">音频来源</span></Button>{screenshots&&<Button disabled={busy||screenshots.picking} variant="ghost" aria-pressed={screenshots.active} aria-label={screenshots.active?'停止截屏':'会议画面'} onClick={screenshots.toggle}><Camera size={17}/><span className="capture-action-label">{screenshots.active?'停止截屏':'会议画面'}</span></Button>}<Button disabled={busy} aria-pressed={microphoneOn} aria-label={microphoneOn ? '关闭麦克风' : '开启麦克风'} title={microphoneOn ? '关闭麦克风' : '开启麦克风'} onClick={microphone}>{microphoneOn ? <MicrophoneSlash size={17}/> : <Microphone size={17}/>}<span className="capture-action-label">{microphoneOn ? '关闭麦克风' : '开启麦克风'}</span></Button><Button aria-label="暂停或结束会议" title="暂停 / 结束" disabled={busy} onClick={finish}><Square size={16} weight="fill"/><span className="capture-finish-label">暂停 / 结束</span></Button></> : ended ? <Button variant="primary" disabled={busy || !ready} onClick={quick}><Plus size={17}/>开启新会议</Button> : <>
          <Button variant="primary" disabled={busy || !ready || repairing} onClick={() => start('meeting')}>{paused ? <Play size={17} weight="fill"/> : <Headphones size={17}/>}<span>{phase === 'starting' ? '正在接入声音…' : paused ? '继续本场会议' : '开始聆记'}</span></Button>
          {paused ? <Button disabled={busy} onClick={finish}><Square size={16}/>结束本场</Button> : <><Button variant="ghost" disabled={busy || !ready} onClick={() => start('microphone')}><Microphone size={17}/>仅麦克风</Button><Button variant="ghost" disabled={busy} onClick={importAudio}><FileAudio size={17}/>导入</Button></>}
        </>}
      </div>
    </div>
  </section>;
}
MeetingControls.meetingControlsState = meetingControlsState;
