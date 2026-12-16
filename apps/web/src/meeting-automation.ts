export type MeetingTarget = {app:'chrome'|'edge'|'feishu';input:boolean;output:boolean};
export type MeetingActivity = {sampledAt:number;receivedAt?:number;active:boolean;startActive?:boolean;input?:boolean;output?:boolean;targets?:MeetingTarget[];error?:string};
export type MeetingReport = {id:string;recording:boolean;paused:boolean;busy:boolean;startBlocked?:boolean};
type Pending = {kind:'start'|'stop';since:number;due:number;recordId:string;app?:MeetingTarget['app']};
type Evidence = {inputAt?:number;outputAt?:number};

const START_MS=4000,STOP_MS=10000;

export function createMeetingAutomation() {
  let owned='',suppressed=false,quietAt:number|null=null,lastAt:number|null=null,pending:Pending|null=null,acting=false;
  let ownerApp:MeetingTarget['app']|undefined;
  let suppressedApp:MeetingTarget['app']|undefined;
  const activity=new Map<MeetingTarget['app']|undefined,Evidence>();
  function resetSamples() {
    pending=null;quietAt=null;activity.clear();
  }
  function forget() {
    suppressedApp=ownerApp ?? pending?.app;
    owned='';ownerApp=undefined;suppressed=true;pending=null;
  }
  return {
    get pending(){return pending;},
    reconfigure(config?:{browser:boolean;feishu:boolean}){
      resetSamples();lastAt=null;
      // Deselecting the owner is not evidence of silence. Leave that
      // recording under manual control instead of sealing it prematurely.
      if(ownerApp && config && !(ownerApp==='feishu'?config.feishu:config.browser))forget();
    },
    sample(signal:MeetingActivity,report:MeetingReport):Pending|null {
      const gap=lastAt!==null && (signal.sampledAt-lastAt>10000 || signal.sampledAt<lastAt);
      lastAt=signal.sampledAt;
      const stale=signal.receivedAt!==undefined && Math.abs(signal.receivedAt-signal.sampledAt)>6000;
      if(signal.error || gap || stale){resetSamples();return null;}
      if(acting)return null;
      // Keep capture/playback evidence per application. A different browser
      // playing audio must neither start a call nor keep an owned one alive.
      const targets=signal.targets ?? (signal.active ? [{app:undefined,input:signal.input,output:signal.output}] : []);
      for(const app of activity.keys())if(!targets.some(target=>target.app===app))activity.delete(app);
      const candidates:Array<MeetingTarget['app']|undefined>=[];
      for(const {app,input,output} of targets){
        const evidence=activity.get(app) ?? {};
        if(input)evidence.inputAt=signal.sampledAt;
        if(output)evidence.outputAt=signal.sampledAt;
        activity.set(app,evidence);
        const duplex=evidence.inputAt!==undefined&&evidence.outputAt!==undefined&&
          signal.sampledAt-evidence.inputAt<=6000&&signal.sampledAt-evidence.outputAt<=6000;
        if(input!==undefined&&output!==undefined ? duplex : signal.startActive??signal.active)candidates.push(app);
      }
      const stillActive=suppressedApp===undefined ? signal.active : activity.has(suppressedApp);
      if(stillActive)quietAt=null;
      else {quietAt??=signal.sampledAt;if(signal.sampledAt-quietAt>=STOP_MS){suppressed=false;suppressedApp=undefined;}}
      if(owned && (!report.recording || report.id!==owned))forget();
      if(!owned && (report.recording || report.paused)){
        pending=null;if(signal.active)suppressed=true;return null;
      }
      const ownerActive=ownerApp===undefined ? signal.active : activity.has(ownerApp);
      const kind=owned ? (!ownerActive ? 'stop' : null) : (candidates.length && !suppressed && !report.busy && !report.startBlocked ? 'start' : null);
      if(!kind){pending=null;return null;}
      const app=owned ? ownerApp : candidates.includes(pending?.app) ? pending?.app : candidates[0];
      if(pending?.kind!==kind || pending.app!==app)pending={kind,app,since:signal.sampledAt,due:signal.sampledAt+(kind==='start'?START_MS:STOP_MS),recordId:owned};
      if(signal.sampledAt<pending.due || report.busy)return null;
      acting=true;return pending;
    },
    started(id?:string,app=pending?.app){
      owned=id || '';ownerApp=id?app:undefined;
      suppressed=!id;suppressedApp=id?undefined:app;
      pending=null;acting=false;
    },
    stopped(){
      // A successful automatic stop has already observed ten quiet seconds.
      const confirmed=pending?.kind==='stop';
      forget();acting=false;
      if(confirmed){suppressed=false;suppressedApp=undefined;activity.clear();}
    },
    stopFailed(){pending=null;acting=false;},
    cancel(){forget();quietAt=null;},
  };
}
