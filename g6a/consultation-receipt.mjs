export class ConsultationFailure extends Error {
  constructor(outcome,cause){
    super(cause instanceof Error?cause.message:'Consultation failed',{cause});
    this.outcome=outcome;
  }
}

// Each invocation owns its delivery evidence, including exceptions during cleanup.
export function consultationTurn(run){
  let outcome='not-sent';
  const stage={dispatch(){outcome='unknown';},received(){outcome='reply-unavailable';}};
  const fail=error=>{throw error instanceof ConsultationFailure?error:new ConsultationFailure(outcome,error);};
  try{
    const result=run(stage);
    return result instanceof Promise?result.catch(fail):result;
  }catch(error){return fail(error);}
}

// Delivery and local Job settlement are separate facts, scoped to this invocation.
export async function supervisedConsultationTurn(attempt,boundary,run){
  let outcome='not-sent',closure={kind:'not-started'};
  try{
    return await run({...boundary,
      contact(){boundary.contact();closure=null;}, // committed before the supervisor can launch
      beforeRequest(){boundary.beforeRequest();outcome='unknown';},
      terminal(){outcome='reply-unavailable';boundary.terminal();},
      failedArea(area){
        // The transport supplies the bound Job proof only after the lease accepts it.
        if(area?.kind==='windows-job-v1'&&area.active===0)closure=area;
      }
    });
  }catch(cause){
    const error=new ConsultationFailure(outcome,cause);
    if(outcome==='not-sent'&&closure)error.preDispatchStop={attempt,closure};
    throw error;
  }
}
