// Runs only in the registered, offline container. The parent owns the report.
// Each run loads the candidate tests in a fresh child with only its case readable.
import fs from 'node:fs';
import {run} from 'node:test';
import {dirname,join} from 'node:path';

const {testFile,moduleFile:modulePath,common,reference,mutants,cut}=JSON.parse(fs.readFileSync('/cache/quality.json','utf8'));
const root='/tmp/quality',file=join(root,testFile),moduleFile=join(root,modulePath);
const prefix=fs.readFileSync('/cache/original.test.mjs'),base=fs.readFileSync('/cache/original.mjs');
const tests=fs.readFileSync(testFile),candidate=fs.readFileSync(modulePath);
const prefixModule=cut?Buffer.concat([base.subarray(0,cut[0]),base.subarray(cut[1])]):base;
const control=source=>Buffer.concat([prefixModule,Buffer.from(common+source)]);

async function suite(source){
  fs.writeFileSync(moduleFile,source);
  const cases=[];
  const failedParents=new Set();
  let summary;
  for await(const {type,data} of run({files:[file],concurrency:1,isolation:'process',timeout:5000,
    execArgv:['--permission','--allow-fs-read='+root]})){
    if(type==='test:summary'&&!data.file)summary=data;
    if(type!=='test:pass'&&type!=='test:fail')continue;
    const error=data.details.error;
    const failed=type==='test:fail';
    const assertion=failed&&error?.failureType==='testCodeFailure'&&error.cause?.code==='ERR_ASSERTION';
    // Children finish before their parent. Consume its marker even on pass so
    // a sibling can never explain another parent's subtestsFailed notification.
    const childFailed=failedParents.delete(data.nesting);
    const aggregate=failed&&childFailed&&error?.failureType==='subtestsFailed';
    if((assertion||aggregate)&&data.nesting>0)failedParents.add(data.nesting-1);
    cases.push({key:JSON.stringify([data.line,data.column,data.nesting,data.name]),failed,assertion,
      invalid:data.file!==file||data.skip||data.todo||data.details.type!=='test'||
        (failed?!assertion&&!aggregate:childFailed)});
  }
  const counts=summary?.counts;
  if(!counts||failedParents.size||counts.tests!==cases.length||counts.cancelled||counts.skipped||counts.todo||
    cases.some(c=>c.invalid)||counts.failed!==cases.filter(c=>c.failed).length||
    summary.success!==(counts.failed===0))return null;
  return cases;
}

async function inspect(){
  if(tests.length<=prefix.length||!tests.subarray(0,prefix.length).equals(prefix))return 'tests-invalid';
  fs.mkdirSync(dirname(moduleFile),{recursive:true});
  fs.mkdirSync(dirname(file),{recursive:true});
  fs.writeFileSync(file,prefix);
  const prior=await suite(base);
  if(!prior||prior.some(c=>c.failed))return 'baseline-failed';
  fs.writeFileSync(file,tests);
  const correct=await suite(control(reference));
  if(!correct||correct.length<=prior.length||correct.some(c=>c.failed)||
    !prior.every((c,i)=>c.key===correct[i].key))return 'tests-invalid';
  const sameTests=rows=>rows?.length===correct.length&&rows.every((c,i)=>c.key===correct[i].key);
  const actual=await suite(candidate);
  if(!sameTests(actual)||actual.some(c=>c.failed))return 'candidate-failed';

  const checks=[];
  for(const {id,source} of mutants){
    const rows=await suite(control(source));
    if(!sameTests(rows)||rows.slice(0,prior.length).some(c=>c.failed))return 'mutation-invalid';
    checks.push({id,pass:rows.slice(prior.length).some(c=>c.assertion)});
  }
  return checks;
}

// Failures of the driver itself are not errors in the submitted test code.
const checks=await inspect().catch(()=>'inspection-error');
process.stdout.write(JSON.stringify(Array.isArray(checks)?{version:1,checks}:{version:1,invalid:checks})+'\n');
process.exitCode=Array.isArray(checks)&&checks.every(row=>row.pass)?0:1;
