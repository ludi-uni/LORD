// This module is for the host's trusted registration file only. It builds
// immutable data for the offline runner; no submitted JS runs in this process.
import {isDeepStrictEqual} from 'node:util';
import {fileURLToPath} from 'node:url';
import {posix} from 'node:path';
import {nodeImage,command} from './runner-profiles-fixture.mjs';
import {canonicalDigest,compileProfile,makeRef,ownerProfiles} from './runner-profile.mjs';
import {check,manifest,readRegular,safePath,verifyManifest} from './tree-store-v2.mjs';
import {createRunner} from './generic-runner.mjs';
import {goalAcceptance} from './goal-acceptance.mjs';
import {inspectionById,qualityReport,runTimeMutationCheck,functionInspection} from './inspection-checks.mjs';
import {timeInspection} from './run-time-quality-preset.mjs';
import {testExpectations} from './test-expectation-check.mjs';

const nonempty=(s,max)=>typeof s==='string'&&s.trim().length>0&&s.isWellFormed()&&!s.includes('\0')&&Buffer.byteLength(s)<=max;
const identifier=s=>typeof s==='string'&&/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s)&&s.length<=80;
function fields(obj,required,optional=[]){
  check(obj&&Object.getPrototypeOf(obj)===Object.prototype&&required.every(k=>Object.hasOwn(obj,k))&&
    Object.keys(obj).every(k=>required.includes(k)||optional.includes(k)),'invalid-quality-fields');
}
function validate(def,legacy){
  fields(def,['id','description','testFile','moduleFile','target','conditions','calibration']);
  const {id,description,testFile,moduleFile,target,conditions,calibration}=def;
  check(typeof id==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(id)&&(legacy||!inspectionById(id))&&
    nonempty(description,800),'invalid-quality-id-or-description');
  check(safePath(testFile)!==safePath(moduleFile)&&testFile.endsWith('.mjs')&&moduleFile.endsWith('.mjs'),
    'invalid-quality-paths');
  fields(target,['name','parameters','body'],['setup','helpers','before']);
  const params=target.parameters;
  check(identifier(target.name)&&target.name!=='__lordChecked'&&Array.isArray(params)&&params.length<=32&&Array.from(params).every(identifier)&&
    new Set(params).size===params.length&&nonempty(target.body,16384)&&
    ['setup','helpers','before'].every(k=>target[k]===undefined||nonempty(target[k],16384)),'invalid-quality-target');
  check(Array.isArray(conditions)&&conditions.length>0&&conditions.length<=64,'invalid-quality-conditions');
  for(const c of conditions){
    fields(c,['id','label','when']);
    check(nonempty(c.label,120)&&!/[\u0000-\u001f\u007f]/.test(c.label)&&nonempty(c.when,2048),'invalid-quality-condition');
  }
  const report=qualityReport(conditions.map(c=>c.id));
  check(report,'invalid-quality-steps');
  fields(calibration,['positive','missed','missedIds','probeArgs'],['helpers']);
  const {positive,missed,missedIds,probeArgs,helpers}=calibration;
  check(nonempty(positive,32768)&&nonempty(missed,32768)&&positive!==missed&&
    (target.helpers===undefined?helpers===undefined:nonempty(helpers,8192))&&
    Array.isArray(missedIds)&&missedIds.length>0&&report.failures(missedIds).length===missedIds.length&&
    Array.isArray(probeArgs)&&probeArgs.length<=params.length&&Array.from(probeArgs).every(x=>
      x===null||typeof x==='boolean'||Number.isFinite(x)||typeof x==='string'&&x.isWellFormed()&&Buffer.byteLength(x)<=2048),
    'invalid-quality-controls');
  return legacy?runTimeMutationCheck:report;
}

