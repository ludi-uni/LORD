import fs from 'node:fs';
import {createDockerBackend} from './runner-docker.mjs';
import {decodeRunnerOutput,judgeResult} from './runner-result.mjs';
import {canonicalDigest,capabilityStatus,makeRef,phases,validRef} from './runner-profile.mjs';
import {check,isDigest,manifest,sha256,verifyManifest} from './tree-store-v2.mjs';

const sameRef=(a,b)=>validRef(a)&&validRef(b)&&a.ref===b.ref&&a.version===b.version&&a.digest===b.digest;
const evidenceBytes=bytes=>({encoding:'base64',size:bytes.length,sha256:sha256(bytes),data:bytes.toString('base64')});
export function createRunner({registry,store,oracleStore=null,cacheRegistry=new Map(),backend=createDockerBackend(),capabilityEvidence=[],runtimeFingerprint}) {
  // All constructor inputs are trusted owner composition. Only run() receives a versioned request.
  return Object.freeze({async run({requestKey,purpose,phase,profileRef,baselineManifest,candidateManifest,baselineDigest,candidateDigest,deadline,signal,privateOverlay=null}) {
    check(typeof requestKey==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestKey),'invalid-request-key');
    check(['implementation','repair','integration','acceptance-calibration'].includes(purpose),'invalid-purpose');
    check(phases.includes(phase)&&Number.isSafeInteger(deadline),'invalid-phase-or-deadline');
    const profile=registry.resolve(profileRef), command=profile.commands[phase];
    check(command,'unregistered-phase',phase);
    check(phase==='acceptance'?privateOverlay&&oracleStore&&oracleStore!==store:privateOverlay===null,'private-overlay-not-authorized');
    const overlay=privateOverlay?verifyManifest(privateOverlay,oracleStore.limits):null;
    const base=verifyManifest(baselineManifest,store.limits), candidate=verifyManifest(candidateManifest,store.limits);
    check(isDigest(baselineDigest)&&baselineDigest===base.digest&&candidateDigest===candidate.digest,'request-manifest-mismatch');
    const cacheRef=profile.prepare.cache;
    const binding={requestKey,purpose,phase,deadline,profile:makeRef(profileRef.ref,profileRef.version,profileRef.digest),baselineManifestDigest:base.digest,
      candidateManifestDigest:candidate.digest,image:profile.image,cache:cacheRef,commandDigest:canonicalDigest(command)};
    if(overlay)binding.privateOverlayDigest=overlay.digest;
    binding.intentDigest=canonicalDigest(binding);
    const capabilities=capabilityStatus(profile,capabilityEvidence,{runtime:runtimeFingerprint,image:canonicalDigest(profile.image),
      profile:profileRef.digest,input:candidate.digest,cache:cacheRef?.digest??canonicalDigest(null)});
    const events=[], roots=[];
    let result={execution:{state:'environment-missing',exitCode:null,detail:null},verdict:null,container:null,
      stop:{localClosed:true,external:'settled'},logs:null,generated:null,inputsVerified:false,sourceUnchanged:null,cacheUnchanged:null};
    let preserve=false, invoked=false;
    try {
      if(signal?.aborted||Date.now()>=deadline) {
        result.execution.state=signal?.aborted?'stop-requested':'timed-out';
      } else {
        const required=profile.prepare.requiredPaths;
        const paths=new Set(candidate.files.map(e=>e.path));
        const missing=required.filter(p=>!paths.has(p));
        check(missing.length===0,'missing-required-paths',missing.join(', '));
        check(command.cwd==='.'||candidate.files.some(e=>e.path.startsWith(command.cwd+'/')),'missing-working-directory',command.cwd);
        let seed=null;
        if(cacheRef!==null) {
          const registered=cacheRegistry.get(cacheRef.ref);
          check(registered&&sameRef(cacheRef,registered.ref)&&typeof registered.origin==='string'&&registered.origin.length>0,'cache-unavailable-or-unapproved',cacheRef.ref);
          const cacheManifest=verifyManifest(registered.manifest,store.limits);
          check(cacheManifest.digest===cacheRef.digest,'cache-manifest-mismatch');
          seed={manifest:cacheManifest,origin:registered.origin};
        }
        const root=store.materialize(candidate); roots.push(root);
        const cache=seed?store.materialize(seed.manifest):null;
        if(cache)roots.push(cache);
        const oracle=overlay?oracleStore.materialize(overlay):null;
        if(oracle)roots.push(oracle);
        // Only isolated materializations are made traversable for container uid 65534.
        if(process.platform!=='win32') for(const p of roots)fs.chmodSync(p,0o755);
        check(store.collect(root,candidate).digest===candidate.digest,'pre-run-source-mismatch');
        if(cache)check(store.collect(cache,seed.manifest).digest===seed.manifest.digest,'pre-run-cache-mismatch');
        if(oracle)check(oracleStore.collect(oracle,overlay).digest===overlay.digest,'pre-run-private-overlay-mismatch');
        result.inputsVerified=true;
        result.cacheOrigin=seed?.origin??null;
        events.push({stage:'inputs-verified',at:Date.now()});
        invoked=true; preserve=true;
        const raw=await backend.run({profile,command,source:root,cache,oracle,signal,deadline});
        events.push(...raw.events); result.container=raw.container; result.stop=raw.stop;
        const released=raw.container.released===true&&raw.stop.localClosed===true;
        preserve=!released;
        const framed=decodeRunnerOutput({stderr:raw.output.stderr,nonce:raw.nonce,artifactNames:command.artifacts,maxArtifactBytes:raw.maxArtifactBytes});
        const stdout=raw.output.stdout.subarray(0,command.limits.logBytes), stderr=framed.stderr.subarray(0,command.limits.logBytes-stdout.length);
        const logLimited=raw.status==='output-limit'||stdout.length+stderr.length<raw.output.stdout.length+framed.stderr.length;
        result.logs={stdout:evidenceBytes(stdout),stderr:evidenceBytes(stderr),truncated:logLimited};
        result.execution={state:raw.status,exitCode:raw.exitCode,detail:raw.reason};
        if(raw.status==='nonzero-exit'&&framed.missingExecutable&&raw.exitCode===127)result.execution.state='environment-missing';
        if(result.execution.state==='nonzero-exit'&&(phase==='prepare'||framed.dependencyMissing&&raw.exitCode===78))result.execution.state='dependency-preparation-failed';
        if(released) {
          result.sourceUnchanged=store.collect(root,candidate).digest===candidate.digest;
          if(cache)result.cacheUnchanged=store.collect(cache,seed.manifest).digest===seed.manifest.digest;
          if(oracle)result.privateOverlayUnchanged=oracleStore.collect(oracle,overlay).digest===overlay.digest;
          check(result.sourceUnchanged&&result.cacheUnchanged!==false&&result.privateOverlayUnchanged!==false,'post-run-input-mismatch');
        }
        result.verdict=judgeResult({execution:result.execution,parser:command.parser,minTests:command.minTests,
          inspectionSteps:command.inspectionSteps,stdout,logLimited});
        if(released===false)result.verdict={pass:false,reason:'resource-release-unconfirmed',counts:result.verdict.counts};
        if(result.verdict.pass) {
          check(!framed.invalid&&framed.artifacts.size===command.artifacts.length,'required-artifacts-missing-or-invalid');
          result.generated=manifest([...framed.artifacts].map(([name,bytes])=>{
            check(bytes.length<=store.limits.maxFileBytes,'artifact-too-large',name);
            return {path:name,mode:'100644',size:bytes.length,sha256:store.put(bytes)};
          }),store.limits);
        }
      }
    } catch(e) {
      result.verdict={pass:false,reason:e.code??'runner-error',counts:null};
      if(invoked&&result.container===null) {
        result.execution.state='outcome-unknown'; result.stop={localClosed:false,external:'unknown'};
      }
      result.execution.detail=e.detail||e.message;
    } finally {
      if(!preserve)for(const root of roots) {
        try {fs.rmSync(root,{recursive:true,force:true});}
        catch(e){preserve=true;result.verdict={pass:false,reason:'workspace-cleanup-unconfirmed',counts:null};events.push({stage:'workspace-cleanup-error',code:e.code??null,at:Date.now()});}
      }
    }
    result.verdict??={pass:false,reason:result.execution.state,counts:null};
    if(!result.verdict.pass)result.generated=null;
    const body={version:1,binding,...result,capabilities,events,retainedWorkspace:preserve?roots:null};
    return {...body,evidenceDigest:canonicalDigest(body)};
  }});
}
