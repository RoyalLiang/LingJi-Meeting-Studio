import { useEffect, useRef, type ReactNode } from 'react';
import { CaretRight, CloudArrowDown, FileText, Folder, GearSix, House, MagnifyingGlass, Plus, SidebarSimple, Sparkle, User, UsersThree, X } from '@phosphor-icons/react';
import { timecode, type RecordListItem } from '../model';
import type { CopySummary } from '../sync/journal';
import { copyMeetingTime } from '../sync/meeting-time';
import type { WorkspaceDirectory } from '../workspace-model';
import { Brand } from './Brand';
import {ThemeToggle} from './ThemeToggle';
import { Select } from './Select';
import { SearchHighlights } from './SearchHighlights';
import { Button } from './ui';

export type WorkspacePage = 'overview' | 'meetings' | 'knowledge' | 'workspaces';
type Props = {
  directories: WorkspaceDirectory[]; scope: string; records: RecordListItem[]; syncedCopies?: CopySummary[]; openSyncedCopy?: (copy: CopySummary) => void; recordId: string;
  page: WorkspacePage; extensionOpen: boolean; settingsOpen: boolean; voiceOpen?:boolean; starting?:boolean; open: boolean; disabled: boolean; canRecord: boolean;
  name: string; account: string; version: ReactNode; tools?: ReactNode; notice?: ReactNode;
  openAccount?: () => void; accountOpen?: boolean; collapsed?: boolean; toggleCollapse?: () => void;
  chooseScope: (id: string) => void; navigate: (page: WorkspacePage) => void; selectRecord: (id: string) => void;
  prepare: () => void; quick: () => void; extensions: () => void; settings: () => void;
  voices: () => void; search: () => void; close: () => void;
};
export function AppSidebar(props: Props) {
  const ref=useRef<HTMLElement>(null);
  useEffect(()=>{
    if(!props.open)return;
    const sidebar=ref.current,opener=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const main=document.querySelector<HTMLElement>('main.workspace');if(main)main.inert=true;
    sidebar?.querySelector<HTMLElement>('.select-trigger')?.focus();
    const key=(event:KeyboardEvent)=>{
      if(document.querySelector('dialog[open], [role=listbox]:popover-open, [role=menu]:popover-open'))return;
      if(event.key==='Escape'){event.preventDefault();props.close();}
      if(event.key==='Tab'){
        const elements=[...sidebar?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not([type=hidden])')||[]].filter(e=>e.getClientRects().length);
        if(event.shiftKey&&document.activeElement===elements[0]){event.preventDefault();elements.at(-1)?.focus();}
        else if(!event.shiftKey&&document.activeElement===elements.at(-1)){event.preventDefault();elements[0]?.focus();}
      }
    };
    const resize=()=>{if(innerWidth>800)props.close();};
    addEventListener('resize',resize);document.addEventListener('keydown',key);
    return()=>{removeEventListener('resize',resize);document.removeEventListener('keydown',key);if(main)main.inert=false;if(opener?.isConnected)opener.focus({preventScroll:true});};
  },[props.open,props.close]);
  const localIds = new Set(props.records.flatMap(record => [record.id, record.syncParent]));
  const synced = props.syncedCopies?.filter(copy =>
    !copy.pending && !localIds.has(copy.sourceId) && !localIds.has(copy.id) &&
    (props.scope === 'all' || copy.workspace?.id === props.scope),
  ).slice(0, 4) ?? [];
  const recent = [
    ...props.records.slice(0, 8).map(record => ({ at: Date.parse(record.createdAt), record })),
    ...synced.map(copy => ({ at: copyMeetingTime(copy), copy })),
  ].sort((left, right) => right.at - left.at).slice(0, 8);
  const active=!props.recordId&&!props.extensionOpen&&!props.settingsOpen&&!props.accountOpen&&!props.voiceOpen;
  return <><aside ref={ref} id="project-sidebar" className={`sidebar v10-sidebar liquid-material liquid-rail ${props.open?'is-open':''}`} aria-label="项目与会议导航">
    <div className="sidebar-head"><div className="macos-drag-strip" data-tauri-drag-region aria-hidden="true"/><div className="rail-brand"><div className="rail-identity"><Brand/></div><div className="rail-top-actions"><Button variant="ghost" aria-label="快速搜索" disabled={props.disabled} onClick={props.search}><MagnifyingGlass size={17}/></Button><Button variant="ghost" aria-label="提前准备会议" disabled={props.disabled} onClick={props.prepare}><Plus size={17}/></Button><Button variant="ghost" aria-label="设置与诊断" aria-current={props.settingsOpen?'page':undefined} onClick={props.settings}><GearSix size={17}/></Button><ThemeToggle/>{props.toggleCollapse&&<Button variant="ghost" className="sidebar-collapse-toggle" aria-label={props.collapsed?'展开项目导航':'折叠项目导航'} aria-controls="project-sidebar" aria-expanded={!props.collapsed} onClick={props.toggleCollapse}><SidebarSimple size={17}/></Button>}<Button variant="ghost" className="sidebar-close" aria-label="关闭项目导航" onClick={props.close}><X size={18}/></Button></div></div>
      <div className="workspace-picker-card"><Select label="选择工作空间" glass value={props.scope} onChange={value=>value==='manage'?props.navigate('workspaces'):props.chooseScope(value)} disabled={props.disabled} options={[{value:'all',label:'所有会议'},...props.directories.map(w=>({value:w.id,label:w.name})),{value:'manage',label:'管理工作空间'}]} compact singleLine triggerContent={<><span className="workspace-picker-glyph" aria-hidden="true"><Folder size={16}/></span><span className="workspace-picker-name">{props.scope==='all'?'所有会议':props.directories.find(w=>w.id===props.scope)?.name||'工作空间'}</span></>}/></div>
      <Button className="new-record" onClick={props.quick} disabled={props.disabled||!props.canRecord} aria-busy={props.starting||undefined}><span className="studio-record-dot" aria-hidden="true"/>{props.starting?'正在接入声音…':'快速记录'}</Button>
    </div>
    <nav className="project-navigation sidebar-projects" aria-label="当前项目">
      <Button variant="ghost" aria-current={active&&props.page==='overview'?'page':undefined} disabled={props.disabled} onClick={()=>props.navigate('overview')}><House size={17}/>项目概览</Button>
      <Button variant="ghost" aria-current={!props.voiceOpen&&!props.extensionOpen&&!props.settingsOpen&&!props.accountOpen&&(props.recordId||active&&props.page==='meetings')?'page':undefined} disabled={props.disabled} onClick={()=>props.navigate('meetings')}><FileText size={17}/>会议记录<span className="rail-count" title="当前已载入的会议">{props.records.length}</span></Button>
      <Button variant="ghost" aria-current={!props.voiceOpen&&props.extensionOpen&&!props.settingsOpen&&!props.accountOpen?'page':undefined} disabled={props.disabled} onClick={props.extensions}><Sparkle size={17}/>扩展与助手</Button>
      <Button variant="ghost" aria-current={props.voiceOpen?'page':undefined} onClick={props.voices}><UsersThree size={17}/>声纹库</Button>
    </nav><div className="rail-section-label recent-heading"><span>最近讨论</span><Button variant="ghost" disabled={props.disabled} onClick={()=>props.navigate('meetings')}>全部</Button></div>
    <div className="sidebar-scroll"><nav className="record-list" aria-label="会议记录">
      {recent.map(item => {
        if ('copy' in item) return <button key={item.copy.id} className="record-row" disabled={props.disabled} title={item.copy.title} onClick={()=>props.openSyncedCopy?.(item.copy)}>
          <span className="record-icon"><CloudArrowDown size={16}/></span><span><b>{item.copy.title}</b>
            <small>{new Date(item.at).toLocaleDateString('zh-CN',{month:'short',day:'numeric'})}{' · '}<span className="record-duration-pill">已同步</span></small>
          </span>
        </button>;
        const r = item.record;
        const selected = r.id === props.recordId && !props.extensionOpen && !props.settingsOpen;
        return <button key={r.id} className={`record-row ${selected ? 'selected' : ''}`} aria-current={selected ? 'page' : undefined}
          title={r.title} disabled={props.disabled && r.id !== props.recordId} onClick={() => props.selectRecord(r.id)}>
          <span className="studio-recent-dot" data-tone={Math.max(0,props.directories.findIndex(directory=>directory.id===r.workspaceId))%3} aria-hidden="true"/>
          <span><b><SearchHighlights text={r.title} ranges={r.search?.titleHighlights}/></b>
            <small>{new Date(item.at).toLocaleDateString('zh-CN',{month:'short',day:'numeric'})}{' · '}<span className="record-duration-pill">{r.capture === 'recording' ? (r.syncRecording ? '同步中' : '录音中') : timecode(r.seconds*1000)}</span></small>
          </span>
        </button>;
      })}
      {!recent.length && <p className="rail-empty">这个范围还没有会议。</p>}
    </nav>
    </div><footer className={`rail-footer${props.notice ? ' has-notice' : ''}`}>{props.openAccount ? (
      <button type="button" className="account sidebar-account" aria-label={props.account ? '打开个人中心' : '打开本地空间'} aria-current={props.accountOpen ? 'page' : undefined} onClick={props.openAccount}>
        <span className="avatar" aria-hidden="true">{props.name ? props.name.slice(0,1).toUpperCase() : <User size={15}/>}</span>
        <span><b>{props.account ? (props.name !== props.account && props.name ? props.name : '个人中心') : '本地空间'}</b>{props.account&&<small title={props.account}>{props.account}</small>}</span>
        <CaretRight size={14} aria-hidden="true"/>
      </button>
    ) : <div className="account"><span className="avatar">{props.name.slice(0,1)}</span><span><b>{props.name}</b><small title={props.account}>{props.account}</small></span></div>}<div className="rail-system-tools"><div className="rail-version">{props.version}</div>{props.tools}</div>{props.notice}</footer>
  </aside>{props.open&&<button className="sidebar-backdrop" aria-label="关闭项目导航" tabIndex={-1} onClick={props.close}/>}</>;
}
