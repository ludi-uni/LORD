// Runs only in the registered, offline container. The parent owns the report.
// It validates an appended test's expectation against the registered reference.
import fs from 'node:fs';
import {run} from 'node:test';
import {dirname,join} from 'node:path';

const {testFile,moduleFile:modulePath,common,reference,cut}=JSON.parse(fs.readFileSync('/cache/quality.json','utf8'));
const root='/tmp/quality',file=join(root,testFile),moduleFile=join(root,modulePath);
const prefix=fs.readFileSync('/cache/original.test.mjs'),base=fs.readFileSync('/cache/original.mjs');
const tests=fs.readFileSync(testFile);
const prefixModule=cut?Buffer.concat([base.subarray(0,cut[0]),base.subarray(cut[1])]):base;
const control=Buffer.concat([prefixModule,Buffer.from(common+reference)]);
const appendedFirst=prefix.toString('utf8').split('\n').length;
const appendedLast=tests.toString('utf8').split('\n').length;

function assertionLine(error){
  const stack=error?.cause?.stack;
  if(typeof stack!=='string')return null;
  const escaped=file.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const match=stack.match(new RegExp('(?:file://)?'+escaped+':(\\d+):\\d+'));
  const line=Number(match?.[1]);
  return appendedDefinitionLine(line);
}

function appendedDefinitionLine(line){
  return Number.isInteger(line)&&line>=appendedFirst&&line<=appendedLast?line:null;
}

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
    // Children finish before their parent. Its aggregate failure is not a
    // second failing test and must never be blamed for the child assertion.
    const childFailed=failedParents.delete(data.nesting);
    const aggregate=failed&&childFailed&&error?.failureType==='subtestsFailed';
    if((assertion||aggregate)&&data.nesting>0)failedParents.add(data.nesting-1);
    cases.push({key:JSON.stringify([data.line,data.column,data.nesting,data.name]),failed,assertion,aggregate,
      line:assertionLine(error),definition:appendedDefinitionLine(data.line),
      invalid:data.file!==file||data.skip||data.todo||data.details.type!=='test'||
        (failed?!assertion&&!aggregate:childFailed)});
  }
  const counts=summary?.counts;
  if(!counts||failedParents.size||counts.tests!==cases.length||counts.cancelled||counts.skipped||counts.todo||
    counts.failed!==cases.filter(c=>c.failed).length||summary.success!==(counts.failed===0))return null;
  return cases;
}

function result(status,line=null){
  return {version:1,status,line};
}

async function inspect(){
  if(tests.length<=prefix.length||!tests.subarray(0,prefix.length).equals(prefix))return result('tests-invalid');
  fs.mkdirSync(dirname(moduleFile),{recursive:true});
  fs.mkdirSync(dirname(file),{recursive:true});
  fs.writeFileSync(file,prefix);
  const prior=await suite(base);
  if(!prior||prior.some(c=>c.failed||c.invalid))return result('unconfirmed');


  fs.writeFileSync(file,tests);
  const actual=await suite(control);

  if(!actual||actual.some(c=>c.invalid))return result('tests-invalid');
  if(actual.length<=prior.length||!prior.every((c,i)=>c.key===actual[i].key&&!actual[i].failed))return result('tests-invalid');

  const appended=actual.slice(prior.length);
  if(!appended.some(c=>c.failed))return result('clear');
  const assertion=appended.find(c=>c.failed&&c.assertion);
  if(assertion)return result('mismatch',assertion.line??assertion.definition);
  return result('tests-invalid');
}

// Driver or runner failures are not claims about the submitted test.
const outcome=await inspect().catch(()=>result('unconfirmed'));
process.stdout.write(JSON.stringify(outcome)+'\n');
