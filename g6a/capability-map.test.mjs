import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadCapabilityMap,capabilityPreflight} from './capability-map.mjs';
import {openBenchmarkDesk} from './fixtures/p0-desk.mjs';
import {projectOrchestration} from './project-orchestration.mjs';
import {projectFolders} from './project-folders.mjs';
import {benchmarkAcceptance} from './fixtures/p0-acceptance.mjs';
import {workspaceOperationLabels as ops} from './trusted-workspace-stage.mjs';

const ids=['C10.file-operation','C09.code-editing','C13.independent-review','C13.validation','C10.browser-operation'];
const sample={status:'available',revision:'test',entries:Object.fromEntries(ids.map(id=>[id,{status:'documented',id,
  name:'Example',tool:'documented example',level:'E1',outcome:'not_tested'}]))};
const rootFor=(t,beforeRemove)=>{
  const dir=mkdtempSync(join(tmpdir(),'lord-cap-map-'));
  t.after(()=>{beforeRemove?.();rmSync(dir,{recursive:true,force:true});});return dir;
};
function example(t){
  let desk;
  const root=rootFor(t,()=>desk?.c.db.close());
  const adapter={id:'fixture',kind:'cli',label:'Test',destination:'test',billing:'offline',version:'1',
    models:['mock'],available:()=>true,invoke:()=>assert.fail('preflight must not dispatch')};
  const opts={id:'B02',root,promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-v1'};
  const f=openBenchmarkDesk({...opts,adapter,model:'mock',git:false});
  desk=f;
  const {policy}=benchmarkAcceptance({...opts,projectId:f.project.id,folderBinding:f.binding});
  const service=(catalog,registration=policy)=>projectOrchestration(f.c,new Map([[adapter.id,adapter]]),
    projectFolders(root),undefined,undefined,registration?new Map([[f.project.id,registration]]):new Map(),catalog);
  return {...f,service};
}

test('missing, relative or substituted map input cannot become a recommendation or leak file content',t=>{
  assert.equal(loadCapabilityMap(),null);
  assert.equal(loadCapabilityMap('relative').status,'unavailable');
  const root=rootFor(t);
  assert.equal(loadCapabilityMap(root).status,'unavailable');
  mkdirSync(join(root,'data/capabilities'),{recursive:true});
  writeFileSync(join(root,'data/capabilities/C10.browser-operation.json'),'{"name":"private sample"}');
  const result=loadCapabilityMap(root);
  assert.notEqual(result.status,'available');
  assert.doesNotMatch(JSON.stringify(result),/private sample|lord-cap-map/);
});

test('only a GOAL draft gets an advisory; display does not modify the prepared contract, permissions, cost or execution state',t=>{
  const f=example(t),id=f.s.prepare(f.project.id,f.body).id;
  const before=f.s.view(id);
  assert.equal(before.capabilityPreflight,undefined);
  const row=()=>f.c.q('select contract from orch_runs where id=?',id).contract,contract=row();
  const s=f.service(sample),view=s.view(id),notice=view.capabilityPreflight;
  assert.equal(notice.approval,'separate');
  assert.deepEqual(notice.requirements.map(x=>x.id),ids.slice(0,4));
  assert.equal(notice.requirements.find(r=>r.id===ids[1]).method,'diff-v1');
  assert.ok(notice.requirements.every(x=>x.status==='configured'&&x.document.outcome==='not_tested'));
  assert.equal(view.digest,before.digest);assert.equal(view.state,'draft');assert.equal(row(),contract);
  assert.deepEqual(view.stages,before.stages);assert.deepEqual(view.spending,before.spending);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);assert.equal(f.c.inbox().length,0);
  assert.throws(()=>s.prepare(f.project.id,{...f.body,capabilityPreflight:{approved:true}}));
  assert.equal(f.service(sample,null).view(id).capabilityPreflight.requirements.at(-1).status,'stale');
  const ordinary=f.service(sample,null),plain=ordinary.prepare(f.project.id,{task:'text only'});
  assert.equal(ordinary.view(plain.id).capabilityPreflight,undefined);
  assert.equal(f.service({status:'unavailable'}).view(id).digest,before.digest);
});

