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

export function MeetingAutomation({extensions,footerTarget,tasksTarget}:{extensions:InstalledExtension[];footerTarget?:HTMLElement|null;tasksTarget?:HTMLElement|null}){const [target,setTarget]=useState(()=>{try{const open=sessionStorage.getItem('lingji:git-open-config')==='1';if(open)sessionStorage.removeItem('lingji:git-open-config');return open?'git':'feishu';}catch{return 'feishu';}});useEffect(()=>{const open=()=>{setTarget('git');try{sessionStorage.removeItem('lingji:git-open-config');}catch{/* Optional navigation hint. */}};window.addEventListener('lingji:git-configure',open);return()=>window.removeEventListener('lingji:git-configure',open);},[]);return <><GlassNavigation className="automation-targets" label="自动化目标" tabs={automationTargets} value={target} change={setTarget}/>{target==='feishu'?<FeishuAutomation actionsTarget={footerTarget} tasksTarget={tasksTarget}/>:<GitAutomation extensions={extensions} footerTarget={footerTarget} tasksTarget={tasksTarget}/>}</>;}
