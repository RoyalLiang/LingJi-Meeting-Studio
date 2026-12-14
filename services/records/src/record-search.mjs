import { requireThat } from '../../../packages/records/src/record.mjs';

const textFields = new Set(['title','heading','text','summary','speaker','owner','due','label','name','definition','description','columns','cells','quote','valueText','unit']);
const privateFields = new Set(['evidence','evidenceSnapshot','snapshot','segments','versions','history','usage','modelFacts','provenance']);
// Keep one Unicode scalar per scalar so SQL character positions also address the original text.
export function foldSearchText(text) {
  return text.replace(/\p{Lu}|\p{Lt}/gu, char => {
    const lower = char.toLowerCase(), first = String.fromCodePoint(lower.codePointAt(0));
    return lower.length === first.length ? char : first;
  }).toLowerCase();
}
export function recordSearchBody(record) {
  const parts = [record.title, record.notes, ...record.segments.flatMap(segment => [segment.speaker, segment.text])];
  function visit(value, field = '', depth = 0) {
    if (depth > 16 || privateFields.has(field)) return;
    if (typeof value === 'string') { if (textFields.has(field)) parts.push(value); return; }
    if (Array.isArray(value)) { for (const item of value) visit(item, field, depth + 1); }
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) visit(item, key, depth + 1);
  }
  visit(record.minutes); return parts.filter(Boolean).join('\n');
}
export function searchHighlights(text, query) {
  const starts = [], ends = []; let original = 0;
  for (const char of text) { for (let i = 0; i < foldSearchText(char).length; i++) { starts.push(original); ends.push(original + char.length); } original += char.length; }
  query = foldSearchText(query);
  const lower = foldSearchText(text), result = []; let at = 0;
  while (query && result.length < 20 && (at = lower.indexOf(query, at)) >= 0) {
    const range = { start: starts[at], end: ends[at + query.length - 1] }, previous = result.at(-1);
    if (previous && previous.end >= range.start) previous.end = Math.max(previous.end, range.end); else result.push(range);
    at += query.length;
  }
  return result;
}
const cjkPair = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2}$/u;
export const isCjkPair = text => cjkPair.test(text);
export function cjkSearchTokens(text) {
  const tokens = new Set();
  let previous = '';
  for (const char of foldSearchText(text)) {
    const pair = previous + char;
    if (isCjkPair(pair)) tokens.add(pair);
    previous = char;
  }
  return [...tokens].join(' ');
}
export function searchGrams(query) {
  const chars=Array.from(foldSearchText(query));
  return [...new Set([...chars.slice(0,-2).map((_,i)=>chars.slice(i,i+3).join('')), ...cjkSearchTokens(query).split(' ').filter(Boolean)])];
}

// Reduce repeated text before a full GIN rebuild. Only the new body is
// indexed. A bounded set keeps high-entropy documents on the SQL path.
function compactGrams(text) {
  // Never yield to unrelated I/O while holding the aggregate row lock. Bound
  // CPU time here, and leave larger one-off edits to the SQL tokenizer.
  if (text.length > 65536) return null;
  const grams = new Set();
  let previous = '', pair = '', count = 0;
  for (const char of text) {
    if (pair) grams.add(pair + char);
    if (previous) {
      pair = previous + char;
      grams.add(pair);
    }
    previous = char;
    count++;
    if ((count === 4096 && grams.size > count) || grams.size > 65536) return null;
  }
  return JSON.stringify([...grams]);
}

