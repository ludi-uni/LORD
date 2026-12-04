// Connection boundary for the normal request path.
// Each role (consultation = 相談・計画, workspace = 実装) names its provider separately so that
// a later adapter (e.g. Claude Code) can be added per role. Only providers with an implemented,
// qualified transport may report `ready`; an unknown or unimplemented provider never falls back
// to another one. Status is derived from owner-registered local state only: it must not start
// authentication, read credentials or contact a provider.
export const providers=Object.freeze({
  'openai-codex':Object.freeze({label:'OpenAI Codex',implemented:true})
});
export const defaultProvider='openai-codex';

// Reasons an owner-supplied environment.status() may report.
const statusReasons=new Set(['environment-incomplete','sign-in-required','sign-in-expired','configuration-changed','not-confirmed',
  'account-not-eligible','quota-unavailable','spend-unconfirmed','unsafe-settings']);
// Reasons that need a setup step (rather than a re-check of an existing connection).
const setupStates=new Set(['sign-in-required','environment-incomplete','account-not-eligible','spend-unconfirmed','unsafe-settings']);

export function providerFor(environment,role){
  const chosen=environment?.providers?.[role]??environment?.provider??defaultProvider;
  return typeof chosen==='string'?chosen:'';
}

// environment.status({role}) is optional, owner-supplied and synchronous. It may report that the
// standard Codex sign-in is missing/expired or the qualified configuration changed. Anything other
// than an explicit, recognised value is treated as "not confirmed", never as ready.
export function reported(environment,role){
  if(typeof environment?.status!=='function')return null;
  try{
    const s=environment.status({role});
    if(s&&typeof s==='object'&&s.reason===null)return null;
    if(s&&typeof s==='object'&&statusReasons.has(s.reason))return s.reason;
  }catch{/* unknown */}
  return 'not-confirmed';
}

export function connectionStatus(registration,{role,leaseOk,qualified,targetReady=true,checkedAt=Date.now()}){
  const environment=registration?.environment, provider=providerFor(environment,role), known=providers[provider];
  const base={role,provider,label:known?.label??'未対応の接続先',checkedAt};
  if(!environment)return {...base,state:'setup-required',reason:'environment-not-registered'};
  if(!known||!known.implemented)return {...base,state:'setup-required',reason:'provider-unsupported'};
  // The environment's own, more specific report (e.g. sign-in or spend confirmation) comes first.
  const issue=reported(environment,role);
  if(issue)return {...base,state:setupStates.has(issue)?'setup-required':'reconnect-required',reason:issue};
  if(!leaseOk)return {...base,state:'setup-required',reason:'environment-incomplete'};
  if(qualified!==true)return {...base,state:'reconnect-required',reason:'not-confirmed'};
  if(!targetReady)return {...base,state:'setup-required',reason:'target-not-registered'};
  return {...base,state:'ready',reason:null};
}
