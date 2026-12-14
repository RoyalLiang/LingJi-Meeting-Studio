import type {MeetingScreenshot} from './model';

export async function loadMinutesScreenshots(recordId: string, through: number, signal?: AbortSignal, previous: MeetingScreenshot[] = []) {
  const {api} = await import('./api');
  const after=previous.length<through&&previous.every((frame,index)=>frame.revision===index+1)?previous.length:0;
  const {frames} = await api<{frames: MeetingScreenshot[]}>(`/records/${recordId}/screenshots?through=${through}&after=${after}`, 'GET', undefined, signal);
  // Older servers ignore after and return the complete prefix.
  return after && !frames.some(frame=>frame.revision<=after) ? [...previous,...frames] : frames;
}