export async function createRecordSearch({ db, pool }) {
  if (db) db.function('lingji_cjk_tokens', {deterministic:true}, text=>cjkSearchTokens(text || ''));
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('lingji-record-search-v3-schema'))");
    await client.query('ALTER TABLE record_list_projection ADD COLUMN IF NOT EXISTS grams TEXT[], ADD COLUMN IF NOT EXISTS search_digest TEXT');
      // Splitting once avoids walking from the beginning of UTF-8 text for every pair.
      await client.query(`CREATE OR REPLACE FUNCTION lingji_record_search_grams_v1(body TEXT)
        RETURNS TEXT[] LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
        WITH chars AS (
          SELECT ch, lead(ch) OVER w AS second, lead(ch,2) OVER w AS third
          FROM unnest(string_to_array(body,NULL)) WITH ORDINALITY AS chars(ch,pos)
          WINDOW w AS (ORDER BY pos ROWS BETWEEN CURRENT ROW AND 2 FOLLOWING)
        )
        SELECT COALESCE(array_agg(DISTINCT gram),ARRAY[]::TEXT[])
        FROM chars CROSS JOIN LATERAL (VALUES (ch||second), (ch||second||third)) AS fragments(gram)
        WHERE gram IS NOT NULL $$`);
    await client.query('CREATE INDEX IF NOT EXISTS record_list_search_grams ON record_list_projection USING GIN(grams)');
    await client.query("CREATE INDEX IF NOT EXISTS record_list_live_owner_created ON record_list_projection ((data->>'owner'), (data->'summary'->>'createdAt') DESC, id DESC) WHERE data->>'deleted'='false'");
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    for (;;) {
      const result = await pool.query("UPDATE record_list_projection SET grams=lingji_record_search_grams_v1(COALESCE(data->>'search','')),search_digest='v4:'||md5(COALESCE(data->>'search','')) WHERE id IN (SELECT id FROM record_list_projection WHERE search_digest IS NULL OR search_digest NOT LIKE 'v4:%' LIMIT 100) RETURNING id");
      if (result.rowCount < 100) break;
    }
  } else {
    // The tail table doubles as the migration marker. All three FTS tables
    // commit atomically, so a crash cannot publish a partial backfill.
    const ready = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN
      ('record_search','record_search_tail','record_search_cjk')`).get().n === 3;
    if (!ready) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS record_search USING fts5(search, tokenize='trigram');
          CREATE VIRTUAL TABLE IF NOT EXISTS record_search_tail USING fts5(search, tokenize='trigram');
          CREATE VIRTUAL TABLE IF NOT EXISTS record_search_cjk USING fts5(search, tokenize='unicode61');
          INSERT OR REPLACE INTO record_search(rowid,search) SELECT p.rowid,json_extract(p.data,'$.search')
            FROM record_list_projection p LEFT JOIN record_search s ON s.rowid=p.rowid
            WHERE json_extract(p.data,'$.deleted')=0 AND s.search IS NOT json_extract(p.data,'$.search');
          DELETE FROM record_search_tail;
          INSERT INTO record_search_cjk(rowid,search) SELECT rowid,lingji_cjk_tokens(json_extract(data,'$.search')) FROM record_list_projection
            WHERE json_extract(data,'$.deleted')=0 AND rowid NOT IN (SELECT rowid FROM record_search_cjk);`);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }
  if (db) db.exec(`CREATE INDEX IF NOT EXISTS record_list_live_owner_created
    ON record_list_projection(json_extract(data,'$.owner'),json_extract(data,'$.summary.createdAt') DESC,id DESC)
    WHERE json_extract(data,'$.deleted')=0`);
  return {
    writeSqlite(id, text, deleted, previous, active) {
      const row=db.prepare('SELECT rowid FROM record_list_projection WHERE id=?').get(id);
      if (deleted) {
        db.prepare('DELETE FROM record_search WHERE rowid=?').run(row.rowid);
        db.prepare('DELETE FROM record_search_tail WHERE rowid=?').run(row.rowid);
        db.prepare('DELETE FROM record_search_cjk WHERE rowid=?').run(row.rowid);
      } else {
        // Keep the long prefix immutable while recording. Overlap by 199
        // Unicode scalars for every possible 200-character literal match.
        const prefix = active && previous?.length >= 1024 && text.startsWith(previous)
          ? db.prepare('SELECT search FROM record_search WHERE rowid=?').get(row.rowid)?.search : null;
        if (prefix && previous.startsWith(prefix) && text.length - prefix.length <= 16384) {
          const overlap = Array.from(prefix.slice(-400)).slice(-199).join('');
          db.prepare('INSERT OR REPLACE INTO record_search_tail(rowid,search) VALUES(?,?)').run(row.rowid,overlap + text.slice(prefix.length));
        } else {
          db.prepare('DELETE FROM record_search_tail WHERE rowid=?').run(row.rowid);
          db.prepare('INSERT OR REPLACE INTO record_search(rowid,search) VALUES(?,?)').run(row.rowid,text);
        }
        // The projection and both FTS rows commit together. On a strict
        // append, include the last scalar (up to two UTF-16 units) so a
        // pair spanning the boundary is indexed, including non-BMP Han.
        let tokens;
        if (previous && text.startsWith(previous)) {
          const prior = db.prepare('SELECT search FROM record_search_cjk WHERE rowid=?').get(row.rowid)?.search;
          if (typeof prior === 'string') {
            const tail = cjkSearchTokens(text.slice(Math.max(0, previous.length - 2)));
            if (!tail) return;
            tokens = [...new Set([prior,tail].filter(Boolean).join(' ').split(' '))].join(' ');
            if (tokens === prior) return;
          }
        }
        db.prepare('INSERT OR REPLACE INTO record_search_cjk(rowid,search) VALUES(?,?)').run(row.rowid, tokens ?? cjkSearchTokens(text));
      }
    },
    async writePg(client, id, list, before, append = false) {
      // The old public snapshot is only a hint to avoid doing this work for
      // a pure append. The durable projection remains authoritative below.
      const compact = !append && list.search.length >= 16384 &&
        (!before || !list.searchBody.startsWith(recordSearchBody(before)))
        ? compactGrams(list.search) : null;
      // The aggregate is locked by the caller. Keep the transcript in a row:
      // a parameter to the immutable tokenizer can be folded at plan time,
      // even when the digest matches. Skip identical list projections.
      // On a strict append, the last two old characters cover all 2/3-grams
      // spanning the boundary. Rebuild on edits, truncation or stale indexes.
      await client.query(`WITH incoming AS MATERIALIZED (SELECT $2::jsonb AS data),
        changes AS (
          SELECT i.data, i.data->>'search' AS body, p.data->>'search' AS prior,
            p.grams, p.search_digest AS digest
          FROM incoming i LEFT JOIN record_list_projection p ON p.id=$1
          WHERE p.data IS DISTINCT FROM i.data OR p.grams IS NULL OR p.search_digest IS DISTINCT FROM 'v4:'||md5(i.data->>'search')
        )
        INSERT INTO record_list_projection(id,data,grams,search_digest)
        SELECT $1,data,CASE
          WHEN $3::jsonb IS NOT NULL THEN ARRAY(
            SELECT DISTINCT gram FROM jsonb_array_elements_text($3::jsonb) AS items(gram) ORDER BY gram)
          WHEN grams IS NULL OR digest IS DISTINCT FROM 'v4:'||md5(prior)
            THEN lingji_record_search_grams_v1(body)
          WHEN body=prior THEN grams
          WHEN starts_with(body,prior) THEN ARRAY(
            SELECT DISTINCT gram FROM unnest(grams ||
              lingji_record_search_grams_v1(substr(body,greatest(1,length(prior)-1)))) AS additions(gram)
            ORDER BY gram)
          ELSE lingji_record_search_grams_v1(body)
        END,'v4:'||md5(body) FROM changes
        ON CONFLICT(id) DO UPDATE SET data=excluded.data, grams=excluded.grams, search_digest=excluded.search_digest`,
      [id, JSON.stringify(list), compact]);
    },
    async list(owner, scope = 'all', query = '') {
      requireThat(typeof query === 'string' && query.length <= 200 && !query.includes('\0'), 'invalid_search_query', 400);
      query = foldSearchText(query).trim(); const now = new Date().toISOString(), length = Array.from(query).length;
      // PostgreSQL stores all adjacent pairs. SQLite's extra FTS table only
      // contains CJK pairs. Always verify literal matches after GIN filtering.
      const indexed = length >= 3 || (pool ? length === 2 : isCjkPair(query));
      let rows;
      if (pool) {
        const filter = indexed ? ' AND p.grams @> $5::TEXT[]' : '';
        const match = query ? "AND strpos(p.data->>'search',$4)>0" : '';
        const snippet = query ? "substring(COALESCE(p.data->>'searchBody',p.data->>'search') FROM GREATEST(1,strpos(p.data->>'search',$4)-60) FOR GREATEST(220,length($4)+120))" : 'NULL';
        const rank = query ? "CASE WHEN strpos(lower(p.data->'summary'->>'title'),$4)>0 THEN 0 ELSE 1 END,(length(p.data->>'search')-length(replace(p.data->>'search',$4,'')))::float8/GREATEST(length(p.data->>'search'),1) DESC," : '';
        rows = (await pool.query(`SELECT (p.data->'summary')||jsonb_build_object('seconds',COALESCE(a.duration_ms/1000.0,(p.data->'summary'->>'seconds')::float8),'updatedAt',COALESCE(NULLIF(a.updated_at,''),p.data->'summary'->>'updatedAt'),'transcription',COALESCE(a.transcription,p.data->'summary'->>'transcription')) AS data,${snippet} AS snippet FROM record_list_projection p LEFT JOIN record_audio_stats a ON a.record_id=p.id WHERE p.data->>'owner'=$1 AND p.data->>'deleted'='false' AND p.data->>'deleteAt'>$2 AND ($3='all' OR ($3='inbox' AND p.data->'summary'->>'workspaceId' IS NULL) OR p.data->'summary'->>'workspaceId'=$3) ${match}${filter} ORDER BY ${rank}p.data->'summary'->>'createdAt' DESC,p.id DESC LIMIT 200`, [owner,now,scope,...(query ? [query] : []),...(indexed ? [length === 2 ? [query] : searchGrams(query)] : [])])).rows;
      } else {
        const from = length >= 3 ? `(SELECT rowid,min(score) AS score FROM (
          SELECT rowid,rank AS score FROM record_search WHERE record_search MATCH $match
          UNION ALL SELECT rowid,rank AS score FROM record_search_tail WHERE record_search_tail MATCH $match
        ) GROUP BY rowid) AS hits JOIN record_list_projection p ON p.rowid=hits.rowid`
          : indexed ? 'record_search_cjk JOIN record_list_projection p ON p.rowid=record_search_cjk.rowid' : 'record_list_projection p';
        const filter = length >= 3 ? " AND instr(json_extract(p.data,'$.search'),$q)>0" : indexed ? ' AND record_search_cjk MATCH $match' : '';
        const snippet = query ? "substr(COALESCE(json_extract(p.data,'$.searchBody'),json_extract(p.data,'$.search')),max(1,instr(json_extract(p.data,'$.search'),$q)-60),max(220,length($q)+120))" : 'NULL';
        const rank = length >= 3 ? 'hits.score,' : indexed ? 'bm25(record_search_cjk),' : '';
        rows = db.prepare(`SELECT json_set(json_extract(p.data,'$.summary'),'$.seconds',COALESCE(round(a.duration_ms/1000.0),json_extract(p.data,'$.summary.seconds')),'$.updatedAt',COALESCE(NULLIF(a.updated_at,''),json_extract(p.data,'$.summary.updatedAt')),'$.transcription',COALESCE(a.transcription,json_extract(p.data,'$.summary.transcription'))) AS data,${snippet} AS snippet FROM ${from} LEFT JOIN record_audio_stats a ON a.record_id=p.id WHERE json_extract(p.data,'$.owner')=$owner AND json_extract(p.data,'$.deleted')=0 AND json_extract(p.data,'$.deleteAt')>$now AND ($scope='all' OR ($scope='inbox' AND json_extract(p.data,'$.summary.workspaceId') IS NULL) OR json_extract(p.data,'$.summary.workspaceId')=$scope) ${!query || indexed ? '' : "AND instr(json_extract(p.data,'$.search'),$q)>0"}${filter} ORDER BY ${rank}json_extract(p.data,'$.summary.createdAt') DESC,p.id DESC LIMIT 200`).all({$owner:owner,$now:now,$scope:scope,...(query ? {$q:query} : {}),...(indexed ? {$match:'"'+query.replaceAll('"','""')+'"'} : {})});
      }
      return rows.map(row => {
        const summary = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
        summary.seconds = Math.round(Number(summary.seconds));
        return { ...summary, ...(query ? { search: { snippet: row.snippet, highlights: searchHighlights(row.snippet, query), titleHighlights: searchHighlights(summary.title, query) } } : {}) };
      });
    },
  };
}
