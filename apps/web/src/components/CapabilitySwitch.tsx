import './CapabilitySwitch.css';
export function CapabilitySwitch({enabled,label,title,disabled=false,onChange}:{enabled:boolean;label:string;title?:string;disabled?:boolean;onChange:(enabled:boolean)=>void}){
  return <button type="button" className="capability-switch" role="switch" aria-label={label} title={title} aria-checked={enabled} disabled={disabled} onClick={()=>onChange(!enabled)}><span aria-hidden="true"/></button>;
}
