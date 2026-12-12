const immutableKeys = {
  goal_revisions: ['project_id','goal_id','revision'],
  goal_events: ['project_id','goal_id','generation'],
};

export const goalSchemaSql = `
CREATE TABLE goal_goals (
  project_id TEXT NOT NULL REFERENCES orch_projects(id),
  id TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK(current_revision > 0),
  generation INTEGER NOT NULL CHECK(generation > 0),
  state TEXT NOT NULL CHECK(state='draft'),
  created_at INTEGER NOT NULL CHECK(created_at > 0),
  PRIMARY KEY(project_id,id),
  FOREIGN KEY(project_id,id,current_revision) REFERENCES goal_revisions(project_id,goal_id,revision)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE goal_revisions (
  project_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  parent_revision INTEGER,
  body TEXT NOT NULL CHECK(json_valid(body)),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK(created_at > 0),
  PRIMARY KEY(project_id,goal_id,revision),
  FOREIGN KEY(project_id,goal_id) REFERENCES goal_goals(project_id,id),
  FOREIGN KEY(project_id,goal_id,parent_revision) REFERENCES goal_revisions(project_id,goal_id,revision),
  CHECK((revision=1 AND parent_revision IS NULL) OR (revision>1 AND parent_revision IS NOT NULL AND parent_revision=revision-1))
) STRICT;
CREATE TABLE goal_events (
  project_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  kind TEXT NOT NULL CHECK(kind IN ('created','revised')),
  details TEXT NOT NULL CHECK(json_valid(details)),
  created_at INTEGER NOT NULL CHECK(created_at > 0),
  PRIMARY KEY(project_id,goal_id,generation),
  FOREIGN KEY(project_id,goal_id) REFERENCES goal_goals(project_id,id)
) STRICT;
CREATE TRIGGER goal_head_insert BEFORE INSERT ON goal_goals
WHEN NEW.current_revision<>1 OR NEW.generation<>1 OR NEW.state<>'draft'
  OR EXISTS(SELECT 1 FROM goal_goals WHERE project_id=NEW.project_id AND id=NEW.id)
BEGIN SELECT RAISE(ABORT,'invalid GOAL head'); END;
CREATE TRIGGER goal_head_update BEFORE UPDATE ON goal_goals
WHEN NEW.project_id<>OLD.project_id OR NEW.id<>OLD.id OR NEW.created_at<>OLD.created_at
  OR NEW.generation<>OLD.generation+1 OR NEW.current_revision<>OLD.current_revision+1
BEGIN SELECT RAISE(ABORT,'invalid GOAL transition'); END;
CREATE TRIGGER goal_head_delete BEFORE DELETE ON goal_goals
BEGIN SELECT RAISE(ABORT,'immutable GOAL identity'); END;
` + Object.entries(immutableKeys).map(([table,keys]) => `
CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table}
WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${keys.map(key=>key+'=NEW.'+key).join(' AND ')})
BEGIN SELECT RAISE(ABORT,'immutable GOAL history'); END;
` + ['UPDATE','DELETE'].map(action => `
CREATE TRIGGER ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table}
BEGIN SELECT RAISE(ABORT,'immutable GOAL history'); END;
`).join('')).join('');