// Keep helper calls on the unmodified local binding. Only the exported
// function gets a fault. Source fragments are trusted owner code and run
// only as part of an isolated child module, never as commands or via eval.
function controlSources(def){
  const {name,parameters,setup='',body,helpers=''}=def.target;
  const formatter=when=>'function '+name+'('+parameters.join(',')+'){\n'+setup+'\n'+
    (when?"if("+when+")return 'MUTATED';\n":'')+body+'\n}';
  const common='\n'+formatter()+'\n'+helpers+'\n';
  const exportTarget=when=>'const __lordChecked='+formatter(when)+';\nexport {__lordChecked as '+name+'};\n';
  return {testFile:def.testFile,moduleFile:def.moduleFile,common,reference:exportTarget(),
    mutants:def.conditions.map(({id,when})=>({id,source:exportTarget(when)}))};
}

function calibrationCases(def,report,base,store,modulePrefix){
  const {testFile,moduleFile,target,calibration}=def;
  const rel=posix.relative(posix.dirname(testFile),moduleFile).split('/').map(encodeURIComponent).join('/');
  const uri=rel.startsWith('../')?rel:'./'+rel;
  const subject='const subject=await import('+JSON.stringify(uri)+');const fn=subject.'+target.name+';';
  const test=(name,body)=>"await t.test('"+name+"',async()=>{\n"+body+'\n});\n';
  // In particular a failing direct assertion must not suppress the helper probe.
  const suite=(body,extra='')=>"\nimport {test as __lordTest} from 'node:test';\n"+
    "__lordTest('quality controls',async t=>{\nconst {strict:assert}=await import('node:assert');\n"+
    subject+'\n'+test('direct',body)+(target.helpers?test('helpers',calibration.helpers):'')+extra+'});\n';
  const implementation='\nexport function '+target.name+'('+target.parameters.join(',')+'){\n'+
    (target.setup??'')+'\n'+target.body+'\n}\n'+(target.helpers??'')+'\n';
  const good=suite(calibration.positive);
  const missed=report.failures(calibration.missedIds);
  const controls=[
    ['positive',good,implementation,{result:'pass',counts:report.counts([])}],
    ['missed',suite(calibration.missed),implementation,{result:'test-failed',counts:report.counts(missed)}],
    ['wrong',good,"\nexport function "+target.name+"(){return 'MUTATED';}\n"+(target.helpers??''),{result:'candidate-failed',counts:null}],
    ['exception',suite(calibration.positive,test('error','throw Error();')),implementation,{result:'tests-invalid',counts:null}],
    ['skip',suite(calibration.positive,"await t.test('skip',{skip:true},()=>{});"),implementation,{result:'tests-invalid',counts:null}],
    ['anomaly',suite(calibration.positive,test('anomaly',"if(fn(..."+JSON.stringify(calibration.probeArgs)+")==='MUTATED')throw Error();")),
      implementation,{result:'mutation-invalid',counts:null}]
  ];
  return controls.map(([role,tests,body,outcome])=>{
    const source=manifest(base.files.map(entry=>{
      if(entry.path!==testFile&&entry.path!==moduleFile)return entry;
      const bytes=entry.path===testFile?Buffer.concat([store.get(entry),Buffer.from(tests)]):
        Buffer.concat([modulePrefix,Buffer.from(body)]);
      return {...entry,size:bytes.length,sha256:store.put(bytes)};
    }),store.limits);
    return {role,source,expected:canonicalDigest(outcome)};
  });
}

// Only plain, losslessly serializable examples are allowed. No code or test
// assertions from the submitted workspace determine the expected results.
function functionExamples(def){
  fields(def,['id','description','moduleFile','exportName','cases'],['reference']);
  const {id,description,moduleFile,exportName,cases,reference}=def;
  check(typeof id==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(id)&&!inspectionById(id)&&
    nonempty(description,800)&&identifier(exportName)&&safePath(moduleFile).endsWith('.mjs')&&
    (reference===undefined||nonempty(reference,1024*1024)),'invalid-function-target');
  check(Array.isArray(cases)&&cases.length>0&&cases.length<=512,'invalid-function-examples');
  for(const row of cases){
    fields(row,['args','expected']);
    check(Array.isArray(row.args)&&row.args.length<=32,'invalid-function-arguments');
  }
  const bytes=Buffer.from(JSON.stringify({moduleFile,exportName,cases}));
  check(bytes.length<=256*1024&&isDeepStrictEqual(cases,JSON.parse(bytes).cases),'invalid-function-data');
  return bytes;
}

