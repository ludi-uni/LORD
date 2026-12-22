import assert from 'node:assert/strict';
import test from 'node:test';
import {createProjectSession,reviewFileSelection} from './request-ui/project-session.mjs';

test('original comparison stays optional and never reuses a selection after permissions or folder change',async()=>{
  const {projectDraft}=await import('./request-ui/project-session.mjs');
  const p={roles:{worker:'codex'},folder:{trusted:true,bindingId:'here'},permissionGeneration:1};
  const chosen={...projectDraft(undefined,p),batchReads:true,reviewFiles:'src/main.mjs\r\n  \n tests/test.mjs '};
  assert.deepEqual(reviewFileSelection(undefined),{});
  assert.deepEqual(reviewFileSelection(undefined,true),{});
  assert.deepEqual(reviewFileSelection(chosen.reviewFiles,chosen.batchReads),{paths:['src/main.mjs','tests/test.mjs'],batchReads:true});
  assert.deepEqual(reviewFileSelection('only.js','true'),{paths:['only.js']});
  assert.deepEqual(reviewFileSelection(projectDraft(chosen,p).reviewFiles),{paths:['src/main.mjs','tests/test.mjs']});
  assert.ok(reviewFileSelection('a\na').error);
  assert.ok(reviewFileSelection(Array.from({length:33},(_,i)=>String(i)).join('\n')).error);
  for(const change of [{folder:{trusted:true,bindingId:'other'}},{permissionGeneration:2},{roles:{worker:'other'}}]){
    const next=projectDraft(chosen,{...p,...change});
    assert.equal(next.reviewFiles,'');
    assert.equal(next.batchReads,false);
    assert.ok(reviewFileSelection(next.reviewFiles).error);
  }
});

