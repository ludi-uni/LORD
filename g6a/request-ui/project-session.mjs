// This session belongs to one mounted request desk. No browser storage or server writes.
export function createProjectSession(){
  const drafts=new Map();
  const listeners=new Set();
  const notify=()=>{for(const listener of listeners)listener();};
  return {
    projectId:null,
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    read(id){return drafts.get(id);},
    update(id,values){
      const next={...drafts.get(id),...values};drafts.set(id,next);notify();return next;
    },
    clearTextIfCurrent(id,snapshot,nextDraft=snapshot){
      if(!snapshot||drafts.get(id)!==snapshot)return null;
      const next={...nextDraft,text:''};drafts.set(id,next);notify();return next;
    },
    reset(){drafts.clear();this.projectId=null;notify();}
  };
}

// Folder switch demotes the draft to read-only and clears every current stage to 'none'.
export function draftForFolder(draft,binding,stageRoles){
  if(draft==null)return draft;
  if(draft.binding===binding)return draft;
  const keys=Array.isArray(stageRoles)?stageRoles:Object.keys(stageRoles||{});
  const stageAccess={};
  for(const key of keys)stageAccess[key]='none';
  return {...draft,binding,access:'read',stageAccess,...(draft.reviewFiles!==undefined?{reviewFiles:'',batchReads:false}:{}),...(draft.stageFileActions?{stageFileActions:{planner:[],worker:[]}}:{})};
}

export function writableProjectRole(role,plannerCanEdit){
  return role==='worker'||(role==='planner'&&plannerCanEdit===true);
}

export function projectDraft(stored,project){
  const roles=Object.keys(project.roles);
  const recipients=Object.fromEntries(roles.map(role=>[role,JSON.stringify([project.roles[role],project.roleModels?.[role]??null])]));
  const binding=project.folder?.bindingId??null;
  const draft=draftForFolder(stored,binding,roles);
  const sameRecipients=stored?.recipients&&Object.keys(stored.recipients).length===roles.length&&roles.every(role=>stored.recipients[role]===recipients[role]);
  const permissionGeneration=project.permissionGeneration??0;
  const knownGeneration=Number.isSafeInteger(stored?.permissionGeneration)&&stored.permissionGeneration>=0;
  const sameGeneration=knownGeneration&&stored.permissionGeneration===permissionGeneration;
  if(draft&&draft===stored&&sameRecipients&&sameGeneration)return stored;
  // A single observed assignment change identifies the affected roles. Across a gap,
  // even an identical recipient may have lost and regained the assignment.
  const observedChange=knownGeneration&&permissionGeneration===stored.permissionGeneration+1&&stored.recipients&&!sameRecipients;
  const retainMatching=sameGeneration||observedChange;
  const stageAccess=Object.fromEntries(roles.map(role=>{
    const value=stored?(retainMatching&&stored.recipients?.[role]===recipients[role]?draft.stageAccess?.[role]:null):project.stageAccessDefaults?.[role];
    return [role,project.folder?.trusted&&(value==='read'||writableProjectRole(role,!!project.normalPermissionId)&&value==='edit')?value:'none'];
  }));
  const stageFileActions=Object.fromEntries(['planner','worker'].map(role=>{
    const selected=stored?(sameGeneration&&stored.binding===binding&&sameRecipients?stored.stageFileActions?.[role]:null):project.fileActionDefaults?.[role];
    return [role,stageAccess[role]==='edit'&&project.normalPermissionId&&Array.isArray(selected)?[...selected]:[]];
  }));
  return {text:'',access:'edit',...draft,binding,permissionGeneration,recipients,stageAccess,stageFileActions,
    ...(stored?.reviewFiles!==undefined?{reviewFiles:'',batchReads:false}:{}),
    ...(stored?.alternative?{alternative:undefined}:{})};
}

export function reviewFileSelection(text,batchReads=false){
  if(typeof text!=='string')return {};
  const paths=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  if(!paths.length||paths.length>32)return {error:'照合するファイルを1～32件指定してください。'};
  if(new Set(paths).size!==paths.length)return {error:'重複したパスを除いてください。'};
  return batchReads===true?{paths,batchReads:true}:{paths};
}

export function pollProjectRuns(refresh,{set=setTimeout,clear=clearTimeout}={}){
  const controller=new AbortController();
  let timer=null,pending=false,queued=false,queuedExplicit=false,revision=0;
  async function update(background){
    pending=true;
    const started=revision;
    const current=()=>!controller.signal.aborted&&revision===started;
    const running=await refresh(controller.signal,background,current);
    pending=false;
    if(controller.signal.aborted)return;
    if(queued){
      const nextBackground=!queuedExplicit;
      queued=false;queuedExplicit=false;
      void update(nextBackground);
    }else if(running)timer=set(()=>request(true),1500);
  }
  function request(background){
    if(controller.signal.aborted)return;
    if(timer!==null){clear(timer);timer=null;}
    if(!background)revision++;
    if(pending){
      queued=true;
      if(!background)queuedExplicit=true;
    }else void update(background);
  }
  void update(false);
  return {request,stop(){controller.abort();if(timer!==null)clear(timer);}};
}