// Only calibration copies get a sibling module. Each negative changes one
// observable dimension while keeping the reference calculation intact.
function functionControls(def,base,store,original,mutable){
  const {moduleFile,exportName,reference}=def;
  const ref=reference===undefined?original:Buffer.from(reference);
  const entry=(path,bytes)=>({path,mode:'100644',size:bytes.length,sha256:store.put(bytes)});
  const others=base.files.filter(f=>f.path!==moduleFile);
  const sibling=posix.join(posix.dirname(moduleFile),'__lord_reference.mjs');
  const controls=[
    ['positive',''],
    ['result','return undefined;'],
    ...(mutable?[['input',"for(const x of args)if(x&&typeof x==='object')Object.defineProperty(x,Symbol(),{value:true});"]]:[]),
    ['output',"console.error('control');"],
    ['state','probe.last=true;'],
    ['exception','throw Error();']
  ];
  return controls.map(([role,action])=>{
    const wrapper='import {'+exportName+' as reference} from "./__lord_reference.mjs";\n'+
      'function probe(...args){const value=reference(...args);'+action+'return value;}\nexport {probe as '+exportName+'};\n';
    const entries=role==='positive'?[entry(moduleFile,ref)]:[entry(sibling,ref),entry(moduleFile,Buffer.from(wrapper))];
    const source=manifest([...others,...entries],store.limits);
    const result=role==='positive'?'pass':role==='exception'?'candidate-failed':'test-failed';
    const counts=role==='exception'?null:functionInspection.counts(role==='positive'?[]:[role]);
    return {role,source,expected:canonicalDigest({result,counts})};
  });
}

