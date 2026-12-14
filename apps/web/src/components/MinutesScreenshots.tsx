import './MinutesScreenshots.css';
import {useEffect,useRef,useState} from 'react';
import {loadMinutesScreenshots} from '../meeting-screenshot-client';
import type {MeetingScreenshot} from '../model';
import {timecode} from '../model';

const noFrames: MeetingScreenshot[] = [];
export function useMinutesScreenshots(recordId: string, through?: number) {
  const key = through ? `${recordId}:${through}` : '';
  const last=useRef<{recordId:string;frames:MeetingScreenshot[]}|null>(null);
  const [result,setResult] = useState<{key:string; frames:MeetingScreenshot[]; unavailable:boolean}>();
  useEffect(() => {
    if (!through) { last.current=null; setResult(undefined); return; }
    const controller = new AbortController();
    const previous = last.current?.recordId === recordId ? last.current.frames : noFrames;
    const complete = (frames: MeetingScreenshot[]) =>
      frames.length === through && frames.every((frame, index) => frame.revision === index + 1);
    loadMinutesScreenshots(recordId, through, controller.signal, previous).then(async frames => {
      if (controller.signal.aborted) return;
      // A missing or duplicated revision must never place the wrong image in meeting notes.
      if (!complete(frames) && previous.length && previous.length < through) {
        frames = await loadMinutesScreenshots(recordId, through, controller.signal);
      }
      if (controller.signal.aborted) return;
      const valid = complete(frames);
      last.current = valid ? {recordId, frames} : null;
      setResult({key, frames: valid ? frames : noFrames, unavailable: !valid});
    }).catch(() => {
      if (!controller.signal.aborted) { last.current=null;setResult({key,frames:noFrames,unavailable:true}); }
    });
    return () => controller.abort();
  },[key,recordId,through]);
  return result?.key===key ? result : {frames:noFrames,unavailable:false};
}

export function MinutesScreenshots({frames}: {frames:readonly MeetingScreenshot[]}) {
  if (!frames.length) return null;
  return <div className="minutes-screenshot-grid" aria-label="会议截图" role="group">
    {frames.map(frame => <figure key={frame.revision}>
      <img src={`data:image/jpeg;base64,${frame.jpeg}`} alt={`会议截图 ${timecode(frame.atMs)}`} loading="lazy"/>
      <figcaption>{timecode(frame.atMs)}</figcaption>
    </figure>)}
  </div>;
}
