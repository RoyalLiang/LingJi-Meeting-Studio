import { CitationSources } from './CitationSources';
import type { Evidence, MinutesVisual } from '../model';
import './minutes-visuals.css';

function amount(text:string) {
  const value=text.normalize('NFKC').trim().replace(/^([+-]?)[$€£¥]\s*/,'$1').replace(/\s*%$/,'');
  if(!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/.test(value))return null;
  const number=Number(value.replaceAll(',',''));
  return Number.isFinite(number)?number:null;
}
type Props = { visuals: MinutesVisual[]; cite?: (ref: Evidence)=>void };
export function MinutesVisuals({ visuals,cite }: Props) {
  if (!visuals.length) return null;
  return <div className="minutes-visuals">{visuals.map((visual, index) => <figure className={`minutes-visual is-${visual.kind}`} key={`${visual.title}:${index}`}>
    <figcaption>{visual.title}{visual.kind === 'bar' && <small>单位：{visual.unit}</small>}</figcaption>
    {visual.kind === 'timeline' ? <><ol className="minutes-timeline">{visual.entries.map((entry, at) => <li key={at}><span className="timeline-date">{entry.label}</span><p>{entry.text}</p>{cite&&Boolean(entry.evidence?.length)&&<CitationSources evidence={entry.evidence} cite={cite} compact/>}</li>)}</ol><p className="visual-note">按会议提及顺序排列，时间保留原话</p></> : (() => {
      const values = visual.entries.map(entry => amount(entry.valueText));
      const known=values.filter((v):v is number=>v!==null);
      const min = Math.min(0, ...known), max = Math.max(0, ...known), span = max - min || 1;
      return <div className="minutes-bars" role="list" aria-label={`${visual.title}，单位${visual.unit}`}>{visual.entries.map((entry, at) => {
        const value = values[at], zero = -min / span * 100;
        return <div className="minutes-bar-row" role="listitem" key={at}><div className="bar-label"><span>{entry.label}</span><strong>{entry.valueText}{!entry.valueText.includes(visual.unit)&&<small>{visual.unit}</small>}</strong></div>{cite&&Boolean(entry.evidence?.length)&&<CitationSources evidence={entry.evidence} cite={cite} compact/>}{value!==null&&Number.isFinite(span)&&<div className="minutes-bar-track" aria-hidden="true"><i className="bar-zero" style={{left:`${zero}%`}}/><span style={{left:`${(Math.min(0, value) - min) / span * 100}%`,width:`${Math.abs(value) / span * 100}%`}}/></div>}</div>;
      })}</div>;
    })()}
  </figure>)}</div>;
}
