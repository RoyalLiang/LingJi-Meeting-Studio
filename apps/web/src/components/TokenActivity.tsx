import {useEffect,useId,useMemo,useState,type CSSProperties} from 'react';
import './TokenActivity.css';

type Day={day:string;minutesTokens:number|null;usageIncomplete:boolean};
const compact=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});
const value=(day:Day)=>day.minutesTokens===null||day.usageIncomplete&&!day.minutesTokens?'— Tokens':`${compact.format(day.minutesTokens)}${day.usageIncomplete?'+':''} Tokens`;
const compactAmount=(day:Day)=>day.minutesTokens===null||day.usageIncomplete&&!day.minutesTokens?'—':`${compact.format(day.minutesTokens)}${day.usageIncomplete?'+':''}`;

export function TokenActivity({days,defaultExpanded=false}:{days:Day[];defaultExpanded?:boolean}){
  const canToggle=days.length>154;
  const [expanded,setExpanded]=useState(defaultExpanded);
  const [selected,setSelected]=useState(''),[hovered,setHovered]=useState(''),id=useId();
  useEffect(()=>{setExpanded(defaultExpanded);setHovered('');},[defaultExpanded]);

  const visibleDays=useMemo(()=>{
    if(!canToggle||expanded)return days;
    const tail=days.slice(-154);
    const firstSunday=tail.findIndex(day=>new Date(`${day.day}T00:00:00Z`).getUTCDay()===0);
    return firstSunday>0?tail.slice(firstSunday):tail;
  },[canToggle,days,expanded]);
  const {offset,columns,levels,monthPositions,activeDays,streakDays,peakDay,isFullYear}=useMemo(()=>{
    const offset=visibleDays.length?new Date(`${visibleDays[0].day}T00:00:00Z`).getUTCDay():0;
    const columns=Math.max(1,Math.ceil((offset+visibleDays.length)/7));
    const isFullYear=canToggle?expanded:columns>26;
    const amounts=[...new Set(visibleDays.flatMap(day=>day.minutesTokens&&day.minutesTokens>0?[day.minutesTokens]:[]))].sort((a,b)=>a-b);
    const levels=new Map(amounts.map((amount,index)=>[amount,amounts.length===1?4:1+Math.floor(index*3/(amounts.length-1))]));

    const minGap=isFullYear?3:2;
    const monthPositions:{day:Day;startCol:number;isEnd:boolean}[]=[];
    let lastCol=-minGap;
    for(let index=0;index<visibleDays.length;index+=1){
      const day=visibleDays[index];
      if(index!==0&&!day.day.endsWith('-01'))continue;
      const col=Math.floor((offset+index)/7);
      if(col-lastCol>=minGap||(col>=columns-2&&col-lastCol>=2)){
        const startCol=Math.min(col+1,Math.max(1,columns-1));
        monthPositions.push({day,startCol,isEnd:col+1>=columns-1});
        lastCol=col;
      }
    }

    let activeDays=0,streakDays=0;
    let peakDay:Day|null=null;
    for(const day of visibleDays){
      const tokens=day.minutesTokens;
      if(tokens&&tokens>0){
        activeDays+=1;
        if(!peakDay||tokens>(peakDay.minutesTokens||0))peakDay=day;
      }
    }
    for(let index=visibleDays.length-1;index>=0;index-=1){
      const tokens=visibleDays[index].minutesTokens;
      if(tokens&&tokens>0)streakDays+=1;
      else break;
    }
    return {offset,columns,levels,monthPositions,activeDays,streakDays,peakDay,isFullYear};
  },[visibleDays,canToggle,expanded]);

  if(!visibleDays.length)return null;
  const latestDay=visibleDays[visibleDays.length-1];
  const selectedDay=visibleDays.find(day=>day.day===selected)||latestDay;
  const hoveredDay=hovered?visibleDays.find(day=>day.day===hovered):undefined;
  const current=hoveredDay||selectedDay;
  const isToday=current.day===latestDay.day;
  const isPreview=Boolean(hoveredDay&&hoveredDay.day!==selectedDay.day);
  const panelId=`${id}-panel`,compactTabId=`${id}-tab-compact`,yearTabId=`${id}-tab-year`;
  const onRangeKeyDown=(event:React.KeyboardEvent<HTMLButtonElement>)=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    event.preventDefault();
    const nextExpanded=event.key==='Home'?false:event.key==='End'?true:!expanded;
    setHovered('');
    setExpanded(nextExpanded);
    (event.currentTarget.parentElement?.children[nextExpanded?1:0] as HTMLElement|undefined)?.focus({preventScroll:true});
  };

  return <section className="token-activity" data-range={isFullYear?'year':'compact'} data-mode={isFullYear?'year':'bento'} aria-label="近一年 Token 活动">
    <header>
      <div className="token-activity-head-left">
        <h2>Token 活动</h2>
        {canToggle&&<div className="token-activity-range" role="tablist" aria-label="热力图时间范围">
          <button id={compactTabId} type="button" role="tab" aria-selected={!expanded} aria-controls={panelId} tabIndex={!expanded?0:-1} onKeyDown={onRangeKeyDown} onClick={()=>{setHovered('');setExpanded(false);}}>22 周</button>
          <button id={yearTabId} type="button" role="tab" aria-selected={expanded} aria-controls={panelId} tabIndex={expanded?0:-1} onKeyDown={onRangeKeyDown} onClick={()=>{setHovered('');setExpanded(true);}}>365 天</button>
        </div>}
      </div>
      <output id={id} className="token-activity-readout" aria-live="polite" aria-atomic="true">
        <time dateTime={current.day}>{current.day}</time>
        <strong>{value(current)}</strong>
      </output>
    </header>

    <div id={panelId} role={canToggle?'tabpanel':undefined} aria-labelledby={canToggle?(expanded?yearTabId:compactTabId):undefined} className="token-activity-bento" data-mode={isFullYear?'year':'bento'}>
      <div className="token-activity-matrix-col">
        <div className="token-activity-shell">
          <div className="token-activity-weekdays" aria-hidden="true">
            <span></span><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span>
          </div>
          <div className="token-activity-main" style={{'--token-cols':columns} as CSSProperties}>
            <div className="token-activity-months" aria-hidden="true">
              {monthPositions.map(({day,startCol,isEnd})=><span key={day.day} className={isEnd?'is-end':undefined} style={{gridColumn:columns>1?`${startCol} / span 2`:'1'}}>{Number(day.day.slice(5,7))}月</span>)}
            </div>
            <div className="token-activity-calendar" onPointerLeave={()=>setHovered('')}>
              {Array.from({length:offset},(_,i)=><span key={`offset-${i}`} className="token-activity-pad" aria-hidden="true"/>)}
              {visibleDays.map((day,index)=><button key={day.day} type="button" className="token-activity-day"
                data-level={day.minutesTokens===null||day.usageIncomplete&&!day.minutesTokens?'unknown':day.minutesTokens===0?0:levels.get(day.minutesTokens)}
                data-selected={selectedDay.day===day.day}
                aria-label={`${day.day}，${value(day)}`}
                aria-describedby={id}
                tabIndex={selectedDay.day===day.day?0:-1}
                onPointerEnter={()=>setHovered(day.day)}
                onPointerMove={event=>{if(event.movementX||event.movementY)setHovered(day.day);}}
                onClick={()=>setSelected(day.day)}
                onFocus={()=>setSelected(day.day)}
                onKeyDown={event=>{
                  const delta=({ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1,Home:-index,End:visibleDays.length-1-index} as Record<string,number>)[event.key];
                  if(delta===undefined)return;
                  event.preventDefault();
                  setHovered('');
                  const next=Math.max(0,Math.min(visibleDays.length-1,index+delta));
                  const cell=event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button')[next];
                  cell?.focus({preventScroll:true});
                }}/>)}
            </div>
          </div>
        </div>
        <div className="token-activity-legend" aria-label="颜色越深表示消耗越多">
          <span>少</span>{[0,1,2,3,4].map(level=><i key={level} data-level={level}/>)}<span>多</span>
        </div>
      </div>

      {!isFullYear&&<aside className="token-activity-aside" aria-live="polite">
        <div className="token-aside-head">
          <strong className="token-aside-date">{current.day}</strong>
          <span className={`token-aside-badge${isToday?' is-today':''}`} data-today={isToday} data-preview={isPreview||undefined}>{isToday?'今日':isPreview?'预览':'已选'}</span>
        </div>
        <div className="token-aside-primary">
          <div className="token-aside-value">{value(current)}</div>
          {current.usageIncomplete&&<span className="token-aside-meta">{current.minutesTokens?'含未上报请求':'未记录用量'}</span>}
        </div>
        <div className="token-aside-stats">
          <div className="token-aside-stat">
            <small>活跃天数</small>
            <strong>{activeDays} 天</strong>
            <span>连续 {streakDays} 天</span>
          </div>
          <div className="token-aside-stat">
            <small>峰值单日</small>
            <strong>{peakDay?compactAmount(peakDay):'—'}</strong>
            <span>{peakDay?peakDay.day.slice(5):'暂无记录'}</span>
          </div>
        </div>
      </aside>}
    </div>
  </section>;
}
