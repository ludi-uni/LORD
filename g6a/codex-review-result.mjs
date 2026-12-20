// A completed message is not necessarily the completed turn's answer.
// Accept only phase-bearing item events scoped to this single request.
const failure='codex-review-result-invalid';
const passive=new Set(['userMessage','reasoning','reasoningSummary']);
const phasesAllowed=new Set(['commentary','partial_answer','final_answer']);
const identifier=v=>typeof v==='string'&&v.trim().length>0;
function safeUsage(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const usage={};
  for(const key of ['inputTokens','outputTokens','cachedInputTokens']){
    if(!Object.hasOwn(value,key))continue;
    if(!Number.isSafeInteger(value[key])||value[key]<0)return null;
    usage[key]=value[key];
  }
  if(usage.cachedInputTokens>usage.inputTokens)return null;
  return usage;
}

export function codexReviewResult(threadId,turnId){
  if(!identifier(threadId)||!identifier(turnId))throw Error(failure);
  let invalid=false,started=false,done=false,answer,usage,success=false;
  const phases=[],completed=new Map(),open=new Map();
  const reject=()=>{invalid=true;};
  const validMessage=item=>phasesAllowed.has(item.phase)&&item.questions==null&&item.delivery==null&&
    typeof item.text==='string'&&item.text.isWellFormed()&&Buffer.byteLength(item.text)<=65536;
  function terminal(turn){
    done=true;
    if(!started||turn.status!=='completed'||turn.error!=null||!Array.isArray(turn.items))return reject();
    success=true;
    if(!answer||open.size)return reject();
    // A summary can repeat the final item. It must not select a different
    // answer or introduce another candidate that wasn't observed.
    const seen=new Set();
    for(const item of turn.items){
      if(!identifier(item?.id)||seen.has(item.id)||item.delivery!=null||
        item.status!=null&&item.status!=='completed')return reject();
      seen.add(item.id);
      if(passive.has(item.type))continue;
      const original=completed.get(item.id);
      if(item.type!=='agentMessage'||!validMessage(item)||original?.type!==item.type||
        original.phase!==item.phase||original.text!==item.text)return reject();
    }
  }
  function observe(event){
    if(done||typeof event?.method!=='string'||Object.hasOwn(event,'id'))return reject();
    const {method,params:p}=event;
    if(method==='turn/started'||method==='turn/completed'){
      if(p?.threadId!==threadId||p.turn?.id!==turnId)return reject();
      if(method==='turn/completed')return terminal(p.turn);
      if(started||p.turn.status!=='inProgress'||p.turn.error!=null)return reject();
      started=true;return;
    }
    // Even an ambiguous answer can have a confirmed usage total. It never
    // turns a rejected review into a successful one.
    if(method==='thread/tokenUsage/updated'){
      if(!started||p?.threadId!==threadId||p.turnId!==turnId)return reject();
      const next=safeUsage(p.tokenUsage?.total);
      if(!next)return reject();
      usage=next;return;
    }
    if(method==='item/started'||method==='item/completed'){
      const item=p?.item;
      if(!started||answer||p?.threadId!==threadId||p.turnId!==turnId||!identifier(item?.id)||
        completed.has(item.id)||item.delivery!=null||(!passive.has(item.type)&&item.type!=='agentMessage'))return reject();
      if(method==='item/started'){
        if(open.has(item.id))return reject();
        open.set(item.id,item.type);return;
      }
      if(open.has(item.id)&&open.get(item.id)!==item.type)return reject();
      open.delete(item.id);
      completed.set(item.id,item);
      if(item.type!=='agentMessage')return;
      if(!validMessage(item))return reject();
      phases.push(item.phase);
      if(item.phase==='final_answer'){
        if(!item.text.trim())return reject();
        answer=item.text;
      }
      return;
    }
    if(/error|async|tool|command|function|mcp/i.test(method))return reject();
    if(p?.threadId!=null&&p.threadId!==threadId||p?.turnId!=null&&p.turnId!==turnId||p?.turn&&p.turn.id!==turnId)return reject();
  }
  return {observe,
    get terminal(){return done;},
    get usage(){return success&&usage?{...usage}:undefined;},
    finish(){
      if(invalid||!done||!success||!answer)throw Error(failure);
      return {text:answer,usage:{...usage},phases:[...phases]};
    }
  };
}