test('project drafts survive navigation, stay isolated and only clear the submitted revision',()=>{
  const session=createProjectSession();
  const old=session.update('a',{text:'依頼A',access:'read',binding:'original'});
  session.update('b',{text:'別の依頼'});session.projectId='b';
  assert.equal(session.read('a'),old);
  const edited=session.update('a',{text:'後から編集した依頼'});
  assert.equal(session.clearTextIfCurrent('a',old),null);
  assert.equal(session.read('a').text,'後から編集した依頼');
  assert.deepEqual(session.clearTextIfCurrent('a',edited),{text:'',access:'read',binding:'original'});
  assert.equal(session.read('b').text,'別の依頼');
  assert.equal(createProjectSession().read('b'),undefined);
  session.reset();assert.equal(session.projectId,null);assert.equal(session.read('b'),undefined);
});
import {draftForFolder} from './request-ui/project-session.mjs';
test('binding changes preserve text and withdraw every stage permission, including before effects run',()=>{
  const roles=['planner','instructor','worker','reviewer'];
  const old={text:'未送信の本文',binding:'old',access:'edit',stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'}};
  for(const binding of ['new',null]){
    const next=draftForFolder(old,binding,roles);
    assert.equal(next.text,old.text);assert.equal(next.access,'read');assert.equal(next.binding,binding);
    assert.deepEqual(Object.values(next.stageAccess),roles.map(()=>'none'));assert.deepEqual(Object.keys(next.stageAccess),roles);
    assert.equal(draftForFolder(next,binding,roles),next);
  }
  assert.equal(old.stageAccess.worker,'edit');assert.equal(draftForFolder(old,'old',roles),old);
});

test('planner edit is offered only for trusted normal projects and never follows a folder change',async()=>{
  const {projectDraft}=await import('./request-ui/project-session.mjs');
  const p={normalPermissionId:'enabled',roles:{planner:'claude',instructor:'codex',worker:'devin',reviewer:'codex'},
    folder:{trusted:true,bindingId:'A'},stageAccessDefaults:{planner:'edit',instructor:'edit',worker:'edit',reviewer:'edit'}};
  const draft=projectDraft(undefined,p);
  assert.deepEqual(draft.stageAccess,{planner:'edit',instructor:'none',worker:'edit',reviewer:'none'});
  assert.equal(projectDraft(undefined,{...p,normalPermissionId:null}).stageAccess.planner,'none');
  assert.equal(projectDraft(draft,{...p,folder:{trusted:true,bindingId:'B'}}).stageAccess.planner,'none');
});

test('file-management choices do not survive a change in folder or assignee',async()=>{
  const {projectDraft}=await import('./request-ui/project-session.mjs');
  const p={normalPermissionId:'enabled',roles:{planner:'claude',worker:'devin'},roleModels:{},permissionGeneration:1,
    folder:{trusted:true,bindingId:'A'},stageAccessDefaults:{planner:'edit',worker:'edit'},fileActionDefaults:{planner:['move'],worker:['trash']}};
  const draft=projectDraft(undefined,p);
  assert.deepEqual(draft.stageFileActions,p.fileActionDefaults);
  const off={planner:[],worker:[]};
  assert.deepEqual(projectDraft(draft,{...p,folder:{trusted:true,bindingId:'B'}}).stageFileActions,off);
  assert.deepEqual(projectDraft(draft,{...p,roles:{...p.roles,worker:'other'},permissionGeneration:2}).stageFileActions,off);
});

test('new requests use saved choices, and draft permissions stay with the chosen recipient',async()=>{
  const {projectDraft}=await import('./request-ui/project-session.mjs');
  const p={roles:{planner:'one',worker:'two',reviewer:'one'},roleModels:{worker:'model'},folder:{bindingId:'A',trusted:true}};
  assert.deepEqual(projectDraft(undefined,p).stageAccess,{planner:'none',worker:'none',reviewer:'none'});
  p.stageAccessDefaults={planner:'none',worker:'edit',reviewer:'read'};
  const draft={...projectDraft(undefined,p),text:'keep'};
  assert.deepEqual(draft.stageAccess,p.stageAccessDefaults);
  assert.equal(projectDraft(draft,p),draft);
  const changed=projectDraft(draft,{...p,roleModels:{worker:'new'}});
  assert.deepEqual(changed.stageAccess,{planner:'none',worker:'none',reviewer:'read'});
  const rebound=projectDraft(draft,{...p,folder:{bindingId:'B',trusted:true}});
  assert.deepEqual(rebound.stageAccess,{planner:'none',worker:'none',reviewer:'none'});
  assert.equal(rebound.text,'keep');
});

test('poll waits for the previous refresh to settle, preserves explicit refresh and stops after cleanup',async()=>{
  const {pollProjectRuns}=await import('./request-ui/project-session.mjs');
  const timers=[],calls=[];
  let finish;
  const poll=pollProjectRuns((signal,background)=>{calls.push({signal,background});return new Promise(r=>finish=r);},{
    set:fn=>{timers.push(fn);return fn;},clear:()=>{}
  });
  assert.equal(calls.length,1);assert.equal(calls[0].background,false);assert.equal(timers.length,0);
  finish(true);await Promise.resolve();
  assert.equal(timers.length,1);timers.shift()();
  assert.equal(calls[1].background,true);assert.equal(timers.length,0);
  poll.stop();assert.ok(calls[1].signal.aborted);finish(true);await Promise.resolve();assert.equal(timers.length,0);
});
test('missed permission changes and ambiguous older drafts withdraw saved grants before stamping the current generation',async()=>{
  const {projectDraft}=await import('./request-ui/project-session.mjs');
  const p={roles:{planner:'one',worker:'two'},folder:{trusted:true,bindingId:'A'},permissionGeneration:3,stageAccessDefaults:{planner:'read',worker:'edit'}};
  const stored={...projectDraft(undefined,p),text:'keep'};
  for(const old of [stored,{...stored,permissionGeneration:undefined}]){
    const current={...p,permissionGeneration:5};
    const safe=projectDraft(old,current);
    assert.deepEqual(safe.stageAccess,{planner:'none',worker:'none'});
    assert.equal(safe.text,'keep');assert.equal(safe.permissionGeneration,5);
    assert.equal(projectDraft(safe,current),safe);
  }
  const oneChange=projectDraft(stored,{...p,permissionGeneration:4,roles:{...p.roles,worker:'other'}});
  assert.deepEqual(oneChange.stageAccess,{planner:'read',worker:'none'});
  assert.deepEqual(projectDraft(stored,{...p,permissionGeneration:4}).stageAccess,{planner:'none',worker:'none'});
});

test('background bursts coalesce while explicit reads discard pre-action results and scope disposal suppresses stale reads',async()=>{
  const {pollProjectRuns}=await import('./request-ui/project-session.mjs');
  const calls=[],committed=[],timers=new Map();
  const poll=pollProjectRuns((signal,background,current)=>new Promise(resolve=>{
    calls.push({signal,background,finish(value){if(current())committed.push(value);resolve(true);}});
  }),{set:f=>{timers.set(f,f);return f;},clear:id=>timers.delete(id)});
  for(let i=0;i<10;i++)poll.request(true);
  assert.equal(calls.length,1);assert.equal(calls[0].signal.aborted,false);
  calls[0].finish('initial');await Promise.resolve();
  assert.equal(calls.length,2);assert.equal(calls[1].background,true);
  poll.request(false);poll.request(true);poll.request(false);
  assert.equal(calls.length,2);assert.equal(calls[1].signal.aborted,false);
  calls[1].finish('before approval');await Promise.resolve();
  assert.equal(calls.length,3);assert.equal(calls[2].background,false);
  poll.request(true);calls[2].finish('after approval');await Promise.resolve();
  assert.deepEqual(committed,['initial','after approval']);assert.equal(calls.length,4);assert.equal(calls[3].background,true);
  poll.stop();assert.equal(calls[3].signal.aborted,true);calls[3].finish('old selection');await Promise.resolve();
  assert.deepEqual(committed,['initial','after approval']);assert.equal(timers.size,0);
});