test('the selected browser check requires a matching registration; docs never override role limits or supply missing proof',()=>{
  const route=(role,operations)=>({role,permission:{operations}});
  const spec={goalMode:true,folderAccess:'edit',routes:[route('worker',[ops.read,ops.write]),route('reviewer',[ops.read])],
    acceptance:{editMode:'diff-v1',checks:[{id:'project-run-list-browser'}]}};
  const diagnose=(registration,eligible=true,book=sample)=>capabilityPreflight(book,spec,registration,eligible);
  const browser={inspectionTypes:()=>['playwright-run-list-v1']};
  const ready=diagnose(browser);
  assert.equal(ready.requirements.at(-1).method,'playwright-run-list-v1');
  assert.equal(ready.requirements.at(-1).document.outcome,'not_tested');
  assert.equal(ready.requirements.at(-1).id,'C10.browser-operation');
  assert.equal(ready.requirements.at(-1).status,'configured');
  assert.equal(diagnose(browser,false).requirements.at(-1).status,'unavailable');
  assert.equal(diagnose({inspectionTypes:()=>{throw Error('private reason');}}).requirements.at(-1).status,'stale');
  assert.equal(diagnose({inspectionTypes:()=>['stdout']}).requirements.some(x=>x.id==='C10.browser-operation'),false);
  const gap=diagnose(browser,true,{revision:'subset',entries:{}});
  assert.equal(gap.requirements.at(-1).document.status,'missing');
  spec.routes[0].permission.operations=[ops.read];
  assert.equal(diagnose(browser).requirements.find(x=>x.id==='C09.code-editing').status,'disallowed');
  delete spec.acceptance;
  assert.equal(diagnose().requirements.at(-1).status,'unregistered');
});

test('case-specific quality reports require validation without enabling browser access',()=>{
  const spec={goalMode:true,routes:[],acceptance:{checks:[{id:'basic'},{id:'pairs'}]}};
  const registration={inspectionTypes:()=>['stdout','node-test-quality-v1','node-test-quality-v1']};
  const report=capabilityPreflight(sample,spec,registration,true);
  const row=report.requirements.find(r=>r.id==='C13.validation');
  assert.equal(row.method,'node-test-quality-v1');
  assert.equal(row.status,'configured');
  assert.ok(!report.requirements.some(r=>r.id==='C10.browser-operation'));
});

test('generated-test checks require validation without requesting a browser',()=>{
  const spec={goalMode:true,routes:[],acceptance:{checks:[{id:'run-time-test-quality'}]}};
  const registration={inspectionTypes:()=>['node-run-time-mutations-v1']};
  const rows=capabilityPreflight(sample,spec,registration,true).requirements;
  assert.equal(rows.find(r=>r.id==='C13.validation').status,'configured');
  assert.equal(rows.some(r=>r.id==='C10.browser-operation'),false);
});

const installed=process.env.LORD_TEST_CAPABILITY_MAP;
test('pinned map joins capability, tool, support evidence and assessment without modifying the source',
  {skip:!installed},t=>{
    const book=loadCapabilityMap(installed);
    assert.equal(book.status,'available');
    assert.deepEqual(Object.keys(book.entries).sort(),[...ids].sort());
    const browser=book.entries['C10.browser-operation'];
    assert.equal(browser.tool,'Playwright');assert.equal(browser.level,'E1');
    assert.equal(browser.outcome,'not_tested');
    assert.equal(browser.evidenceId,'evidence.microsoft.playwright.support');
    assert.equal(browser.assessmentId,'assessment.microsoft.playwright.pilot');
    const root=rootFor(t),target=join(root,'data','capabilities');
    for(const [folder,key] of Object.entries({capabilities:'id',assessments:'assessmentId',enablers:'enablerId',
      evidence:'evidenceId',sources:'sourceId'})){
      mkdirSync(join(root,'data',folder),{recursive:true});
      for(const item of Object.values(book.entries)){
        const path=join('data',folder,item[key]+'.json');
        copyFileSync(join(installed,path),join(root,path));
      }
    }
    assert.equal(loadCapabilityMap(root).status,'available');
    const f='C10.browser-operation.json';
    const wrong=JSON.parse(readFileSync(join(installed,'data','capabilities',f)));
    wrong.name.ja='private substitution';writeFileSync(join(target,f),JSON.stringify(wrong));
    const changed=loadCapabilityMap(root);
    assert.doesNotMatch(JSON.stringify(changed),/private substitution/);
    assert.equal(changed.status,'stale');
    assert.equal(book.entries['C10.browser-operation'].name,'ブラウザ操作');
  });
