import test from 'node:test';
import assert from 'node:assert/strict';
import {manifest,sha256} from './tree-store-v2.mjs';
import {checkRepairScope} from './repair-scope.mjs';

// A and B are two-line blocks. C, the next declaration and the footer must survive.
const A=['const a =','  "日本語🎨";'],B=['const b =','  2;'],C=['const c =','  3;'];
const L='// heading',R='// protected',edit='  return 1;',fixed='  return a;',path='source.mjs';
const anchor={path,after:C[1],before:R};
const rule=(...parts)=>({...anchor,parts});
const move={move:A},insert={insertLines:2};
const limits={maxFiles:3,maxEntries:5,maxBytes:2000000,maxFileBytes:1048576};
function compare(source,target,blockEdits,options={}){
  const objects=new Map(),store={limits,get:f=>objects.get(f.sha256)};
  function tree(lines){
    const str=typeof lines==='string'?lines:lines.join(options.eol??'\n')+(options.eol??'\n');
    const bytes=Buffer.from(str),key=sha256(bytes);objects.set(key,bytes);
    return manifest([{path,mode:'100644',size:bytes.length,sha256:key}],limits);
  }
  const scopeOrigin=tree(source),candidate=tree(target),baseline=tree('base\n');
  const policy={paths:[path],baselineDigest:baseline.digest,findingChecks:{scopeId:'scope',
    wholeLines:(options.whole??[edit]).map(before=>({path,before})),
    repairScope:{removeLeadingComments:options.comments??[],appendedTestTitles:[],blockEdits}}};
  return checkRepairScope({policy,store,baseline,scopeOrigin,candidate});
}
const old=[L,...A,...B,...C,R,edit],moved=[L,...B,...C,...A,R,fixed];
const movedAndInserted=[L,...C,...B,...A,R,fixed];
for(const eol of ['\n','\r\n']){
  test('positioned insertion, relocation and ordered composition '+JSON.stringify(eol),()=>{
    const prior=[L,...B,...C,R,edit];
    assert.equal(compare(prior,moved,[rule(insert)],{eol}).status,'clear');
    assert.equal(compare(old,moved,[rule(move)],{eol}).status,'clear');
    assert.equal(compare(prior,movedAndInserted,[rule({move:B},insert)],{eol}).status,'clear');
    assert.equal(compare(prior,[L,...C,...A,...B,R,fixed],[rule({move:B},insert)],{eol}).status,'violation');
  });
}

test('wrong destination, missing operation, old copy, deletion and modification do not pass',()=>{
  for(const target of [
    [L,...B,...A,...C,R,fixed],old,[L,...A,...B,...C,R,fixed],
    [L,...A,...B,...C,...A,R,fixed],[L,...B,...C,R,fixed],
    [L,...B,...C,...A,...A,R,fixed],moved.map(l=>l===A[0]?l+' ':l),
    moved.map(l=>l===C[1]?l+' ':l),moved.filter(l=>l!==B[1]),[...moved,'trailing'],
  ])assert.equal(compare(old,target,[rule(move)]).status,'violation',JSON.stringify(target));
});

test('the reported line is the actual protected edit, not the first shifted line',()=>{
  const bad=moved.map(l=>l===C[1]?'    3;':l);
  const changed=compare(old,bad,[rule(move)]);
  assert.equal(changed.status,'violation');assert.equal(changed.path,path);
  assert.equal(changed.line,5);
  assert.equal(compare(old,[...moved,'added'],[rule(move)]).line,moved.length+1);
});

test('missing or non-unique origin references do not determine a position',()=>{
  for(const [start,block]of [
    [[...old,...A],rule(move)],[[...old,C[1],R],rule(move)],
    [old,{...rule(move),before:'missing'}],[old,{...rule(move),after:L,before:R}],
    [old,rule({move:['unknown']})]
  ])assert.equal(compare(start,moved,[block]).status,'unknown');
});

