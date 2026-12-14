import test from 'node:test';import assert from 'node:assert/strict';import{createRequire}from'node:module';import{resolve}from'node:path';import vm from'node:vm';import{build}from'esbuild';import React from'react';import{renderToStaticMarkup}from'react-dom/server';
const require=createRequire(resolve('package.json'));
async function load(entry){const output=await build({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},loader:{'.css':'empty','.svg':'dataurl'},external:['react','react/jsx-runtime','react-dom']});const module={exports:{}};vm.runInNewContext(output.outputFiles[0].text,{module,exports:module.exports,require,console});return module.exports;}
const {MinutesTree}=await load('apps/web/src/components/MinutesViews.tsx');
const {applyRecordDelta}=await load('apps/web/src/record-subscription.ts');const {Transcript}=await load('apps/web/src/components/Transcript.tsx');const {updateMinutesDraftItem}=await load('apps/web/src/components/Minutes.tsx');
const delta=(cursor,changes={})=>({baseCursor:String(cursor),cursor:String(cursor+1),set:{pendingChunks:1},remove:[],segments:{upsert:[],remove:[],...changes}});
test('append projections need no order vector, while a reorder still round-trips', async () => {
  const {projectionDelta} = await import('../services/records/src/projections.mjs');
  const before={cursor:'1',segments:[{id:'a'},{id:'b'}]};
  for (const order of [['a','b','c'], ['b','a','c']]) {
    const next={cursor:'2',segments:order.map(id=>({id}))};
    const patch=projectionDelta(before,next);
    assert.deepEqual(patch.segments.order,order[0]==='a'?undefined:order);
    assert.deepEqual(JSON.parse(JSON.stringify(applyRecordDelta(before,patch))),next);
  }
});
test('metadata delta preserves segment collection identity and prior objects',()=>{const record={cursor:'1',segments:[{id:'a',text:'original'}],title:'same'};const next=applyRecordDelta(record,delta(1));assert.equal(next.segments,record.segments);assert.notEqual(next,record);assert.equal(next.segments[0],record.segments[0]);assert.equal(next.cursor,'2');});
test('actual upsert/remove/order still replace collection without mutating previous data',()=>{const record={cursor:'1',segments:[{id:'a',text:'original'},{id:'b',text:'keep'}]};const next=applyRecordDelta(record,delta(1,{upsert:[{id:'a',text:'changed'}],order:['b','a']}));assert.notEqual(next.segments,record.segments);assert.equal(next.segments[0],record.segments[1]);assert.equal(next.segments[1].text,'changed');assert.equal(record.segments[0].text,'original');const removed=applyRecordDelta(record,delta(1,{remove:['a']}));assert.deepEqual([...removed.segments].map(s=>s.id),['b']);assert.equal(applyRecordDelta(record,delta(1,{remove:['a','b'],order:[]})).segments.length,0);});
test('incompatible segment deltas require snapshot recovery without corrupting the current collection', () => {
 const record = {cursor:'1',segments:[{id:'a'},{id:'b'}]};
 for (const changes of [
  {order:['a','missing']}, {order:['a','a']}, {order:['a']}, {order:[]},
  {upsert:null}, {upsert:[null]}, {remove:null}, {order:{length:2}},
 ]) {
  assert.equal(applyRecordDelta(record, delta(1, changes)), null);
  assert.deepEqual(record.segments.map(segment => segment.id), ['a','b']);
 }
 assert.equal(applyRecordDelta(record, {...delta(1),remove:['segments']}), null);
});
const segment=(id,revision=1)=>({id,revision,startMs:0,endMs:1000,speaker:'synthetic',text:'synthetic',sourceId:'source'});const render=(segments,topics)=>renderToStaticMarkup(React.createElement(Transcript,{record:{id:'synthetic',capture:'completed',sources:[],speakers:[],segments,transcriptRevision:1,liveMinutes:{transcriptRevision:1,topics}},highlighted:'',save:async()=>true}));
test('topic index keeps first match and overlap membership semantics',()=>{const a=segment('a'),b=segment('b'),ref=s=>({segmentId:s.id,revision:s.revision});const html=render([a,b],[{title:'First-topic',summary:'first',evidence:[ref(a)]},{title:'Second-topic',summary:'second',evidence:[ref(a),ref(b)]}]);assert.match(html,/First-topic/);assert.doesNotMatch(html,/Second-topic/,'b belongs to second but previous a is also second member, so no new chapter header');});
test('topic evidence is keyed by both segment ID and revision',()=>{const html=render([segment('a',2)],[{title:'Stale-topic',summary:'old',evidence:[{segmentId:'a',revision:1}]}]);assert.doesNotMatch(html,/Stale-topic/);});
test('exact Transcript source reads topic evidence linearly on 3000 segments',()=>{let reads=0;const n=3000,segments=Array.from({length:n},(_,i)=>({...segment(`s${i}`),startMs:i*1000})),topics=Array.from({length:30},(_,i)=>({title:`t${i}`,summary:'synthetic',evidence:[]}));for(let i=0;i<n;i++)topics[i%30].evidence.push({get segmentId(){reads++;return`s${i}`;},revision:1});render(segments,topics);assert.ok(reads<=n*5,`expected <=${n*5}, got ${reads}; old source: 4,804,500`);console.log('topic evidence reads',reads);});
test('editing shares frozen evidence and untouched sections/items, replacing only target path',()=>{const snapshot=[segment('a')],evidence=[{segmentId:'a',revision:1}],draft={title:'synthetic',revision:1,evidenceSnapshot:snapshot,sections:[{heading:'A',items:[{text:'first',evidence},{text:'second',evidence}]},{heading:'B',items:[{text:'keep',evidence}]}]};const next=updateMinutesDraftItem(draft,0,0,'new');assert.notEqual(next,draft);assert.notEqual(next.sections,draft.sections);assert.notEqual(next.sections[0],draft.sections[0]);assert.notEqual(next.sections[0].items[0],draft.sections[0].items[0]);assert.equal(next.evidenceSnapshot,snapshot);assert.equal(next.sections[1],draft.sections[1]);assert.equal(next.sections[0].items[1],draft.sections[0].items[1]);assert.equal(next.sections[0].items[0].evidence,evidence);assert.equal(draft.sections[0].items[0].text,'first');assert.equal(next.sections[0].items[0].text,'new');assert.equal(updateMinutesDraftItem(next,0,0,'new'),next);assert.equal(updateMinutesDraftItem(null,0,0,'new'),null);});


