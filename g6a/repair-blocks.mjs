// Host-only repair instructions. An operation is tied to a gap in the
// first inspected file, never to an offset supplied by a candidate.
const shape=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).sort().join(',')===keys;
const line=s=>typeof s==='string'&&s.isWellFormed()&&!/[\r\n\0\u2028\u2029]/.test(s)&&Buffer.byteLength(s)<=1024;
const bounded=n=>Number.isSafeInteger(n)&&n>0&&n<=128;

export function validBlockEdits(edits,paths,wholeLines,testTitles){
  if(!Array.isArray(edits)||!edits.length||edits.length>32)return false;
  const gaps=new Set(),sources=new Set();
  let count=0;
  for(const op of edits){
    if(!shape(op,'after,before,parts,path')||!paths.includes(op.path)||testTitles.some(t=>t.path===op.path)||
      (op.after===null&&op.before===null)||
      ![op.after,op.before].every(s=>s===null||line(s))||!Array.isArray(op.parts)||!op.parts.length)return false;
    const editable=new Set(wholeLines.filter(e=>e.path===op.path).map(e=>e.before));
    const gap=JSON.stringify([op.path,op.after,op.before]);
    if(gaps.has(gap)||editable.has(op.after)||editable.has(op.before))return false;
    gaps.add(gap);
    for(const part of op.parts){
      if(++count>32)return false;
      if(shape(part,'insertLines')&&bounded(part.insertLines))continue;
      if(!shape(part,'move')||!Array.isArray(part.move)||!bounded(part.move.length)||
        !Array.from(part.move).every(s=>line(s)&&!editable.has(s))||!part.move.some(s=>s.trim()))return false;
      const source=JSON.stringify([op.path,part.move]);
      if(sources.has(source))return false;
      sources.add(source);
    }
  }
  return true;
}

// Match entire source lines, keeping the original terminators for the proof.
// Searching a delimited string also finds overlapping occurrences.
const rows=text=>text?text.split(/(?<=\n)/):[];
const body=s=>s.endsWith('\r\n')?s.slice(0,-2):s.endsWith('\n')?s.slice(0,-1):s;
const ending=s=>s.slice(body(s).length);
const unknown={status:'unknown'};

function blockStarts(lines,block){
  const needle='\n'+block.join('\n')+'\n';
  const starts=[];
  let index=0,pos=0;
  for(let at=lines.indexOf(needle);at>=0&&starts.length<2;at=lines.indexOf(needle,at+1)){
    while(pos<at)if(lines[pos++]==='\n')index++;
    starts.push(index);
  }
  return starts;
}

function gapIndex(lines,{after,before}){
  let found=-1;
  for(let i=0;i<=lines.length;i++){
    if((lines[i-1]??null)!==after||(lines[i]??null)!==before)continue;
    if(found>=0)return -1;
    found=i;
  }
  return found;
}

// Resolve everything against the same origin before changing any index.
// Conflicting operations and ambiguous origins never pick the first match.
function layout(old,original,edits){
  const indexed='\n'+original.join('\n')+'\n',gaps=new Map(),moved=new Set();
  for(const edit of edits){
    const at=gapIndex(original,edit);
    if(at<0||gaps.has(at)||(at>0&&!ending(old[at-1])))return null;
    const target=[];
    gaps.set(at,target);
    for(const part of edit.parts){
      if(part.move){
        const matches=blockStarts(indexed,part.move);
        if(matches.length!==1)return null;
        const [from]=matches;
        for(let i=from;i<from+part.move.length;i++){
          if(moved.has(i)||!ending(old[i]))return null;
          moved.add(i);
        }
        target.push({from,block:part.move});
      }else{
        const eol=ending(old[at-1]??old[at])||'\n';
        target.push({count:part.insertLines,eol});
      }
    }
  }
  for(const at of gaps.keys())if(moved.has(at-1)||moved.has(at))return null;
  return {gaps,moved};
}

export function inspectBlocks(before,after,allowed,edits,offset){
  const old=rows(before),next=rows(after),original=old.map(body);
  const plan=layout(old,original,edits);
  if(!plan)return unknown;
  const {gaps,moved}=plan,placed=[];
  const counts=new Map(allowed.map(s=>[s,0]));
  for(const s of original)if(counts.has(s))counts.set(s,counts.get(s)+1);
  let cursor=0,ambiguous=false;
  const violation=at=>({status:'violation',line:offset+at+1});
  for(let i=0;i<=old.length;i++){
    for(const part of gaps.get(i)??[]){
      if(part.block){
        placed.push({at:cursor,block:part.block});
        for(let j=0;j<part.block.length;j++){
          if(next[cursor]!==old[part.from+j])return violation(cursor);
          cursor++;
        }
      }else{
        const start=cursor;
        let nonempty=false;
        for(let j=0;j<part.count;j++){
          const added=next[cursor];
          if(!added||ending(added)!==part.eol||/[\r\0\u2028\u2029]/.test(body(added)))return violation(cursor);
          if(body(added).trim())nonempty=true;
          cursor++;
        }
        if(!nonempty)return violation(start);
      }
    }
    if(i===old.length||moved.has(i))continue;
    const row=next[cursor];
    if(old[i]!==row){
      const count=counts.get(original[i]);
      if(!count||!row||ending(old[i])!==ending(row)||!body(row).trim()||
        /[\r\0\u2028\u2029]/.test(body(row)))return violation(cursor);
      if(count!==1)ambiguous=true;
    }
    cursor++;
  }
  if(cursor!==next.length)return violation(cursor);
  // A permitted insertion or replacement must not leave an extra moved copy.
  if(placed.length){
    const current='\n'+next.map(body).join('\n')+'\n';
    for(const {block,at} of placed){
      const extra=blockStarts(current,block).find(i=>i!==at);
      if(extra!==undefined)return violation(extra);
    }
  }
  return ambiguous?unknown:null;
}
