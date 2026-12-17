const MAX_TERMS=32,MAX_MATCHES=16,MAX_EXCERPTS=32,MAX_UNITS=480;

function terms(task,content){
  const found=new Set();
  if(typeof task!=='string')return [];
  for(const match of task.matchAll(/(['"`])([^\r\n]{2,160}?)\1/gu))found.add(match[2]);
  // ASCII property names remain identifiable when adjacent to natural-language text.
  for(const match of task.matchAll(/(?<![A-Za-z0-9_$])(?:[A-Za-z_$][A-Za-z0-9_$]*\.)+[A-Za-z_$][A-Za-z0-9_$]*/g))found.add(match[0]);
  for(const match of task.matchAll(/[\p{L}_$][\p{L}\p{N}_$]{2,}/gu))found.add(match[0]);
  for(const match of task.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g))found.add(match[0]);
  const matches=[];
  for(const term of found){
    const positions=[];
    let at=-1;
    while(positions.length<=MAX_MATCHES&&(at=content.indexOf(term,at+1))>=0)positions.push(at);
    // Common terms cannot distinguish the intended line. Do not bias toward
    // their first occurrences just because the scan is bounded.
    if(!positions.length||positions.length>MAX_MATCHES)continue;
    matches.push({positions,score:(MAX_MATCHES-positions.length)*32+Math.min(term.length,80)});
  }
  return matches.sort((a,b)=>b.score-a.score).slice(0,MAX_TERMS);
}

function lineAt(content,at){
  const start=Math.max(0,content.lastIndexOf('\n',at-1)+1);
  const next=content.indexOf('\n',at);
  return {start,end:next<0?content.length:next+1};
}

function excerpt(content,{start,end,hit}){
  if(end-start<=MAX_UNITS)return {offset:start,text:content.slice(start,end)};
  let from=Math.max(start,Math.min(hit-MAX_UNITS/2,end-MAX_UNITS)),to=from+MAX_UNITS;
  if(/[\uDC00-\uDFFF]/.test(content[from]))from++;
  if(/[\uD800-\uDBFF]/.test(content[to-1])||content[to-1]==='\r'&&content[to]==='\n')to--;
  return {offset:from,text:content.slice(from,to)};
}

export function editExcerpts(task,content){
  if(typeof content!=='string'||!content.isWellFormed())return [];
  const selected=new Map();
  for(const {positions,score} of terms(task,content)){
    for(const at of positions){
      const line=lineAt(content,at),key=line.start;
      const candidate=selected.get(key)??{...line,score:0,hit:at};
      candidate.score+=score;
      selected.set(key,candidate);
    }
  }
  return [...selected.values()].sort((a,b)=>b.score-a.score||a.start-b.start)
    .slice(0,MAX_EXCERPTS).map(candidate=>excerpt(content,candidate));
}
