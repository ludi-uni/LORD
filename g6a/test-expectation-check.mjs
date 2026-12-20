// A worker hint, never an acceptance result. Reuse the owner's exact reference
// without mounting the candidate implementation or the private mutation cases.
import {fileURLToPath} from 'node:url';
import {canonicalDigest,compileProfile,makeRef,ownerProfiles} from './runner-profile.mjs';
import {command,nodeImage} from './runner-profiles-fixture.mjs';
import {check,manifest,readRegular,sha256} from './tree-store-v2.mjs';
import {createRunner} from './generic-runner.mjs';

function classify(run,content){
  const uncertain={status:'unknown',line:null},unavailable={status:'unconfirmed',line:null};
  if(run.stop?.external!=='settled'||!run.stop.localClosed||run.retainedWorkspace||
    run.execution?.state==='outcome-unknown'||(run.container&&!run.container.released))return uncertain;
  if(!run.container?.released||!run.verdict?.pass||!run.inputsVerified||!run.sourceUnchanged||!run.cacheUnchanged||
    run.execution.state!=='normal-exit'||run.execution.exitCode!==0||run.logs?.truncated!==false||run.logs.stderr.size!==0)
    return unavailable;
  const data=Buffer.from(run.logs.stdout.data,'base64').toString('utf8');
  try{
    const {status,line}=JSON.parse(data);
    if(data!==JSON.stringify({version:1,status,line})+'\n'||!['clear','mismatch','tests-invalid'].includes(status)||
      (line!==null&&!(status==='mismatch'&&Number.isSafeInteger(line)&&line>=1&&line<=content.split('\n').length)))
      return unavailable;
    return {status,line};
  }catch{return unavailable;}
}

export function testExpectations({references,baseline,store,backend}){
  const driver=readRegular(fileURLToPath(new URL('./test-expectation-driver.mjs',import.meta.url)),64*1024);
  const registry=new Map(),profiles=[],cacheRegistry=new Map();
  const original=path=>store.get(baseline.files.find(f=>f.path===path));
  for(const reference of references){
    const {testFile,moduleFile}=reference;
    const id='expectation-'+(profiles.length+1);
    const refHash=canonicalDigest(reference);
    if(registry.has(testFile)){
      check(registry.get(testFile).refHash===refHash,'ambiguous-test-reference');
      continue;
    }
    const kit=manifest([
      ['check.mjs',driver],['original.test.mjs',original(testFile)],['original.mjs',original(moduleFile)],
      ['quality.json',Buffer.from(JSON.stringify(reference))]
    ].map(([path,b])=>({path,mode:'100644',size:b.length,sha256:store.put(b)})),store.limits);
    const cache=makeRef(id,1,kit.digest);
    cacheRegistry.set(cache.ref,{ref:cache,manifest:kit,origin:'owner:'+id+'-v1'});
    const profile={id,version:1,image:nodeImage,network:'none',environment:{os:'linux',tools:['Node.js 24']},
      capabilities:[],writable:['/tmp','/out'],generated:['/out'],prepare:{requiredPaths:[testFile],cache},
      commands:{'static-check':command(['/usr/local/bin/node','/cache/check.mjs'],{limits:{logBytes:1024}})}};
    profiles.push(profile);
    registry.set(testFile,{profileRef:compileProfile(profile).ref,refHash});
  }
  const runner=createRunner({registry:ownerProfiles(profiles),store,backend,cacheRegistry});
  const digest=canonicalDigest([...registry]);
  return Object.freeze({digest,handles:path=>registry.has(path),
    async inspect({path,content,attempt,operation,deadline,signal}){
      const {profileRef}=registry.get(path);
      const file=Buffer.from(content);
      const candidate=manifest([{path,mode:'100644',sha256:store.put(file),size:file.length}],store.limits);
      const result=await runner.run({requestKey:attempt+'-expectation-'+operation,purpose:'implementation',
        phase:'static-check',profileRef,baselineManifest:baseline,baselineDigest:baseline.digest,
        candidateManifest:candidate,candidateDigest:candidate.digest,deadline,signal});
      const {status,line}=classify(result,content);
      return {path,digest:sha256(file),status,line,evidenceDigest:result.evidenceDigest};
    }});
}
