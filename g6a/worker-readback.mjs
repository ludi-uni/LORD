import {createHash} from 'node:crypto';

const sha256=value=>createHash('sha256').update(value,'utf8').digest('hex');
const workerRecord=op=>!Object.hasOwn(op,'role')||op.role==='worker';
const boundary=(text,n)=>Number.isSafeInteger(n)&&n>=0&&n<=text.length&&
  (n===text.length||!/[\uDC00-\uDFFF]/.test(text[n]));

// The audit stores UTF-16 offsets. An earlier read may have started before a
// different file was written. Its tail cannot stand in for a new scan from 0.
function coverage(rows,content,digest){
  let cursor=0,complete=false;
  for(const op of rows){
    if(op.digest!==digest)return 'mismatch';
    if(op.automatic===true||op.batched===true){
      if(op.complete!==true||['offset','end','next'].some(k=>Object.hasOwn(op,k)))return 'invalid';
      complete=true;
      continue;
    }
    const {offset,end,next}=op;
    if(!boundary(content,offset)||!boundary(content,end)||end<offset||
      (end===offset&&end<content.length)||next!==(end===content.length?null:end))return 'invalid';
    if(offset===0)cursor=0;
    if(cursor!==offset){cursor=null;continue;}
    cursor=end;
    if(end===content.length&&op.complete===true)complete=true;
    else if(op.complete===true)return 'invalid';
  }
  return complete?'verified':rows.length?'partial':'missing';
}

// A single worker attempt, supplied by the host. There is no cross-role or
// cross-iteration cache, and neither the report text nor a host read grants
// credit. Only successful mutations reset the boundary for the whole scope.
export function assessWorkerReadback({paths,operations,report,read}){
  const base={reportDigest:typeof report==='string'?sha256(report):null,
    operationsDigest:sha256(JSON.stringify(operations)??''),lastWriteIndex:-1};
  if(!Array.isArray(paths)||!paths.length||!paths.every(p=>typeof p==='string'&&p)||
    new Set(paths).size!==paths.length||!Array.isArray(operations)||typeof report!=='string'||!report.trim()||
    !operations.every(op=>op&&typeof op==='object'&&!Array.isArray(op)&&typeof op.action==='string'))
    return {...base,pass:false,status:'invalid',files:[],missing:[]};

  const written=new Map();
  for(const [i,op]of operations.entries()){
    if(!workerRecord(op)||!['updated','created'].includes(op.action))continue;
    base.lastWriteIndex=i;
    if(!paths.includes(op.path)||typeof op.digest!=='string'||!/^[a-f0-9]{64}$/.test(op.digest))
      return {...base,pass:false,status:'invalid',files:[],missing:[]};
    written.set(op.path,op.digest);
  }
  if(!written.size)return {...base,pass:true,status:'no-write',files:[],missing:[]};
  const after=operations.slice(base.lastWriteIndex+1).filter(op=>workerRecord(op)&&op.action==='read');
  const files=paths.map(path=>{
    const current=read(path);
    const valid=current?.path===path&&typeof current.content==='string'&&current.content.isWellFormed()&&
      current.digest===sha256(current.content);
    const digest=valid?current.digest:null;
    const status=!valid||written.has(path)&&written.get(path)!==digest?'mismatch':
      coverage(after.filter(op=>op.path===path),current.content,digest);
    return {path,digest,status};
  });
  const missing=files.filter(f=>f.status!=='verified').map(f=>f.path);
  const pass=missing.length===0;
  return {...base,pass,status:pass?'verified':'incomplete',files,missing};
}
