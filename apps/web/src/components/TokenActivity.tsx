import {memo,useMemo,useState,type CSSProperties} from 'react';
import './TokenActivity.css';

type Day={day:string;minutesTokens:number|null;usageIncomplete:boolean};
const compact=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});
const value=(day:Day)=>day.minutesTokens===null||day.usageIncomplete&&!day.minutesTokens?'— Tokens':`${compact.format(day.minutesTokens)}${day.usageIncomplete?'+':''} Tokens`;

export const TokenActivity=memo(function TokenActivity({days}:{days:Day[];defaultExpanded?:boolean}){
  const [selected,setSelected]=useState(''),[hovered,setHovered]=useState('');

  const visibleDays=days;
  const {offset,columns,levels,monthPositions}=useMemo(()=>{
    const offset=visibleDays.length?new Date(`${visibleDays[0].day}T00:00:00Z`).getUTCDay():0;
    const columns=Math.max(1,Math.ceil((offset+visibleDays.length)/7));
    const amounts=[...new Set(visibleDays.flatMap(day=>day.minutesTokens&&day.minutesTokens>0?[day.minutesTokens]:[]))].sort((a,b)=>a-b);
    const levels=new Map(amounts.map((amount,index)=>[amount,amounts.length===1?4:1+Math.floor(index*3/(amounts.length-1))]));

    const minGap=3;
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
    return {offset,columns,levels,monthPositions};
  },[visibleDays]);

  const latestDay=visibleDays[visibleDays.length-1];
  const selectedDay=visibleDays.find(day=>day.day===selected)||latestDay;
  const matrix=useMemo(()=>(
    <div className="token-activity-bento" data-mode="year">
      <div className="token-activity-matrix-col">
        <div className="token-activity-shell">
          <div className="token-activity-weekdays" aria-hidden="true">
            <span></span><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span>
          </div>
          <div className="token-activity-main" style={{'--token-cols':Math.max(53,columns)} as CSSProperties}>
            <div className="token-activity-months" aria-hidden="true">
              {monthPositions.map(({day,startCol,isEnd})=><span key={day.day} className={isEnd?'is-end':undefined} style={{gridColumn:columns>1?`${startCol} / span 2`:'1'}}>{Number(day.day.slice(5,7))}月</span>)}
            </div>
            <div className="token-activity-calendar" onPointerLeave={()=>setHovered('')}>
              {Array.from({length:offset},(_,i)=><span key={`offset-${i}`} className="token-activity-pad" aria-hidden="true"/>)}
              {visibleDays.map((day,index)=><button key={day.day} type="button" className="token-activity-day"
                data-level={day.minutesTokens===null||day.usageIncomplete&&!day.minutesTokens?'unknown':day.minutesTokens===0?0:levels.get(day.minutesTokens)}
                data-selected={selectedDay.day===day.day}
                aria-label={`${day.day}，${value(day)}`}
                tabIndex={selectedDay.day===day.day?0:-1}
                onPointerEnter={()=>setHovered(day.day)}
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
    </div>
  ),[columns,monthPositions,offset,levels,visibleDays,selectedDay]);
  if(!visibleDays.length)return null;
  const hoveredDay=hovered?visibleDays.find(day=>day.day===hovered):undefined;
  const current=hoveredDay||selectedDay;

  return <section className="token-activity" data-range="year" data-mode="year" aria-label="近一年 Token 活动">
    <header>
      <h2>Token 活动</h2>
      <span className="token-activity-readout" aria-hidden="true">
        <time dateTime={current.day}>{current.day}</time>
        <strong>{value(current)}</strong>
      </span>
    </header>

    {matrix}
  </section>;
});
