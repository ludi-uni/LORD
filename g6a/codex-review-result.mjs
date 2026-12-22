// A completed message is not necessarily the completed turn's answer.
// Accept only phase-bearing item events scoped to this single request.
import {isDeepStrictEqual} from 'node:util';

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
  if(usage.cachedInputTokens!==undefined&&(usage.inputTokens===undefined||usage.cachedInputTokens>usage.inputTokens))return null;
  return usage;
}

// With no registered servers, the CLI can still emit item notifications
// for its two local, empty indexes. They cannot authorize a tool, contribute
// evidence, or become an answer. Match the entire observed shape, including
// the absence of any app, environment, target, metadata or returned data.
const emptyIndexes=new Map([
  ['list_mcp_resources','{"resources":[]}'],
  ['list_mcp_resource_templates','{"resourceTemplates":[]}']
]);
const time=value=>Number.isSafeInteger(value)&&value>=0;
function emptyIndexItem(item,finished){
  const text=emptyIndexes.get(item.tool);
  if(!text||!time(item.startedAtMs))return false;
  if(finished&&(!time(item.completedAtMs)||item.completedAtMs<item.startedAtMs||!time(item.durationMs)))return false;
  return isDeepStrictEqual(item,{
    type:'mcpToolCall',id:item.id,server:'codex',tool:item.tool,arguments:{},
    environmentId:null,appContext:null,mcpAppUi:null,pluginId:null,readOnlyHint:null,error:null,
    status:finished?'completed':'inProgress',startedAtMs:item.startedAtMs,
    completedAtMs:finished?item.completedAtMs:null,durationMs:finished?item.durationMs:null,
    result:finished?{content:[{type:'text',text}],structuredContent:null,_meta:null}:null
  });
}

export function codexReviewResult(threadId,turnId,{onUsage,emptyMcpRegistry=false}={}){
  if(!identifier(threadId)||!identifier(turnId))throw Error(failure);
  let code,started=false,done=false,answer,usage,success=false,unreliableUsage=false;
  const phases=[],completed=new Map(),open=new Map();
  const reject=next=>{
    if(['scope-mismatch','usage-invalid','protocol-error','inventory-invalid','unexpected-item'].includes(next))unreliableUsage=true;
    code??=next;
  };
  const validMessage=item=>phasesAllowed.has(item.phase)&&item.questions==null&&item.delivery==null&&
    typeof item.text==='string'&&item.text.isWellFormed()&&Buffer.byteLength(item.text)<=65536;
  const scoped=p=>p?.threadId===threadId&&p.turnId===turnId;
  function terminal(turn){
    done=true;
    if(!started)return reject('turn-incomplete');
    if(turn.status!=='completed'||turn.error!=null)return reject('turn-failed');
    if(!Array.isArray(turn.items))return reject('protocol-error');
    success=true;
    if([...open.values()].some(entry=>entry.type==='mcpToolCall'))return reject('inventory-invalid');
    if(open.size)return reject('turn-incomplete');
    if(!answer)return reject('final-missing');
    const seen=new Set();
    for(const item of turn.items){
      if(!identifier(item?.id)||seen.has(item.id)||item.delivery!=null||item.status!=null&&item.status!=='completed')return reject('summary-mismatch');
      seen.add(item.id);
      const original=completed.get(item.id);
      if(item.type==='mcpToolCall'){
        if(!emptyMcpRegistry||!isDeepStrictEqual(original,item))return reject('inventory-invalid');
        continue;
      }
      if(passive.has(item.type)&&(!original||original.type===item.type))continue;
      if(item.type!=='agentMessage'||!validMessage(item)||original?.type!==item.type||original.phase!==item.phase||original.text!==item.text)return reject('summary-mismatch');
    }
  }
  function observe(event){
    if(done||typeof event?.method!=='string'||Object.hasOwn(event,'id'))return reject('protocol-error');
    const {method,params:p}=event;
    if(method==='turn/started'||method==='turn/completed'){
      if(p?.threadId!==threadId||p.turn?.id!==turnId)return reject('scope-mismatch');
      if(method==='turn/completed')return terminal(p.turn);
      if(started||p.turn.status!=='inProgress'||p.turn.error!=null)return reject('protocol-error');
      started=true;return;
    }
    if(method==='thread/tokenUsage/updated'){
      if(!started)return reject('turn-incomplete');
      if(!scoped(p))return reject('scope-mismatch');
      const next=safeUsage(p.tokenUsage?.total);
      if(!next||usage&&Object.keys(usage).some(key=>next[key]===undefined||next[key]<usage[key]))return reject('usage-invalid');
      if(!unreliableUsage&&Object.keys(next).length){
        // The last response is observational only. Only the cumulative total can settle usage.
        usage=next;onUsage?.({...usage},safeUsage(p.tokenUsage?.last));
      }
      return;
    }
    if(method==='item/started'||method==='item/completed'){
      const item=p?.item;
      if(!started)return reject('turn-incomplete');
      if(!scoped(p))return reject('scope-mismatch');
      if(answer)return reject('final-ambiguous');
      if(!identifier(item?.id)||completed.has(item.id)||item.delivery!=null)return reject('protocol-error');
      const prior=open.get(item.id);
      if(item.type==='mcpToolCall'||prior?.type==='mcpToolCall'){
        const finished=method==='item/completed';
        if(emptyMcpRegistry!==true||item.type!=='mcpToolCall'||!emptyIndexItem(item,finished))return reject('inventory-invalid');
        if(!finished){
          if(prior)return reject('inventory-invalid');
          open.set(item.id,item);
        }else{
          if(prior?.type!==item.type||prior.tool!==item.tool||prior.startedAtMs!==item.startedAtMs)return reject('inventory-invalid');
          open.delete(item.id);
          completed.set(item.id,item);
        }
        return;
      }
      if(!passive.has(item.type)&&item.type!=='agentMessage')return reject('unexpected-item');
      if(method==='item/started'){
        if(open.has(item.id))return reject('protocol-error');
        open.set(item.id,item);return;
      }
      if(prior&&prior.type!==item.type)return reject('protocol-error');
      if(item.status!=null&&item.status!=='completed')return reject('final-invalid');
      open.delete(item.id);completed.set(item.id,item);
      if(item.type!=='agentMessage')return;
      if(!validMessage(item))return reject('final-invalid');
      phases.push(item.phase);
      if(item.phase==='final_answer'){
        if(!item.text.trim())return reject('final-invalid');
        answer=item.text;
      }
      return;
    }
    if(/error|async|tool|command|function|mcp/i.test(method))return reject('provider-error');
    if(p?.threadId!=null&&p.threadId!==threadId||p?.turnId!=null&&p.turnId!==turnId||p?.turn&&p.turn.id!==turnId)return reject('scope-mismatch');
  }
  return {observe,
    get terminal(){return done;},
    // A completed, scoped turn can have reliable usage even if its answer was rejected.
    get code(){return code;},
    get usage(){return success&&!unreliableUsage&&usage?{...usage}:undefined;},
    finish(){
      if(code||!done||!success||!answer)throw Error(failure);
      return {text:answer,usage:{...(usage??{})},phases:[...phases]};
    }
  };
}
