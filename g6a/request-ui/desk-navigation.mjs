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
  const boundaries=[];
  const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
  for(const {index} of segmenter.segment(flat))boundaries.push(index);
  const count=boundaries.length;
  boundaries.push(flat.length);

  const composed=flat.normalize('NFKC');
  const lower=composed.toLowerCase();
  const searchable=lower.replace(/\s+/gu,' ').trim();
  let match=-1;
  let matchLength=0;
  for(const term of normalize(query).split(' ')){
    if(!term)continue;
    match=searchable.indexOf(term);
    if(match>=0){
      matchLength=term.length;
      break;
    }
  }

  let start=0;
  if(match>=0){
    const enqueue=(queues,point,source)=>{
      let queue=queues.get(point);
      if(!queue){
        queue={sources:[],offset:0};
        queues.set(point,queue);
      }
      queue.sources.push(source);
    };
    const dequeue=(queues,point)=>{
      const queue=queues.get(point);
      return queue.sources[queue.offset++];
    };

    // Track source graphemes through canonical reordering and composition.
    const localSources=new Map();
    for(let source=0;source<count;source++){
      const grapheme=flat.slice(boundaries[source],boundaries[source+1]);
      for(const point of grapheme.normalize('NFKD'))enqueue(localSources,point,source);
    }
    const orderedSources=new Map();
    for(const point of flat.normalize('NFKD')){
      enqueue(orderedSources,point,dequeue(localSources,point));
    }

    const lowerSources=[];
    for(const point of composed){
      let first=count;
      let last=-1;
      for(const part of point.normalize('NFD')){
        const source=dequeue(orderedSources,part);
        first=Math.min(first,source);
        last=Math.max(last,source);
      }
      const range={first,last};
      const width=point.toLowerCase().length;
      for(let unit=0;unit<width;unit++)lowerSources.push(range);
    }

    // Translate the search span back through whitespace collapse and trim.
    const matchEnd=match+matchLength;
    const trimmedStart=lower.length-lower.trimStart().length;
    const trimmedEnd=lower.trimEnd().length;
    let searchOffset=0;
    let hitStart=count;
    let hitEnd=-1;
    for(const run of lower.matchAll(/\s+|\S+/gu)){
      const from=run.index;
      const to=from+run[0].length;
      if(from<trimmedStart||to>trimmedEnd)continue;
      const whitespace=lower[from]===' '||/\s/u.test(lower[from]);
      const nextOffset=searchOffset+(whitespace?1:to-from);
      if(nextOffset>match&&searchOffset<matchEnd){
        const firstUnit=whitespace?from:from+Math.max(0,match-searchOffset);
        const endUnit=whitespace?to:from+Math.min(to-from,matchEnd-searchOffset);
        for(let unit=firstUnit;unit<endUnit;unit++){
          const {first,last}=lowerSources[unit];
          hitStart=Math.min(hitStart,first);
          hitEnd=Math.max(hitEnd,last);
        }
      }
      searchOffset=nextOffset;
      if(searchOffset>=matchEnd)break;
    }

    const hitLength=hitEnd-hitStart+1;
    start=hitStart-Math.min(hitStart,8,Math.max(0,100-hitLength));
  }

  const end=Math.min(count,start+100);
  return (start?'…':'')+flat.slice(boundaries[start],boundaries[end])+(end<count?'…':'');
}

export function appendInstruction(draft,instruction){
  if(typeof instruction!=='string'||!instruction.trim())return draft;
  return draft+(draft&&!draft.endsWith('\n')?'\n':'')+instruction;
}

export function shouldSyncProjectOrder(event, storageArea, key, temporary) {
  return (
    temporary === false &&
    event.storageArea === storageArea &&
    (event.key === null || event.key === key)
  );
}
