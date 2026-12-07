import {useEffect,useState} from 'react';
import {GitBranch,CloudArrowUp} from '@phosphor-icons/react';
import {GlassNavigation} from './AccountNavigation';
import {FeishuAutomation} from './FeishuAutomation';
import {GitAutomation} from './GitAutomation';
import type {InstalledExtension} from './RemoteExtensions';
const automationTargets = [
  {id: 'feishu', label: '飞书云文档', Icon: CloudArrowUp},
  {id: 'git', label: 'Git 项目同步', Icon: GitBranch},
] as const;

export function MeetingAutomation({extensions,footerTarget,tasksTarget,active=true}:{extensions:InstalledExtension[];footerTarget?:HTMLElement|null;tasksTarget?:HTMLElement|null;active?:boolean}){
  const [target,setTarget]=useState<'feishu'|'git'>(()=>{try{const open=sessionStorage.getItem('lingji:git-open-config')==='1';if(open)sessionStorage.removeItem('lingji:git-open-config');return open?'git':'feishu';}catch{return 'feishu';}});
  const [visited,setVisited]=useState<{feishu:boolean;git:boolean}>(()=>({feishu:target==='feishu',git:target==='git'}));
  const selectTarget=(next:'feishu'|'git')=>{setTarget(next);setVisited(current=>current[next]?current:{...current,[next]:true});};
  useEffect(()=>{const open=()=>{selectTarget('git');try{sessionStorage.removeItem('lingji:git-open-config');}catch{/* Optional navigation hint. */}};window.addEventListener('lingji:git-configure',open);return()=>window.removeEventListener('lingji:git-configure',open);},[]);
  return <>
    <GlassNavigation className="automation-targets" label="自动化目标" tabs={automationTargets} value={target} change={selectTarget}/>
    <div className="automation-panel" hidden={target!=='feishu'}>{visited.feishu&&<FeishuAutomation active={active&&target==='feishu'} actionsTarget={target==='feishu'?footerTarget:null} tasksTarget={target==='feishu'?tasksTarget:null}/>}</div>
    <div className="automation-panel" hidden={target!=='git'}>{visited.git&&<GitAutomation active={active&&target==='git'} extensions={extensions} footerTarget={target==='git'?footerTarget:null} tasksTarget={target==='git'?tasksTarget:null}/>}</div>
  </>;
}
