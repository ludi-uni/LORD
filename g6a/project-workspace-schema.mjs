import {DatabaseSync} from 'node:sqlite';

const immutableKeys={
  project_workspace_requests:['request_id'],
  project_workspace_decisions:['project_id','id','revision'],
  project_workspace_specs:['project_id','id'],
  project_workspace_goal_sources:['project_id','goal_id','goal_revision'],
  project_workspace_goal_decisions:['project_id','goal_id','goal_revision','decision_id'],
};

export const projectWorkspaceSql=`
CREATE TABLE project_workspace_schema(version INTEGER PRIMARY KEY CHECK(version=1)) STRICT;
CREATE TABLE project_workspace_requests(
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES requests(id),
  project_id TEXT NOT NULL REFERENCES orch_projects(id),
  title TEXT NOT NULL,
  operation_key TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>0),
  UNIQUE(project_id,request_id), UNIQUE(project_id,operation_key)
) STRICT;
CREATE TABLE project_workspace_decisions(
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  status TEXT NOT NULL CHECK(status IN ('proposed','adopted','revoked')),
  origin TEXT NOT NULL CHECK(origin IN ('human','ai')),
  request_id TEXT NOT NULL,
  dialog_id TEXT NOT NULL REFERENCES b3Chat(id),
  turn_seq INTEGER,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK(created_at>0),
  PRIMARY KEY(project_id,id,revision),
  FOREIGN KEY(project_id,request_id) REFERENCES project_workspace_requests(project_id,request_id),
  FOREIGN KEY(dialog_id,turn_seq) REFERENCES b3Turn(id,seq),
  CHECK((origin='ai' AND turn_seq IS NOT NULL) OR (origin='human' AND turn_seq IS NULL))
) STRICT;
CREATE TABLE project_workspace_specs(
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>0),
  request_id TEXT NOT NULL,
  dialog_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  digest TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  created_at INTEGER NOT NULL CHECK(created_at>0),
  PRIMARY KEY(project_id,id), UNIQUE(project_id,generation), UNIQUE(project_id,dialog_id,revision),
  FOREIGN KEY(project_id,request_id) REFERENCES project_workspace_requests(project_id,request_id),
  FOREIGN KEY(dialog_id,revision) REFERENCES b3Draft(id,rev)
) STRICT;
CREATE TABLE project_workspace_goal_sources(
  project_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  goal_revision INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  dialog_id TEXT NOT NULL REFERENCES b3Chat(id),
  specification_id TEXT,
  PRIMARY KEY(project_id,goal_id,goal_revision),
  FOREIGN KEY(project_id,goal_id,goal_revision) REFERENCES goal_revisions(project_id,goal_id,revision),
  FOREIGN KEY(project_id,request_id) REFERENCES project_workspace_requests(project_id,request_id),
  FOREIGN KEY(project_id,specification_id) REFERENCES project_workspace_specs(project_id,id)
) STRICT;
CREATE TABLE project_workspace_goal_decisions(
  project_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  goal_revision INTEGER NOT NULL,
  decision_id TEXT NOT NULL,
  decision_revision INTEGER NOT NULL,
  PRIMARY KEY(project_id,goal_id,goal_revision,decision_id),
  FOREIGN KEY(project_id,goal_id,goal_revision) REFERENCES project_workspace_goal_sources(project_id,goal_id,goal_revision),
  FOREIGN KEY(project_id,decision_id,decision_revision) REFERENCES project_workspace_decisions(project_id,id,revision)
) STRICT;
`+['decisions','specs','goal_sources'].map(table=>`
CREATE TRIGGER project_workspace_${table}_dialog_scope BEFORE INSERT ON project_workspace_${table}
WHEN NOT EXISTS(SELECT 1 FROM request_members WHERE kind='dialog'
  AND record_id=NEW.dialog_id AND request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'dialog does not belong to workspace request'); END;
`).join('')+Object.entries(immutableKeys).map(([table,keys])=>`
CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table}
WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${keys.map(key=>key+'=NEW.'+key).join(' AND ')})
BEGIN SELECT RAISE(ABORT,'immutable workspace history'); END;
`+['UPDATE','DELETE'].map(action=>`
CREATE TRIGGER ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table}
BEGIN SELECT RAISE(ABORT,'immutable workspace history'); END;
`).join('')).join('');

export const isWorkspaceObject=({name,tbl_name})=>name.startsWith('project_workspace_')||tbl_name.startsWith('project_workspace_');

function signature(objects){
  return JSON.stringify(objects.map(({type,name,tbl_name,sql})=>[type,name,tbl_name,sql]));
}

const expected=(()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(projectWorkspaceSql);
    return signature(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all());
  } finally { db.close(); }
})();

export function recognizedWorkspace(objects){
  return signature(objects)===expected;
}
