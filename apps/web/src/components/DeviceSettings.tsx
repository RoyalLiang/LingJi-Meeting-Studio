import {PlaybackSourceSettings} from './PlaybackSourceSettings';
import {FeedbackNotice} from './FeedbackNotice';
import { useCallback, useEffect, useState } from 'react';
import { inputDevices, preferredDevice, setPreferredDevice, type InputDevice } from '../audio/devices';
import { messageOf } from '../api';
import { Select } from './Select';
import { MicrophoneTest } from './MicrophoneTest';
export function DeviceSettings({ disabled = false, compact = false }: { disabled?: boolean; compact?: boolean }) {
  const [devices, setDevices] = useState<InputDevice[]>([]), [selected, setSelected] = useState(preferredDevice), [error, setError] = useState('');
  const refresh = useCallback(async () => { try { setDevices(await inputDevices()); } catch (e) { setError(messageOf(e)); } }, []);
  useEffect(() => { void refresh(); navigator.mediaDevices?.addEventListener('devicechange', refresh); return () => navigator.mediaDevices?.removeEventListener('devicechange', refresh); }, [refresh]);
  const missing = selected !== 'default' && !devices.some(d => d.id === selected);
  const control=<Select label="录音麦克风" disabled={disabled} value={missing ? 'default' : selected} onChange={id => { setPreferredDevice(id); setSelected(id); }} options={[{value:'default',label:'自动'},...devices.map(d => ({value:d.id,label:d.label}))]}/>;
  return <div className={compact ? 'device-compact' : 'provider-module device-settings'}>{compact?control:<>
    <div className="provider-module-copy"><h3>音频设置</h3></div>
    <div className="provider-module-fields">
      <div className="device-microphone-row"><label><span className="settings-field-label">录音麦克风</span>{control}</label><MicrophoneTest disabled={disabled} refresh={refresh}/></div>
      <PlaybackSourceSettings disabled={disabled}/>
      {error&&<FeedbackNotice key={error} message={error} error/>}
    </div>
  </>}{compact&&error&&<FeedbackNotice key={error} message={error} error/>}</div>;
}
