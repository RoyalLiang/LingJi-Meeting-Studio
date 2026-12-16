import {invoke} from '@tauri-apps/api/core';
import type {MeetingTarget} from '../meeting-automation';

export type WindowScope = MeetingTarget['app'] | 'all' | 'browser';
export type WindowChoice = {key:string;title:string};
export const permissionHint = '请在系统设置的“隐私与安全性 → 屏幕与系统录音”中允许聆记，再重新打开聆记。';
const issues = {
  permission: permissionHint,
  missing: '等待会议窗口。可通过“会议画面”手动选择。',
  ambiguous: '发现多个会议窗口，请通过“会议画面”选择。',
  changed: '窗口已切换或关闭。返回原窗口后会重试，也可重新选择。',
  unavailable: '暂时无法截取会议窗口，请检查窗口和录屏权限。'
};
type Result = {issue?:keyof typeof issues;allowed?:boolean;windows?:WindowChoice[];key?:string;jpeg?:string};

export async function requestWindowPermission() {
  const result = await invoke<Result>('meeting_window',{action:'permission',scope:'all',key:''});
  if(!result.allowed)throw new Error(permissionHint);
}

export async function listMeetingWindows() {
  await requestWindowPermission();
  const result=await invoke<Result>('meeting_window',{action:'list',scope:'all',key:''});
  if(result.issue)throw new Error(issues[result.issue]);
  if(!result.windows?.length)throw new Error('请打开飞书、Chrome 或 Edge 的会议窗口，再重试。');
  return result.windows;
}

export async function readMeetingWindow(recordId:string,sessionId:string,scope:WindowScope,automatic:boolean,key:string) {
  const result=await invoke<Result>('meeting_window',{action:automatic?'auto':'manual',recordId,sessionId,scope,key});
  if(result.issue)return {issue:issues[result.issue],denied:result.issue==='permission'};
  if(!result.jpeg || !result.key || (key && key!==result.key))throw new Error(issues.changed);
  return {key:result.key,jpeg:result.jpeg};
}