test('tree cards keep speakers and content without a source icon row',()=>{
 const ref={segmentId:'a',revision:1};
 const minutes={title:'Synthetic',transcriptRevision:1,sections:[{heading:'Topic',items:[{text:'Detail',evidence:[ref]}]}],topics:[{id:'t',title:'Topic',summary:'Summary',evidence:[ref]}],tables:[],actions:[],evidenceSnapshot:[segment('a')]};
 const html=renderToStaticMarkup(React.createElement(MinutesTree,{minutes,speakerMap:new Map([['a:1','说话人1']]),cite:()=>{}}));
 assert.match(html,/minutes-tree is-compact/);assert.match(html,/branch-summary/);
 assert.match(html,/Summary/);assert.match(html,/Detail/);assert.match(html,/说话人1/);
 assert.doesNotMatch(html,/citation-entry/);assert.equal(minutes.topics[0].evidence[0],ref);
});

const {MarkdownPreview}=await load('apps/web/src/components/MarkdownPreview.tsx');
test('export preview renders headings lists tables emphasis and references safely',()=>{
 const html=renderToStaticMarkup(React.createElement(MarkdownPreview,{text:'# 标题\n\n## 结论\n- **已确认**内容[^1]\n\n| 对象 | 数值 |\n| --- | --- |\n| A | 2 |\n\n[^1]: 原文 <img src=x onerror=alert(1)>'}));
 assert.match(html,/<h2>标题<\/h2>/);assert.match(html,/<strong>已确认<\/strong>/);assert.match(html,/<table>/);assert.match(html,/<sup>/);assert.doesNotMatch(html,/<img|onerror="/);assert.match(html,/&lt;img/);
});

const {topicBranches}=await load('apps/web/src/minutes-views.ts');
test('topic grouping indexes topics once on thousands of unmatched items',()=>{
 let reads=0;const topics=Array.from({length:30},(_,i)=>({id:`t${i}`,get title(){reads++;return `Topic${i}`;},summary:'',evidence:[]}));
 const items=Array.from({length:3000},(_,i)=>({text:`item${i}`,evidence:[]}));
 const branches=topicBranches({topics,sections:[{heading:'Other',items}],actions:[]});
 assert.equal(branches.at(-1).items.length,3000);assert.equal(branches.at(-1).items[0],items[0]);assert.ok(reads<3100,`topic title reads: ${reads}`);
});

test('assistant Markdown handles ordered lists, incomplete fences and safe links',async()=>{
 const {MarkdownPreview}=await load('apps/web/src/components/MarkdownPreview.tsx');
 const html=renderToStaticMarkup(React.createElement(MarkdownPreview,{text:'## 草稿\n1. **决定**\n2. *待确认*\n\n[来源](https://example.com)\n[拒绝](javascript:alert(1))\n\n```js\nconst value = "<script>";'}));
 assert.match(html,/<ol>/);assert.match(html,/<em>待确认<\/em>/);assert.match(html,/href="https:\/\/example.com"/);assert.doesNotMatch(html,/href="javascript:/);assert.match(html,/<pre><code>/);assert.doesNotMatch(html,/<script>/);
});

test('transcript introduces a topic once when its evidence is interleaved with other topics',()=>{
  const segments=Array.from({length:6},(_,i)=>({...segment(`alternating-${i}`),startMs:i*1000}));
  const topics=[0,1].map(parity=>({title:`Unique-topic-${parity}`,summary:'summary',evidence:segments.filter((_,i)=>i%2===parity).map(s=>({segmentId:s.id,revision:s.revision}))}));
  const html=render(segments,topics);
  assert.equal((html.match(/Unique-topic-0/g)||[]).length,1);
  assert.equal((html.match(/Unique-topic-1/g)||[]).length,1);
});

test('Token activity retains unknown and partial receipts and distributes reported usage across shades',async()=>{
  const {TokenActivity}=await load('apps/web/src/components/TokenActivity.tsx');
  const days=[null,0,100,101,102,103].map((minutesTokens,i)=>({day:`2026-11-0${i+1}`,minutesTokens,usageIncomplete:i===0||i===3}));
  const html=renderToStaticMarkup(React.createElement(TokenActivity,{days}));
  assert.match(html,/data-level="unknown"/);assert.match(html,/data-level="0"/);
  for(const level of [1,2,3,4])assert.match(html,new RegExp(`data-level="${level}"`));
  assert.match(html,/101\+ Tokens/);assert.match(html,/— Tokens/);
  assert.doesNotMatch(html,/token-activity-tooltip/);
});

test('formatted chart values render independently and preserve the original labels and references',async()=>{
 const {SummaryCharts}=await load('apps/web/src/components/SummaryCharts.tsx');
 const evidence=[{segmentId:'sample',revision:1}];
 const entries=['42%','$1,200','—','-2.75','42..3','0'].map(valueText=>({label:valueText,valueText,evidence}));
 const minutes={visuals:[{kind:'bar',title:'测试',unit:'%',entries}]};
 const html=renderToStaticMarkup(React.createElement(SummaryCharts,{minutes,cite(){}}));
 assert.doesNotMatch(html,/NaN|Infinity|42%%/);
 assert.match(html,/\$1,200/);assert.match(html,/42\.\.3/);
 assert.equal((html.match(/class="minutes-bar-track"/g)||[]).length,4);
 assert.equal((html.match(/aria-label="查看 1 处引用原文"/g)||[]).length,6);
});

test('table citations and speakers use row evidence without adding cells to exports',async()=>{
 const {SummaryTables}=await load('apps/web/src/components/SummaryTables.tsx');
 const minutes={tables:[{title:'人选',columns:['称呼'],rows:[{cells:['甲'],evidence:[{segmentId:'one',revision:2}]}]}],actions:[]};
 const html=renderToStaticMarkup(React.createElement(SummaryTables,{minutes,cite(){},speakerMap:new Map([['one:2','发言者']])}));
 assert.match(html,/发言者/);assert.match(html,/查看 1 处引用原文/);assert.equal((html.match(/<td>/g)||[]).length,1);
});

test('a shared action appears once with its owner and deadline, including after a brief offline update',async()=>{
 const {SharedMeeting}=await load('apps/web/src/components/SharedMeeting.tsx');
 const minutes={sections:[],tables:[],actions:[{text:'仅一次',owner:'张三',due:'周一',evidence:[]}]};
 const html=renderToStaticMarkup(React.createElement(SharedMeeting,{data:{title:'公开纪要',minutes},error:'重新验证'}));
 assert.match(html,/重新验证/);assert.match(html,/张三 · 周一/);assert.equal((html.match(/仅一次/g)||[]).length,1);
});