test('insert exactly the declared span and preserve the next protected row and its EOL',()=>{
  const origin=[L,...B,...C,R,edit];
  const policy=[rule(insert)];
  for(const extra of [[],['only'],['',' '],[...A,'third'],['x\u2028y','z'],['x\rz','y'],['x\0z','z']]){
    assert.equal(compare(origin,[L,...B,...C,...extra,R,fixed],policy).status,'violation');
  }
  assert.equal(compare(origin,[L,...B,...C,'alternate','implementation',R,fixed],policy).status,'clear');
  assert.equal(compare(origin,[L,...B,...A,...C,R,fixed],policy).status,'violation');
  const lf=origin.join('\n')+'\n',crlf=moved.join('\r\n')+'\r\n';
  assert.equal(compare(lf,crlf,policy).status,'violation');
  assert.equal(compare(lf,moved.join('\n').replace(A[0]+'\n',A[0]+'\r\n')+'\n',policy).status,'violation');
});

test('opposite directions, explicit file edges and multiple gaps are resolved on the origin',()=>{
  const start={path,after:null,before:L,parts:[{move:C}]};
  const end={path,after:R,before:null,parts:[insert]};
  const prior=[L,...C,...B,R],expected=[...C,L,...B,R,...A];
  for(const policy of [[start,end],[end,start]]){
    assert.equal(compare(prior,expected,policy).status,'clear');
    assert.equal(compare(prior,[...C,L,...B,...A,R],policy).status,'violation');
  }
  assert.equal(compare([L,...B,...A,R],[L,...A,...B,R],
    [{path,after:L,before:B[0],parts:[move]}]).status,'clear');
  assert.equal(compare([L,...A,...B,...C,R],[L,...C,...B,...A,R],
    [{path,after:C[1],before:R,parts:[{move:B},move]}]).status,'clear');
});

test('overlap, an anchor that moves, and an unterminated moved line hold for clarification',()=>{
  const source=[L,...A,...B,...C,R];
  assert.equal(compare(source,moved,[rule(move,{move:[A[1],B[0]]})]).status,'unknown');
  assert.equal(compare(source,moved,[rule({move:C})]).status,'unknown');
  assert.equal(compare(source.join('\n'),moved,[{path,after:L,before:A[0],parts:[{move:[R]}]}]).status,'unknown');
  assert.equal(compare(source.join('\n'),moved,[{path,after:R,before:null,parts:[move]}]).status,'unknown');
});

test('multiple matches for a single line are fine when only one adjacent pair matches',()=>{
  const prefix=[C[1],'elsewhere',R];
  assert.equal(compare([...prefix,...old],[...prefix,...moved],[rule(move)]).status,'clear');
  assert.equal(compare([L,...A,C[1],'not adjacent',R],moved,[rule(move)]).status,'unknown');
});

test('do not count a retained or deleted leading comment as part of the moved body',()=>{
  const table='/* old\n'+'📝'.repeat(15000)+'*/\n';
  const from=old.join('\n')+'\n',to=moved.join('\n')+'\n',options={comments:[{path,firstLine:'/* old'}]};
  for(const keep of [false,true]){
    const prefix=keep?table:'';
    assert.equal(compare(table+from,prefix+to,[rule(move)],options).status,'clear');
    const c=compare(table+from,prefix+to.replace(C[1],C[1]+' '),[rule(move)],options);
    assert.equal(c.status,'violation');assert.equal(c.line,keep?7:5);
  }
});

test('a second copy cannot hide inside the authorized insertion or editable rows',()=>{
  const duplicate=[L,...B,...C,...A,...A,R,fixed];
  const a=compare(old,duplicate,[rule(move,insert)]);
  assert.equal(a.status,'violation');assert.equal(a.line,8);
  const b=compare(old,duplicate,[rule(insert,move)]);
  assert.equal(b.status,'violation');assert.equal(b.line,6);
  const extra=compare([...old,'tail'],[L,...B,...C,...A,R,...A],[rule(move)],{whole:[edit,'tail']});
  assert.equal(extra.status,'violation');assert.equal(extra.line,9);
});

test('only one leading table is removed when the next table is identical and lines are inserted',()=>{
  const table='/* old\nexample\n*/\n';
  const before=[L,...B,...C,R,edit].join('\n')+'\n';
  const after=moved.join('\n')+'\n';
  const options={comments:[{path,firstLine:'/* old'}]};
  for(const head of [table,table+table])
    assert.equal(compare(table+table+before,head+after,[rule(insert)],options).status,'clear');
  assert.equal(compare(table+table+before,after,[rule(insert)],options).status,'violation');
});
