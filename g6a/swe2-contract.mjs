import assert from 'node:assert/strict';
import path from 'node:path';

export const roles=Object.freeze(['planner','instructor','worker','reviewer']);
export const limits=Object.freeze({planner:1,instructor:1,worker:2,reviewer:2});
export const folderName='LORD-permission-smoke-swe2';
export const fileName='permission-smoke.txt';
export const marker='LORD-SWE2-OK\n';
export const stageAccess=Object.freeze({planner:'none',instructor:'none',worker:'edit',reviewer:'read'});
export const assignments=Object.freeze({planner:'codex',instructor:'codex',worker:'devin',reviewer:'codex'});
export const models=Object.freeze({planner:'gpt-6.2-sol',instructor:'gpt-6.2-sol',worker:'swe-2-medium',reviewer:'gpt-6.2-sol'});
export const task='合成データだけを使った工程別権限の確認。計画と実装指示はファイルにアクセスせず短く手順を返してください。実装はLORD経由で permission-smoke.txt を新規作成し、内容を LORD-SWE2-OK と末尾の改行1個にしてください。レビューはLORD経由でそのファイルだけを読み、一致を報告してください。各担当は外部ツールを使わず、作業後は結果を返してください。';

export function assertQualificationSpec(s){
  assert.equal(s.task,task);assert.equal(s.classification,'oss');
  assert.equal(s.folderAccess,'edit');assert.deepEqual(s.stageAccess,stageAccess);
  assert.equal(s.folder?.mode,'new');assert.equal(s.folder?.path,folderName);assert.equal(s.folder?.trusted,true);
  assert.ok(path.isAbsolute(s.folder.root)&&s.folder.bindingId&&s.folder.identity);
  assert.equal(path.resolve(s.folder.identity.project.path),path.resolve(s.folder.root,folderName));
  assert.deepEqual(s.projectSnapshot.folder,s.folder);
  assert.deepEqual(s.projectSnapshot.roles,assignments);assert.deepEqual(s.projectSnapshot.roleModels,models);
  assert.deepEqual([...s.projectSnapshot.allowed].sort(),['codex','devin']);
  assert.deepEqual(s.routes.map(r=>r.role),roles);
  for(const r of s.routes){
    const id=assignments[r.role];
    assert.equal(r.connection,id);assert.equal(r.model,models[r.role]);
    assert.equal(r.kind,'cli');assert.equal(r.version,'1');
    assert.equal(r.destination,id==='devin'?'Cognition / Devin CLI':'OpenAI / Codex');
    assert.equal(r.permission?.expires,s.due);
  }
}
