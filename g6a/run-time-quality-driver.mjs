// Runs only in the registered, offline container. The parent owns the report.
// Each run loads the candidate tests in a fresh child with only its case readable.
import fs from 'node:fs';
import {run} from 'node:test';

const faults={
  valid:'valid',
  'valid-with-fallback':"valid&&fallback!=='時刻未記録'",
  zero:'value===0',
  negative:"typeof value==='number'&&Number.isFinite(value)&&value<0",
  fraction:"typeof value==='number'&&Number.isFinite(value)&&!Number.isInteger(value)",
  'numeric-string':"typeof value==='string'&&/^\\d+$/.test(value)",
  'empty-string':"value===''",
  null:'value===null',
  omitted:'value===undefined',
  nan:'Number.isNaN(value)',
  infinite:'value===Infinity||value===-Infinity',
  'above-range':'Number.isSafeInteger(value)&&value>8640000000000000',
  'default-label':"!valid&&fallback==='時刻未記録'",
  'custom-label':"!valid&&fallback!==''&&fallback!=='時刻未記録'",
  'empty-label':"!valid&&fallback===''"
};
const root='/tmp/quality',file=root+'/expiry-time.test.mjs',moduleFile=root+'/request-ui/expiry-time.mjs';
const prefix=fs.readFileSync('/cache/original.test.mjs'),base=fs.readFileSync('/cache/original.mjs','utf8');
const tests=fs.readFileSync('g6a/expiry-time.test.mjs');
const candidate=fs.readFileSync('g6a/request-ui/expiry-time.mjs');
const formatter=condition=>"function formatRunTime(value,fallback='時刻未記録'){\n"+
  '  const valid=validExpiryTime(value);\n'+
  (condition?"  if("+condition+")return 'MUTATED';\n":'')+
  "  return valid?new Date(value).toLocaleString('ja-JP'):fallback;\n}";
// Helpers in the control module resolve the unmodified local function.
// Only tests importing the target see the injected fault.
const control=condition=>base+'\n'+formatter()+'\nconst checkedFormatRunTime='+formatter(condition)+
  ';\nexport {checkedFormatRunTime as formatRunTime};\n';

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
  if(tests.length<=prefix.length||!tests.subarray(0,prefix.length).equals(prefix))return null;
  fs.mkdirSync(root+'/request-ui',{recursive:true});
  fs.writeFileSync(file,prefix);
  const prior=await suite(base);
  if(!prior||prior.some(c=>c.failed))return null;
  fs.writeFileSync(file,tests);
  const correct=await suite(control());
  if(!correct||correct.length<=prior.length||correct.some(c=>c.failed)||
    !prior.every((c,i)=>c.key===correct[i].key))return null;
  const sameTests=rows=>rows?.length===correct.length&&rows.every((c,i)=>c.key===correct[i].key);
  const actual=await suite(candidate);
  if(!sameTests(actual)||actual.some(c=>c.failed))return null;

  const checks=[];
  for(const [id,condition] of Object.entries(faults)){
    const rows=await suite(control(condition));
    if(!sameTests(rows)||rows.slice(0,prior.length).some(c=>c.failed))return null;
    checks.push({id,pass:rows.slice(prior.length).some(c=>c.assertion)});
  }
  return checks;
}

const checks=await inspect();
process.stdout.write(JSON.stringify(checks?{version:1,checks}:{version:1,invalid:true})+'\n');
process.exitCode=checks?.every(row=>row.pass)?0:1;