export function projectTestQualityAcceptance({projectId,folderBinding,task,baseline,store,inspections=[],functionChecks=[],
    checks=[],declarations=[],promptStyle,editMode,contextMode,testDesign,finalReadPolicy,expectationCheck,requiredChanges,repairReview,findingChecks,backend}){
  check(nonempty(projectId,256)&&nonempty(folderBinding,256)&&nonempty(task,6000)&&task===task.trim(),
    'invalid-quality-scope');
  const base=verifyManifest(baseline,store.limits);
  const paths=base.files.map(f=>f.path);
  const original=path=>{
    const entry=base.files.find(f=>f.path===path);
    check(entry,'missing-test-quality-input',path);
    return store.get(entry);
  };
  check(Array.isArray(inspections)&&Array.isArray(functionChecks)&&inspections.length+functionChecks.length>0&&
    inspections.length+functionChecks.length+checks.length<=12,'invalid-quality-groups');
  const ids=new Set(checks.map(rule=>rule.id));
  const driver=readRegular(fileURLToPath(new URL('./run-time-quality-driver.mjs',import.meta.url)),64*1024);
  check(expectationCheck===undefined||inspections.length>0&&expectationCheck==='reference-v1','invalid-expectation-check');
  const references=[];
  const cacheRegistry=new Map(),rules=[...checks],profilesToRegister=[...declarations];
  for(const entry of inspections){
    const legacy=entry==='run-time',def=legacy?timeInspection():entry;
    const report=validate(def,legacy);
    const {id,testFile,moduleFile,conditions}=def;
    check(!ids.has(id),'duplicate-quality-id');ids.add(id);
    const prefix=original(testFile),module=original(moduleFile);
    const sources=controlSources(def);
    // An existing target can be removed from the reference copy only. The
    // baseline and the submitted module are always tested verbatim.
    let modulePrefix=module;
    if(def.target.before!==undefined){
      const fragment=Buffer.from(def.target.before),start=module.indexOf(fragment);
      check(start>=0&&start===module.lastIndexOf(fragment),'ambiguous-quality-target');
      const end=start+fragment.length;
      sources.cut=[start,end];
      modulePrefix=Buffer.concat([module.subarray(0,start),module.subarray(end)]);
    }
    if(expectationCheck){
      const {common,reference,cut}=sources;
      references.push({testFile,moduleFile,common,reference,...(cut?{cut}:{})});
    }
    const kit=manifest([
      ['check.mjs',driver],['original.test.mjs',prefix],['original.mjs',module],
      ['quality.json',Buffer.from(JSON.stringify(sources))]
    ].map(([path,b])=>({path,mode:'100644',size:b.length,sha256:store.put(b)})),store.limits);
    register(def,report,kit,[testFile,moduleFile],{
      ...(legacy?{}:{qualitySteps:conditions.map(({id,label})=>({id,label})),
        qualityTarget:{moduleFile,testFile,name:def.target.name,parameters:def.target.parameters}}),
      calibrationCases:calibrationCases(def,report,base,store,modulePrefix)
    });
  }
  for(const def of functionChecks){
    const examples=functionExamples(def);
    const {id,moduleFile,exportName,cases}=def;
    check(!ids.has(id),'duplicate-quality-id');ids.add(id);
    const module=original(moduleFile);
    const mutable=cases.some(row=>row.args.some(x=>x!==null&&typeof x==='object'));
    const script=name=>readRegular(fileURLToPath(new URL(name,import.meta.url)),64*1024);
    const kit=manifest([
      ['check.mjs',script('./function-contract-driver.mjs')],['observe.mjs',script('./function-contract-observer.mjs')],
      ['contract.json',examples]
    ].map(([path,b])=>({path,mode:'100644',size:b.length,sha256:store.put(b)})),store.limits);
    register(def,functionInspection,kit,[moduleFile],{
      functionTarget:{moduleFile,exportName,count:cases.length,mutable},
      calibrationCases:functionControls(def,base,store,module,mutable)
    });
  }
  function register({id,description},report,kit,requiredPaths,metadata){
    const cache=makeRef('quality-'+id,1,kit.digest);
    cacheRegistry.set(cache.ref,{ref:cache,manifest:kit,origin:'owner:'+id+'-v1'});
    const declaration={id,version:1,image:nodeImage,network:'none',environment:{os:'linux',tools:['Node.js 24']},
      capabilities:[],writable:['/tmp','/out'],generated:['/out'],prepare:{requiredPaths,cache},
      commands:{test:command(['/usr/local/bin/node','/cache/check.mjs'],{
        parser:report.parser,minTests:report.steps.length,...(metadata.qualitySteps?{inspectionSteps:report.steps}:{}),
        limits:{wallMs:40000,logBytes:8192}})}};
    profilesToRegister.push(declaration);
    const expected=canonicalDigest({result:'pass',counts:report.counts([])});
    const negative=canonicalDigest({result:'test-failed',counts:report.counts(report.steps)});
    const bytes=Buffer.from(JSON.stringify({expected,baseline:negative,negative}));
    rules.push({id,description,method:'cli',phase:'test',oracleKind:'tests',requirementKind:'bug',inputs:paths,protection:[],
      ...metadata,
      profile:compileProfile(declaration).ref,oracle:{path:id+'.json',size:bytes.length,sha256:store.put(bytes)}});
  }
  const profiles=ownerProfiles(profilesToRegister);
  const runner=createRunner({registry:profiles,store,backend,cacheRegistry});
  return goalAcceptance({projectId,folderBinding,task,baseline:base,checks:rules,store,profiles,runner,
    oracleStore:store,promptStyle,editMode,contextMode,testDesign,finalReadPolicy,requiredChanges,repairReview,findingChecks,
    expectations:expectationCheck?testExpectations({references,baseline:base,store,backend}):undefined});
}
