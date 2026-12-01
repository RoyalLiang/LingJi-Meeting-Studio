import { useEffect, useState } from 'react';
import { ArrowUpRight, MagnifyingGlass } from '@phosphor-icons/react';
import { api, messageOf } from '../api';
import type { RecordListItem } from '../model';
import type { WorkspaceDirectory } from '../workspace-model';
import { SearchHighlights } from './SearchHighlights';
import { Modal } from './ui';

export function MeetingSearch({ directories, open, close }: {
  directories: WorkspaceDirectory[];
  open: (record: RecordListItem, query: string) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<RecordListItem[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<{ records: RecordListItem[] }>(
          `/records?q=${encodeURIComponent(query.trim())}&workspace=all`, 'GET', undefined, controller.signal,
        );
        if (!controller.signal.aborted) setMatches(result.records.slice(0, 8));
      } catch (error) {
        if (!controller.signal.aborted) setError(messageOf(error));
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }, query ? 160 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query]);

  return <Modal title="快速搜索" onClose={close} initialFocus="field" className="meeting-search-dialog">
    <label className="meeting-search-field"><MagnifyingGlass size={20} aria-hidden="true"/>
      <input aria-label="搜索所有工作空间" type="search" value={query} placeholder="搜索会议标题、纪要与转录"
        onChange={event => { setBusy(true); setError(''); setQuery(event.target.value); }}
        onKeyDown={event => {
          if (event.key==='ArrowDown') {
            event.preventDefault();
            event.currentTarget.closest('dialog')?.querySelector<HTMLButtonElement>('.meeting-search-result')?.focus();
          }
          if (event.key==='Enter' && !event.nativeEvent.isComposing && !busy && !error && matches[0]) {
            event.preventDefault(); open(matches[0], query.trim());
          }
        }}/>
    </label>
    {busy ? <p role="status">正在搜索…</p> : error ? <p role="alert">{error}</p> :
      matches.length ? <ul className="meeting-search-results">{matches.map(record => <li key={record.id}>
        <button type="button" className="meeting-search-result" onClick={() => open(record, query.trim())}>
          <span><strong><SearchHighlights text={record.title} ranges={record.search?.titleHighlights}/></strong>
            {record.search?.snippet&&<small><SearchHighlights text={record.search.snippet} ranges={record.search.highlights}/></small>}
            <small>{directories.find(directory => directory.id===record.workspaceId)?.name || '未归档'} · {new Date(record.createdAt).toLocaleDateString('zh-CN')}</small>
          </span><ArrowUpRight size={17} aria-hidden="true"/>
        </button>
      </li>)}</ul> : <p role="status">无匹配结果</p>}
  </Modal>;
}
