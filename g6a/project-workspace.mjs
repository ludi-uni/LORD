import {createHash,randomUUID} from 'node:crypto';
import {inspectGoalSchema} from './goal-migrations.mjs';
import {createGoalStore,GoalStoreError} from './goal-store.mjs';
import {isWorkspaceObject,projectWorkspaceSql,recognizedWorkspace} from './project-workspace-schema.mjs';
import {ConsultationFailure} from './consultation-receipt.mjs';
import {publicProjectReference} from './dialog-b3.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const missing='参照先をこのプロジェクト内で確認できません。';
const stale='最新の版を取り直してから操作してください。';

class WorkspaceError extends Error {
  constructor(message,status=409) {super(message); this.status=status;}
}
function need(condition,message=missing,status=404) {
  if (!condition) throw new WorkspaceError(message,status);
}
function exact(value,keys) {
  need(value && Object.getPrototypeOf(value)===Object.prototype &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key)),'入力を確認してください。',400);
}
function text(value,max) {
  need(typeof value==='string' && value.trim() && Buffer.byteLength(value)<=max,'入力の長さを確認してください。',400);
  return value.trim();
}
const safePreview=(value,max=420)=>typeof value==='string'?[...value].slice(0,max).join(''):'';

function workspaceObjects(db) {
  return db.prepare(`SELECT type,name,tbl_name,sql FROM main.sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name`).all().filter(isWorkspaceObject);
}
export function projectWorkspaceReady(db) {
  if (db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1 ||
      inspectGoalSchema(db).status!=='ready' || !recognizedWorkspace(workspaceObjects(db))) return false;
  const rows=db.prepare('SELECT version FROM main.project_workspace_schema').all();
  return rows.length===1 && rows[0].version===1;
}
export function migrateProjectWorkspace(db) {
  if (db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1) throw Error('workspace requires foreign keys');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (inspectGoalSchema(db).status!=='ready') throw Error('workspace requires a migrated GOAL database');
    for (const table of ['requests','request_members','b3Chat','b3Draft','b3Turn','normal_workspace_requests']) {
      if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=? AND type='table'").get(table)) {
        throw Error('workspace requires the normal consultation schema');
      }
    }
    if (!projectWorkspaceReady(db)) {
      if (workspaceObjects(db).length) throw Error('unknown project workspace schema');
      const occupied=db.prepare(`SELECT (EXISTS(SELECT 1 FROM slot) OR EXISTS(SELECT 1 FROM jobs
        WHERE state IN ('running','approved')) OR EXISTS(SELECT 1 FROM attempts
        WHERE state IN ('reserved','sending','unknown'))) AS busy`).get().busy;
      const lanes=db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='orch_normal_lanes'").get();
      if (occupied || (lanes && db.prepare('SELECT 1 FROM orch_normal_lanes LIMIT 1').get())) throw Error('workspace migration requires an idle database');
      db.exec(projectWorkspaceSql);
      db.exec('INSERT INTO project_workspace_schema VALUES(1)');
    }
    if (!projectWorkspaceReady(db) || db.prepare('PRAGMA main.foreign_key_check').get() ||
        db.prepare('PRAGMA main.integrity_check').get().integrity_check!=='ok') throw Error('invalid project workspace schema or data');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function projectWorkspace(c,consultation,{orchestration=null}={}) {
  if (!consultation || !projectWorkspaceReady(c.db)) return null;
  const goals=createGoalStore(c.db,{persistence:true});
  const one=(sql,...args)=>c.db.prepare(sql).get(...args);
  const all=(sql,...args)=>c.db.prepare(sql).all(...args);
  const put=(sql,...args)=>c.db.prepare(sql).run(...args);
  const time=()=>Date.now();
  function project(id) {
    const row=one('SELECT data FROM orch_projects WHERE id=?',id);
    need(row);
    return JSON.parse(row.data);
  }
  function session(projectId,dialogId) {
    const row=one(`SELECT r.request_id AS requestId,r.title FROM project_workspace_requests r
      JOIN request_members m ON m.request_id=r.request_id AND m.kind='dialog'
      JOIN b3Chat d ON d.id=m.record_id WHERE r.project_id=? AND d.id=?`,projectId,dialogId);
    need(row);
    return row;
  }
  function dialogOwner(dialogId) {
    return one(`SELECT m.request_id AS requestId FROM request_members m
      JOIN b3Chat d ON d.id=m.record_id WHERE m.kind='dialog' AND d.id=?`,dialogId)?.requestId;
  }
  function dialog(projectId,id) {
    session(projectId,id);
    const view=consultation.list(id).find(row=>row.id===id);
    need(view);
    const revisions=all('SELECT rev,raw,digest FROM b3Draft WHERE id=? ORDER BY rev',id)
      .map(row=>({rev:row.rev,digest:row.digest,title:safePreview(JSON.parse(row.raw).goal,90)}));
    const verified=new Set(all("SELECT t.seq FROM b3Turn t JOIN attempts a ON a.a=t.a WHERE t.id=? AND a.state='verified'",id)
      .map(row=>row.seq));
    return {id,turns:view.turns.map(turn=>({...turn,verified:verified.has(turn.seq)})),revisions,nextSeq:one('SELECT count(*) AS n FROM b3Turn WHERE id=?',id).n,
      canSend:!!view.canSend && availability(projectId).canSend};
  }
  function availability(projectId) {
    const p=project(projectId), state=consultation.availability();
    const row=one("SELECT classes FROM orch_connections WHERE id='codex'");
    const allowed=p.classification==='oss' && Array.isArray(p.allowed) && p.allowed.includes('codex') &&
      row && JSON.parse(row.classes).includes('oss');
    return {canSend:!!(state.canSend&&allowed),fundingMode:state.fundingMode,
      reason:allowed?(state.reason??null):'このプロジェクトでは PUBLIC 相談の送信先 Codex が許可されていません。'};
  }
  function createSession(projectId,body) {
    exact(body,['title','key']);
    const title=text(body.title,160);
    need(typeof body.key==='string' && uuid.test(body.key),'作成キーを確認してください。',400);
    project(projectId);
    const prior=one(`SELECT r.title,m.record_id AS id FROM project_workspace_requests r JOIN request_members m
      ON m.request_id=r.request_id AND m.kind='dialog' WHERE r.project_id=? AND r.operation_key=?
      ORDER BY m.recorded_at,m.record_id LIMIT 1`,projectId,body.key);
    if (prior) {
      need(prior.title===title && prior.id,'同じ作成キーに異なる内容が指定されました。',409);
      return {id:prior.id};
    }
    return consultation.create(({requestId})=>{
      need(requestId);
      put('INSERT INTO project_workspace_requests VALUES(?,?,?,?,?)',requestId,projectId,title,body.key,time());
    });
  }
  function linkSession(projectId,body) {
    exact(body,['dialogId']);
    return c.tx(()=>{
      project(projectId);
      const request=dialogOwner(body.dialogId);
      need(request);
      const current=one('SELECT project_id FROM project_workspace_requests WHERE request_id=?',request);
      if (current) need(current.project_id===projectId);
      else put('INSERT INTO project_workspace_requests VALUES(?,?,?,?,?)',request,projectId,'既存の相談',null,time());
      return {id:body.dialogId};
    });
  }
  const decisionRows=(projectId,id)=>all(`SELECT id,revision AS generation,status,origin,request_id AS requestId,
    dialog_id AS dialogId,turn_seq AS turn,text,created_at AS createdAt FROM project_workspace_decisions
    WHERE project_id=? AND id=? ORDER BY revision DESC`,projectId,id);
  function decisions(projectId) {
    return all('SELECT id,max(created_at) AS latest FROM project_workspace_decisions WHERE project_id=? GROUP BY id ORDER BY latest DESC,id',projectId)
      .map(({id})=>{
        const history=decisionRows(projectId,id), effective=history.find(r=>r.status!=='proposed');
        return {...history[0],adopted:effective?.status==='adopted'?effective:null,history};
      });
  }
  function insertDecision(projectId,row) {
    put('INSERT INTO project_workspace_decisions VALUES(?,?,?,?,?,?,?,?,?,?)',
      projectId,row.id,row.generation,row.status,row.origin,row.requestId,row.dialogId,row.turn,row.text,time());
    return row;
  }
  function propose(projectId,body) {
    const byAI=body && Object.hasOwn(body,'turn');
    exact(body,['dialogId',byAI?'turn':'text']);
    return c.tx(()=>{
      const {requestId}=session(projectId,body.dialogId);
      let value;
      if (byAI) {
        need(Number.isSafeInteger(body.turn)&&body.turn>=0,'相談ターンを確認してください。',400);
        const turn=one(`SELECT t.reply FROM b3Turn t JOIN attempts a ON a.a=t.a
          WHERE t.id=? AND t.seq=? AND a.state='verified'`,body.dialogId,body.turn);
        need(turn?.reply);
        value=text(turn.reply,12000);
      } else value=text(body.text,12000);
      return insertDecision(projectId,{id:randomUUID(),generation:1,status:'proposed',origin:byAI?'ai':'human',
        requestId,dialogId:body.dialogId,turn:byAI?body.turn:null,text:value});
    });
  }
  function updateDecision(projectId,id,body) {
    exact(body,body?.action==='correct'?['generation','action','text']:['generation','action']);
    return c.tx(()=>{
      const [prior]=decisionRows(projectId,id);
      need(prior);
      need(prior.generation===body.generation,stale,409);
      const transition={adopt:'adopted',revoke:'revoked',correct:'proposed'}[body.action];
      need(['adopt','revoke','correct'].includes(body.action) && prior.status!=='revoked' &&
        (body.action!=='adopt'||prior.status==='proposed'),'決定の状態を確認してください。',409);
      const revised=body.action==='correct'?{text:text(body.text,12000),origin:'human',turn:null}:{};
      return insertDecision(projectId,{...prior,...revised,generation:prior.generation+1,status:transition});
    });
  }
  function specifications(projectId) {
    return all(`SELECT id,generation,revision,dialog_id AS dialogId,digest,title,body FROM project_workspace_specs
      WHERE project_id=? ORDER BY generation DESC`,projectId)
      .map((row,index)=>({...row,body:JSON.parse(row.body),status:index===0?'adopted':'historical'}));
  }
  function adoptSpecification(projectId,body) {
    exact(body,['dialogId','revision','generation']);
    return c.tx(()=>{
      const {requestId}=session(projectId,body.dialogId);
      const row=one('SELECT raw,digest FROM b3Draft WHERE id=? AND rev=?',body.dialogId,body.revision);
      need(row && digest(row.raw)===row.digest);
      const current=specifications(projectId)[0];
      if (current?.dialogId===body.dialogId&&current.revision===body.revision) return current;
      need((current?.generation??0)===body.generation,stale,409);
      need(!one('SELECT 1 FROM project_workspace_specs WHERE project_id=? AND dialog_id=? AND revision=?',
        projectId,body.dialogId,body.revision),'過去版を採用するには相談から新しい版を作成してください。',409);
      const proposal=JSON.parse(row.raw);
      need(proposal.ready===true && typeof proposal.goal==='string' && Array.isArray(proposal.requirements),'仕様候補を確認してください。',400);
      const id=randomUUID();
      put('INSERT INTO project_workspace_specs VALUES (?,?,?,?,?,?,?,?,?,?)',projectId,id,(current?.generation??0)+1,
        requestId,body.dialogId,body.revision,row.digest,safePreview(proposal.goal,90),row.raw,time());
      return specifications(projectId)[0];
    });
  }
  function saveGoal(projectId,id,body) {
    const keys=['dialogId','body','decisionIds','specificationId'];
    exact(body,id?[...keys,'generation']:keys);
    need(Array.isArray(body.decisionIds)&&body.decisionIds.length<=32,'決定の参照を確認してください。',400);
    for (const input of body.decisionIds) {
      exact(input,['id','revision']);
      need(typeof input.id==='string'&&uuid.test(input.id)&&Number.isSafeInteger(input.revision)&&input.revision>0,
        '決定の版を確認してください。',400);
    }
    need(new Set(body.decisionIds.map(ref=>ref.id)).size===body.decisionIds.length,'決定の参照が重複しています。',400);
    const recordSource=({id:goalId,revision})=>{
      const {requestId}=session(projectId,body.dialogId);
      const specification=body.specificationId;
      if (specification!==null) need(specifications(projectId)[0]?.id===specification);
      put('INSERT INTO project_workspace_goal_sources VALUES(?,?,?,?,?,?)',projectId,goalId,revision,requestId,body.dialogId,specification);
      for (const selected of body.decisionIds) {
        const effective=decisionRows(projectId,selected.id).find(row=>row.status!=='proposed');
        need(effective?.status==='adopted');
        need(effective.generation===selected.revision,stale,409);
        put('INSERT INTO project_workspace_goal_decisions VALUES(?,?,?,?,?)',projectId,goalId,revision,selected.id,effective.generation);
      }
    };
    return id?goals.reviseGoal(projectId,id,body.generation,body.body,{recordSource}):
      goals.createGoal(projectId,body.body,{recordSource});
  }
  function goalSources(projectId,id) {
    return all(`SELECT goal_revision AS revision,dialog_id AS dialogId,specification_id AS specificationId
      FROM project_workspace_goal_sources WHERE project_id=? AND goal_id=? ORDER BY goal_revision`,projectId,id)
      .map(row=>({...row,decisions:all(`SELECT decision_id AS id,decision_revision AS revision
        FROM project_workspace_goal_decisions WHERE project_id=? AND goal_id=? AND goal_revision=? ORDER BY decision_id`,
      projectId,id,row.revision)}));
  }
  function projections(projectId) {
    const visibleGoals=goals.listGoals(projectId).map(g=>({...goals.getGoal(projectId,g.id),sources:goalSources(projectId,g.id)}));
    const runs=all(`SELECT r.id,j.state,r.created,r.reason FROM orch_runs r JOIN jobs j USING(id) WHERE r.project=?
      UNION ALL
      SELECT j.id,j.state,coalesce(j.approvedAt,w.created_at) AS created,NULL AS reason
      FROM normal_workspace_requests n JOIN project_workspace_requests w ON w.request_id=n.request JOIN jobs j ON j.id=n.job
      WHERE w.project_id=? AND NOT EXISTS(SELECT 1 FROM orch_runs other WHERE other.id=j.id)
      ORDER BY created DESC,id LIMIT 100`,projectId,projectId);
    const artifacts=all(`SELECT i.j AS id,i.digest,j.state FROM inbox i JOIN jobs j ON j.id=i.j
      WHERE i.kind='delivery' AND i.digest IS NOT NULL AND (
        EXISTS(SELECT 1 FROM orch_runs r WHERE r.id=i.j AND r.project=?) OR
        EXISTS(SELECT 1 FROM normal_workspace_requests n JOIN project_workspace_requests w ON w.request_id=n.request
          WHERE n.job=i.j AND w.project_id=? AND NOT EXISTS(SELECT 1 FROM orch_runs other WHERE other.id=i.j)))
      ORDER BY i.j LIMIT 100`,projectId,projectId).map(row=>({...row,title:'納品・検収記録 '+row.id,
        deliveryConfirmed:row.state==='delivered'&&hasReceipt(row)}));
    if(orchestration){
      for(const row of all(`SELECT r.id,i.digest,j.state FROM orch_runs r JOIN jobs j USING(id)
        JOIN inbox i ON i.j=r.id AND i.kind='goal-delivery'
        WHERE r.project=? AND j.state='completed' ORDER BY r.created DESC LIMIT 100`,projectId)){
        const check=orchestration.view(row.id).acceptance;
        if(check?.delivered===true&&check.record?.digest===row.digest){
          artifacts.push({...row,title:'独立検収・納品記録 '+row.id,deliveryConfirmed:hasReceipt(row)});
        }
      }
    }
    // Review records and accepted task outputs below are not Inbox deliveries.
    const visibleDeliveryCount=artifacts.filter(item=>item.deliveryConfirmed).length;
    const hasReviews=one("SELECT 1 FROM sqlite_schema WHERE name='orch_goal_runs' AND type='table'");
    if (hasReviews) {
      for (const row of all(`SELECT g.run AS id,g.review,g.state FROM orch_goal_runs g JOIN orch_runs r ON r.id=g.run
        WHERE r.project=? AND g.review IS NOT NULL ORDER BY r.created DESC LIMIT 100`,projectId)) {
        let result;
        try {result=JSON.parse(row.review);} catch {/* retain the record digest without claiming a verdict */}
        let counts;
        if (Array.isArray(result?.criteria)) {
          counts={verified:0,unmet:0,unverifiable:0};
          for (const criterion of result.criteria) {
            if (Object.hasOwn(counts,criterion?.status)) counts[criterion.status]++;
          }
        }
        artifacts.push({id:row.id,title:'独立レビュー記録 '+row.id,state:row.state,
          digest:digest(row.review),kind:'review',counts});
      }
    }
    return {goals:visibleGoals,runs,artifacts,visibleDeliveryCount};
  }
  function hasReceipt(row){
    return typeof row.digest==='string'&&row.digest.trim().length>0;
  }
  function references({decisions,specifications,goals,runs,artifacts}) {
    const ref=(kind,id,revision,status,title,value)=>{
      const payload=safePreview(value,420);
      return {kind,id,revision,digest:digest(JSON.stringify({kind,id,revision,status,title,text:payload})),status,title,text:payload};
    };
    return [
      ...decisions.flatMap(d=>d.adopted?[ref('decision',d.id,d.adopted.generation,'adopted','決定事項',d.adopted.text)]:[]),
      ...specifications.filter(s=>s.status==='adopted').map(s=>ref('specification',s.id,s.revision,s.status,s.title,
        JSON.stringify({goal:s.body.goal,output:s.body.output,requirements:s.body.requirements?.map(r=>r.description)}))),
      ...goals.filter(g=>g.state!=='cancelled').map(g=>{const body=g.revisions.at(-1).body;return ref('goal',g.id,g.currentRevision,
        'draft',safePreview(body.purpose,80),JSON.stringify({purpose:body.purpose,successCriteria:body.successCriteria}));}),
      ...runs.map(r=>ref('run',r.id,0,r.state,'実行状態',r.id+' '+r.state)),
      ...artifacts.map(a=>ref(a.kind??'artifact',a.id,0,a.state,a.title,a.counts?JSON.stringify({digest:a.digest,...a.counts}):a.digest)),
    ].filter(publicProjectReference);
  }
  function overview(projectId) {
    project(projectId);
    const sessions=all(`SELECT d.id,w.request_id AS requestId,w.title FROM project_workspace_requests w
      JOIN request_members m ON m.request_id=w.request_id AND m.kind='dialog' JOIN b3Chat d ON d.id=m.record_id
      WHERE w.project_id=? ORDER BY w.created_at DESC,m.recorded_at DESC,d.id`,projectId);
    const unlinked=all(`SELECT d.id FROM b3Chat d JOIN request_members m ON m.kind='dialog' AND m.record_id=d.id
      WHERE NOT EXISTS(SELECT 1 FROM project_workspace_requests w WHERE w.request_id=m.request_id)
      ORDER BY d.rowid DESC LIMIT 50`).map((row,index)=>({...row,title:'未所属の相談 '+(index+1)+' · '+row.id}));
    const shared={decisions:decisions(projectId),specifications:specifications(projectId),...projections(projectId)};
    const status=availability(projectId);
    return {sessions,unlinked,...shared,references:status.canSend?references(shared):[],
      consultation:status,generation:shared.specifications[0]?.generation??0};
  }
  function authorizeContext(projectId,id,selected) {
    session(projectId,id);
    need(availability(projectId).canSend,'このプロジェクトでは相談を送信できません。',403);
    need(Array.isArray(selected)&&selected.length<=8,'参照は8件まで選択できます。',400);
    const shared={decisions:decisions(projectId),specifications:specifications(projectId),...projections(projectId)};
    const choices=references(shared);
    const resolved=selected.map(input=>{
      exact(input,['kind','id','revision','digest']);
      const current=choices.find(r=>r.kind===input.kind&&r.id===input.id&&r.revision===input.revision&&r.digest===input.digest);
      need(current,'参照対象または版を確認してください。',409);
      return current;
    });
    need(new Set(resolved).size===resolved.length,'参照が重複しています。',400);
    need(Buffer.byteLength(JSON.stringify(resolved))<=12000,'参照内容が長すぎます。件数を減らしてください。',400);
    return resolved;
  }
  async function send(projectId,id,body) {
    exact(body,['message','classification','confirmedDigest','request','seq','fundingMode','references']);
    const {references:selected,...envelope}=body;
    const context=authorizeContext(projectId,id,selected);
    return consultation.turn(id,envelope,{context,checkContext:()=>authorizeContext(projectId,id,selected)});
  }
  return {overview,dialog,createSession,linkSession,send,propose,updateDecision,adoptSpecification,saveGoal};
}

