// The owner adds this inspection to a registered GOAL before approval.
// Neither the command nor the correct reference is taken from a model reply.
import {fileURLToPath} from 'node:url';
import {nodeImage,command} from './runner-profiles-fixture.mjs';
import {canonicalDigest,compileProfile,makeRef,ownerProfiles} from './runner-profile.mjs';
import {check,manifest,readRegular,verifyManifest} from './tree-store-v2.mjs';
import {createRunner} from './generic-runner.mjs';
import {goalAcceptance} from './goal-acceptance.mjs';
import {runTimeMutationCheck as quality} from './inspection-checks.mjs';

const testFile='g6a/expiry-time.test.mjs',moduleFile='g6a/request-ui/expiry-time.mjs';

export function projectRunTimeAcceptance({projectId,folderBinding,task,baseline,store,
    checks=[],declarations=[],promptStyle,editMode,contextMode,testDesign}){
  const base=verifyManifest(baseline,store.limits);
  const paths=base.files.map(f=>f.path);
  const original=path=>{
    const entry=base.files.find(f=>f.path===path);
    check(entry,'missing-test-quality-input',path);
    return store.get(entry);
  };
  const driver=fileURLToPath(new URL('./run-time-quality-driver.mjs',import.meta.url));
  const kit=manifest([
    ['check.mjs',readRegular(driver,64*1024)],
    ['original.test.mjs',original(testFile)],
    ['original.mjs',original(moduleFile)]
  ].map(([path,b])=>({path,mode:'100644',size:b.length,sha256:store.put(b)})),store.limits);
  const cache=makeRef('run-time-test-controls',1,kit.digest);
  const declaration={id:quality.id,version:1,image:nodeImage,network:'none',
    environment:{os:'linux',tools:['Node.js 24']},capabilities:[],
    writable:['/tmp','/out'],generated:['/out'],prepare:{requiredPaths:[testFile,moduleFile],cache},
    commands:{test:command(['/usr/local/bin/node','/cache/check.mjs'],{
      parser:quality.parser,minTests:quality.steps.length,limits:{wallMs:40000,logBytes:4096}})}};
  const profiles=ownerProfiles([...declarations,declaration]);
  const runner=createRunner({registry:profiles,store,cacheRegistry:new Map([[cache.ref,
    {ref:cache,manifest:kit,origin:'owner:run-time-test-controls-v1'}]])});
  const expected=canonicalDigest({result:'pass',counts:quality.counts([])});
  const negative=canonicalDigest({result:'test-failed',counts:quality.counts(quality.steps)});
  const bytes=Buffer.from(JSON.stringify({expected,baseline:negative,negative}));
  const rule={id:quality.id,method:'cli',phase:'test',oracleKind:'tests',requirementKind:'bug',inputs:paths,protection:[],
    description:'生成テストの品質。既存テストを保ち、正しい日時関数と候補で全件合格するテストを追加し、日時や代替表示に関する15種類の誤りをすべて追加テストで検出します。',
    profile:compileProfile(declaration).ref,oracle:{path:quality.id+'.json',size:bytes.length,sha256:store.put(bytes)}};
  return goalAcceptance({projectId,folderBinding,task,baseline:base,checks:[...checks,rule],store,
    profiles,runner,oracleStore:store,promptStyle,editMode,contextMode,testDesign});
}
