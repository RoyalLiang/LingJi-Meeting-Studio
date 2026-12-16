import {useEffect, useState} from 'react';
import {messageOf} from '../api';
import {listMeetingWindows, type WindowChoice} from '../audio/meeting-window';
import {Button, Modal} from './ui';
import './MeetingWindowPicker.css';

export function MeetingWindowPicker({select,close}:{select:(key:string)=>void;close:()=>void}) {
  const [windows,setWindows]=useState<WindowChoice[]>([]);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    if(!attempt)return;
    let active=true;
    setLoading(true);setError('');setWindows([]);
    void listMeetingWindows().then(items=>{if(active)setWindows(items);})
      .catch(reason=>{if(active)setError(messageOf(reason));})
      .finally(()=>{if(active)setLoading(false);});
    return ()=>{active=false;};
  },[attempt]);
  return <Modal title="会议画面" onClose={close}>
    <p>只截取本次选中的窗口。截图可能发给纪要模型，请将会议单独开窗。</p>
    {error&&<p role="alert">{error}</p>}
    {windows.length>0&&<div className="meeting-window-choices" role="group" aria-label="可选窗口">
      {windows.map(item=><Button key={item.key} onClick={()=>select(item.key)}>
        <span title={item.title}>{item.title}</span>
      </Button>)}
    </div>}
    <div className="actions"><Button variant={attempt?'secondary':'primary'} disabled={loading} onClick={()=>setAttempt(value=>value+1)}>
      {loading?'正在查找窗口…':attempt?'刷新窗口':'选择会议窗口'}
    </Button></div>
  </Modal>;
}
