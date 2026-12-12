const normalize=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();

export function matchesFilter(query,...fields){
  const text=fields.map(normalize).join(' ');
  return normalize(query).split(' ').every(term=>text.includes(term));
}

const ids=value=>Array.isArray(value)?[...new Set(value.filter(id=>typeof id==='string'&&id.length>0&&id.length<=128))]:[];
export function readProjectOrder(raw){
  let stored;
  try{stored=JSON.parse(raw);}catch{/* A malformed preference has no authority over the project list. */}
  return {pinned:ids(stored?.pinned),recent:ids(stored?.recent).slice(0,5)};
}

export function updateProjectOrder(order,id,action){
  if(action==='open')return {...order,recent:[id,...order.recent.filter(value=>value!==id)].slice(0,5)};
  if(action==='pin')return {...order,pinned:[id,...order.pinned.filter(value=>value!==id)]};
  if(action==='unpin')return {...order,pinned:order.pinned.filter(value=>value!==id)};
  return order;
}

export function projectGroups(projects,order,query){
  // Only show projects returned by the current catalog, never cached labels or paths.
  const remaining=new Map(projects.filter(project=>matchesFilter(query,project.name,project.id,project.folder?.path))
    .map(project=>[project.id,project]));
  const take=list=>list.flatMap(id=>{
    const project=remaining.get(id);
    remaining.delete(id);
    return project?[project]:[];
  });
  return {pinned:take(order.pinned),recent:take(order.recent),others:[...remaining.values()]};
}

export function historyEntries(turns,query){
  return turns.map((turn,index)=>({index,input:typeof turn.input==='string'?turn.input:'',reply:typeof turn.reply==='string'?turn.reply:''}))
    .filter(row=>matchesFilter(query,row.input,row.reply)).reverse();
}

export function excerpt(text,query){
  const flat=text.replace(/\s+/gu,' ').trim();
  const needle=normalize(query).split(' ').find(term=>term&&normalize(flat).includes(term));
  const match=needle?normalize(flat).indexOf(needle):0;
  const start=Math.max(0,match-8);
  return (start?'…':'')+flat.slice(start,start+100)+(flat.length>start+100?'…':'');
}

export function appendInstruction(draft,instruction){
  if(typeof instruction!=='string'||!instruction.trim())return draft;
  return draft+(draft&&!draft.endsWith('\n')?'\n':'')+instruction;
}