export function registerProjectWorkspaceApi(app,service) {
  const base='/api/project-workspace/:project';
  function route(method,path,handle) {
    app[method](base+path,async c=>{
      let body;
      if (method==='post') {
        try { body=await c.req.json(); } catch {return c.json({error:'JSON の入力を確認してください。'},400);}
      }
      try {
        const result=await handle(c.req.param('project'),c.req.param('id'),body);
        if (path.endsWith('/turn')) c.header('X-LORD-Consultation','recorded '+body.request);
        return c.json(result);
      } catch (error) {
        if (path.endsWith('/turn')&&uuid.test(body?.request??'')) {
          const receipt=error instanceof ConsultationFailure?error.outcome:
            error instanceof WorkspaceError?'not-sent':'unknown';
          c.header('X-LORD-Consultation',receipt+' '+body.request);
        }
        if (error instanceof WorkspaceError) return c.json({error:error.message},error.status);
        if (error instanceof GoalStoreError&&error.code==='GOAL_EXECUTION_ACTIVE') return c.json({error:error.message},409);
        if (error instanceof GoalStoreError) return c.json({error:error.code==='GOAL_STALE'?stale:
          error.code==='GOAL_INVALID'?'GOAL 草案の入力を確認してください。':missing},
        error.code==='GOAL_INVALID'?400:error.code==='GOAL_NOT_FOUND'?404:409);
        return c.json({error:'操作記録を確認してから、最新の状態を読み込んでください。'},409);
      }
    });
  }
  route('get','',projectId=>service.overview(projectId));
  route('get','/sessions/:id',(p,id)=>service.dialog(p,id));
  route('post','/sessions',(p,_,b)=>service.createSession(p,b));
  route('post','/sessions/link',(p,_,b)=>service.linkSession(p,b));
  route('post','/sessions/:id/turn',(p,id,b)=>service.send(p,id,b));
  route('post','/decisions',(p,_,b)=>service.propose(p,b));
  route('post','/decisions/:id',(p,id,b)=>service.updateDecision(p,id,b));
  route('post','/specifications',(p,_,b)=>service.adoptSpecification(p,b));
  route('post','/goals',(p,_,b)=>service.saveGoal(p,null,b));
  route('post','/goals/:id',(p,id,b)=>service.saveGoal(p,id,b));
}
