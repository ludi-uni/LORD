import {createHash,randomUUID} from 'node:crypto';
import {inspectGoalSchema} from './goal-migrations.mjs';

function digestOf(value) {
  const json=JSON.stringify(value);
  invalid(Buffer.byteLength(json)<=512*1024,'GOAL document exceeds the storage limit');
  return createHash('sha256').update(json).digest('hex');
}

export class GoalStoreError extends Error {
  constructor(code,message) { super(message); this.name='GoalStoreError'; this.code=code; }
}

function requireValue(condition,code,message) {
  if (!condition) throw new GoalStoreError(code,message);
}

const invalid=(condition,message)=>requireValue(condition,'GOAL_INVALID',message);

function text(value,limit=8192) {
  invalid(typeof value==='string' && value.trim().length>0 && Buffer.byteLength(value)<=limit,'Invalid text');
  return value.trim();
}

function list(value) {
  invalid(Array.isArray(value) && value.length<=128,'Invalid list');
  return Array.from(value,item=>text(item));
}

function fields(value,keys) {
  invalid(value && Object.getPrototypeOf(value)===Object.prototype &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key)),'Invalid fields');
}

function goalBody(value) {
  fields(value,['purpose','requirements','successCriteria','scope','constraints','budget','delegation']);
  const {purpose,requirements,successCriteria,scope,constraints,budget,delegation}=value;
  fields(budget,['maxCalls','maxRuns','maxJPY']);
  const {maxCalls,maxRuns,maxJPY}=budget;
  invalid([maxCalls,maxRuns,maxJPY].every(n=>Number.isSafeInteger(n) && n>=0),'Invalid budget');
  const body={purpose:text(purpose),requirements:list(requirements),successCriteria:list(successCriteria),
    scope:list(scope),constraints:list(constraints),budget:{maxCalls,maxRuns,maxJPY},delegation:list(delegation)};
  invalid(body.requirements.length && body.successCriteria.length && body.scope.length,'Requirements, criteria and scope are required');
  return body;
}

export function createGoalStore(db,{persistence=false,now=Date.now}={}) {
  const features=Object.freeze({persistence:persistence===true,autonomousDispatch:false});
  if (features.persistence) {
    requireValue(db && db.prepare('PRAGMA foreign_keys').get().foreign_keys===1 &&
      inspectGoalSchema(db).status==='ready','GOAL_SCHEMA_NOT_READY','GOAL migration and foreign keys are required');
  }
  function enabled() {
    requireValue(features.persistence,'GOAL_DISABLED','GOAL persistence is disabled');
    requireValue(db.prepare('PRAGMA foreign_keys').get().foreign_keys===1,'GOAL_SCHEMA_NOT_READY','Foreign keys are required');
  }
  const one=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  function transaction(fn,write=true,withinTransaction=false) {
    enabled();
    if (withinTransaction) {
      requireValue(db.isTransaction,'GOAL_TRANSACTION','An enclosing write transaction is required');
      return fn();
    }
    if (!write&&db.isTransaction) return fn();
    db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
    try {
      const result=fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const head=(project,id)=>one(`SELECT project_id AS projectId,id,current_revision AS currentRevision,generation,state,
    created_at AS createdAt FROM goal_goals WHERE project_id=? AND id=?`,project,id);
  function current(project,id) {
    const value=head(project,id);
    requireValue(value,'GOAL_NOT_FOUND','GOAL does not belong to project');
    return value;
  }
  function matchGeneration(value,generation) {
    requireValue(value.generation===generation,'GOAL_STALE','GOAL generation changed');
  }
  function detail(project,id) {
    const value=head(project,id);
    if (!value) return null;
    const revisions=all(`SELECT revision,parent_revision AS parentRevision,body,digest,created_at AS createdAt
      FROM goal_revisions WHERE project_id=? AND goal_id=? ORDER BY revision`,project,id)
      .map(row=>({...row,body:JSON.parse(row.body)}));
    return {...value,revisions};
  }
  function record(project,id,generation,kind,details,at) {
    run('INSERT INTO goal_events VALUES (?,?,?,?,?,?)',project,id,generation,kind,JSON.stringify(details),at);
  }
  function advance(value,state=value.state,revision=value.currentRevision) {
    const expected=value.generation;
    const updated=run(`UPDATE goal_goals SET generation=generation+1,state=?,current_revision=?
      WHERE project_id=? AND id=? AND generation=?`,state,revision,value.projectId,value.id,expected);
    requireValue(updated.changes===1,'GOAL_STALE','GOAL generation changed');
    return expected+1;
  }
  return {
    features,
    getGoal:(project,id)=>transaction(()=>detail(project,id),false),
    listGoals(project) {
      enabled();
      return all(`SELECT id,current_revision AS currentRevision,generation,state,created_at AS createdAt
        FROM goal_goals WHERE project_id=? ORDER BY created_at,id`,project);
    },
    createGoal(project,value,{recordSource}={}) {
      return transaction(()=>{
        requireValue(one('SELECT 1 FROM orch_projects WHERE id=?',project),'GOAL_PROJECT_NOT_FOUND','Project does not exist');
        const id='goal-'+randomUUID(),at=now(),body=goalBody(value),digest=digestOf({format:1,body});
        run("INSERT INTO goal_goals VALUES (?,?,1,1,'draft',?)",project,id,at);
        run('INSERT INTO goal_revisions VALUES (?,?,1,NULL,?,?,?)',project,id,JSON.stringify(body),digest,at);
        record(project,id,1,'created',{revision:1,digest},at);
        recordSource?.({projectId:project,id,revision:1});
        return detail(project,id);
      });
    },
    reviseGoal(project,id,expectedGeneration,input,{recordSource}={}) {
      return transaction(()=>{
        let value=current(project,id);
        matchGeneration(value,expectedGeneration);
        requireValue(value.state==='draft','GOAL_TRANSITION','Only drafts can be revised');
        const revision=value.currentRevision+1,at=now(),body=goalBody(input),digest=digestOf({format:1,body});
        run('INSERT INTO goal_revisions VALUES (?,?,?,?,?,?,?)',project,id,revision,value.currentRevision,JSON.stringify(body),digest,at);
        record(project,id,advance(value,'draft',revision),'revised',{revision,digest},at);
        recordSource?.({projectId:project,id,revision});
        return detail(project,id);
      });
    },
  };
}
