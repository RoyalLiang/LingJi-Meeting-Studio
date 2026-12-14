import { useCallback, useState } from 'react';
import { Copy, Check } from '@phosphor-icons/react';
import type { Evidence, Minutes, SummaryTable } from '../model';
import { MinuteSpeakers } from './MinuteSpeakers';
import { CitationSources } from './CitationSources';
import { summaryTables } from '../minutes-views';
import { Button } from './ui';
import { Toast } from './Toast';
import './summary-tables.css';

function Table({ table, cite, speakerMap }: { table: SummaryTable; cite?: (evidence:Evidence)=>void; speakerMap?: Map<string,string> }) {
  const [copied, setCopied] = useState(false), [error, setError] = useState('');
  const [copyKey, setCopyKey] = useState(0);
  const dismiss = useCallback(() => {setCopied(false);setError('');}, []);
  async function copy() {
    const clean = (cell: string) => cell.replace(/[\t\r\n]/g, ' ');
    try { await navigator.clipboard.writeText([table.columns, ...table.rows.map(row => row.cells)].map(row => row.map(clean).join('\t')).join('\n')); setCopied(true); setCopyKey(key => key + 1); setError(''); }
    catch { setCopied(false);setCopyKey(key=>key+1);setError('无法自动复制，可选中表格内容手动复制。'); }
  }
  return <figure className="summary-table"><figcaption><h4>{table.title}</h4><Button variant="ghost" aria-label={`复制${table.title}`} onClick={() => void copy()}>{copied ? <Check size={16}/> : <Copy size={16}/>}</Button></figcaption><p className="summary-table-hint">横向滑动查看完整表格</p><div className="summary-table-scroll" tabIndex={0} role="region" aria-label={`${table.title}表格`}><table style={{minWidth:Math.max(480,table.columns.length*140)}}><thead><tr>{table.columns.map((column, i) => <th scope="col" key={i}>{column}</th>)}</tr></thead><tbody>{table.rows.map((row, i) => <tr key={i}>{row.cells.map((cell, j) => <td key={j}>{j===0&&speakerMap&&<MinuteSpeakers evidence={row.evidence||[]} speakers={speakerMap}/>}{cell || '—'}{j===0&&cite&&Boolean(row.evidence?.length)&&<CitationSources evidence={row.evidence} cite={cite} compact/>}</td>)}</tr>)}</tbody></table></div><Toast message={error || (copied ? '表格已复制' : '')} error={Boolean(error)} messageKey={copyKey} dismiss={dismiss}/></figure>;
}

export function SummaryTables({ minutes, tables: selected, cite, speakerMap }: { minutes: Minutes; tables?: SummaryTable[]; cite?: (evidence: Evidence) => void; speakerMap?: Map<string,string> }) {
  const tables = selected || summaryTables(minutes);
  return tables.length ? <section className="summary-tables" aria-label="总结表格">{tables.map((table, i) => <Table key={`${table.title}:${i}`} table={table} cite={cite} speakerMap={speakerMap}/>)}</section> : <p className="fine-print">本版尚无适合对照的内容；后续整理将按讨论生成表格，已有行动候选会自动汇总。</p>;
}
