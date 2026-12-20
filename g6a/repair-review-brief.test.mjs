import test from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from './tree-store-v2.mjs';
import {repairReviewBrief} from './repair-review-brief.mjs';

const page=(path,beforeDigest,afterDigest,parts,last=true)=>({previousDigest:'prior',candidateDigest:'current',path,beforeDigest,afterDigest,kind:'edit',parts,last});
const hunk=(before,offset=0,length=0,index=0)=>({index,line:1,offset,length,beforeOffset:0,beforeBytes:Buffer.byteLength(before),before});
const readOf=(path,content)=>({path,content,digest:sha256(Buffer.from(content))});

test('builds public status-only, labelled prior to current repair hunks from bound evidence',()=>{
  const current='new\n', prior='old\n', beforeDigest=sha256(Buffer.from(prior)),afterDigest=sha256(Buffer.from(current));
  const packet={candidateDigest:'current',checks:[{id:'scope',status:'passed'},{id:'test',status:'failed'}],files:[{path:'a.mjs',beforeDigest:'base',afterDigest,kind:'append'}],repair:{previousDigest:'prior',files:[{path:'a.mjs',beforeDigest,afterDigest,kind:'edit',hunks:[{line:1,offset:0,length:4,before:prior}]}]}};
  const out=repairReviewBrief({packet,pages:[],read:path=>path==='a.mjs'?readOf(path,current):null,limit:4096});
  assert.deepEqual(out.checks,packet.checks);
  assert.equal(out.truncated,false);
  assert.deepEqual(out.changes,[{path:'a.mjs',beforeDigest,afterDigest,kind:'edit',cumulativeKind:'append',hunks:[{line:1,offset:0,length:4,prior:{text:prior,bytes:4,received:4,complete:true},current:{text:current,bytes:4}}]}]);
  assert.doesNotMatch(JSON.stringify(out),/candidateDigest|previousDigest/);
});

test('joins contiguous R33 parts, reports incomplete old evidence, and derives current only from an exact read',()=>{
  const prior='/* old */', current='/* new */', beforeDigest=sha256(Buffer.from(prior)),afterDigest=sha256(Buffer.from(current));
  const first=page('a.mjs',beforeDigest,afterDigest,[{...hunk('/* ',0,Buffer.byteLength(current)),beforeBytes:Buffer.byteLength(prior)}],false);
  const last=page('a.mjs',beforeDigest,afterDigest,[{...hunk('old */',0,Buffer.byteLength(current)),beforeOffset:3,beforeBytes:Buffer.byteLength(prior)}]);
  const packet={candidateDigest:'current',checks:[{id:'scope',status:'passed'}],files:[{path:'a.mjs',beforeDigest:'base',afterDigest,kind:'edit'}],repair:{previousDigest:'prior',files:[]}};
  const complete=repairReviewBrief({packet,pages:[first,last],read:()=>readOf('a.mjs',current),limit:4096});
  assert.equal(complete.changes[0].hunks[0].prior.complete,true);
  assert.deepEqual(complete.changes[0].hunks[0].prior.comment,{open:'/*',close:'*/',firstCloseAtEnd:true});
  const partial=repairReviewBrief({packet,pages:[first],read:()=>readOf('a.mjs',current),limit:4096});
  assert.deepEqual(partial.changes[0].hunks[0].prior,{bytes:9,received:3,complete:false,text:'/* '});
  assert.equal(partial.changes[0].incomplete,true);
  assert.equal(partial.truncated,false);
  const unread=repairReviewBrief({packet,pages:[first],read:()=>null,limit:4096});
  assert.equal(unread.changes[0].unread,true);
  assert.deepEqual(unread.changes[0].hunks[0].current,{unread:true});
  assert.deepEqual(unread.omitted,{unread:1});
  assert.equal(repairReviewBrief({packet,pages:[first,last],read:()=>readOf('a.mjs','wrong'),limit:4096}),null);
});


test('keeps the surrounding numerals and the cumulative edits on the last page',()=>{
  const body='notify(160);\n',old='notify(2200);\n',f=readOf('a',body);
  const packet={candidateDigest:'current',checks:[{id:'scope',status:'passed'}],
    files:[{path:'a',beforeDigest:'base',afterDigest:f.digest,kind:'edit',hunks:[{offset:0,length:12,before:'skip();'}]}],
    repair:{previousDigest:'prior',files:[{path:'a',beforeDigest:sha256(old),afterDigest:f.digest,kind:'edit',truncated:true}]}};
  const current=page('a',sha256(old),f.digest,[hunk('220',7,2)]);
  const c=repairReviewBrief({packet,pages:[current],read:()=>f,limit:4096}).changes[0];
  assert.deepEqual(c.hunks[0].around,{prefix:'notify(',suffix:'0);'});
  assert.equal(c.cumulative[0].prior.text,'skip();');
  assert.equal(c.cumulative[0].current.text,'notify(160);');
  for(const changed of [{previousDigest:'wrong'},{path:'other'},{candidateDigest:'old'},
    {parts:[{...current.parts[0],index:2}]},{parts:[{...current.parts[0],before:'xxx'}]}])
    assert.equal(repairReviewBrief({packet,pages:[{...current,...changed}],read:()=>f,limit:4096}),null);
});

test('a page ending inside a block comment is not proof of a complete comment',()=>{
  const f=readOf('f',''),s='/* note */ alert(); /* rest */';
  const packet={candidateDigest:'current',checks:[],files:[{path:'f',beforeDigest:'base',afterDigest:f.digest,kind:'edit'}]};
  const p=page('f',sha256(s),f.digest,[hunk(s)]);
  const brief=repairReviewBrief({packet,pages:[p],read:()=>f,limit:4096});
  assert(!brief.changes[0].hunks[0].prior.comment);
});

test('does not silently discard changes when the limit cannot represent the minimum',()=>{
  const prior='old', current='new', beforeDigest=sha256(Buffer.from(prior)),afterDigest=sha256(Buffer.from(current));
  const packet={candidateDigest:'current',checks:[{id:'scope',status:'passed'}],files:[{path:'a',beforeDigest:'base',afterDigest,kind:'edit'}],repair:{previousDigest:'prior',files:[{path:'a',beforeDigest,afterDigest,kind:'edit',hunks:[{line:1,offset:0,length:3,before:prior}]}]}};
  assert.equal(repairReviewBrief({packet,pages:[],read:()=>readOf('a',current),limit:10}),null);
  const out=repairReviewBrief({packet,pages:[],read:()=>readOf('a',current),limit:180});
  assert.ok(Buffer.byteLength(JSON.stringify(out))<=180);
  assert.equal(out.truncated,true);
  assert.ok(out.omitted);
});

test('rejects inconsistent page identities and noncontiguous offsets',()=>{
  const prior='old', current='new', beforeDigest=sha256(Buffer.from(prior)),afterDigest=sha256(Buffer.from(current));
  const packet={candidateDigest:'current',checks:[],files:[{path:'a',beforeDigest:'base',afterDigest,kind:'edit'}],repair:{previousDigest:'prior',files:[]}};
  const invalid=page('a',beforeDigest,afterDigest,[{...hunk('o'),beforeOffset:1,beforeBytes:3}]);
  assert.equal(repairReviewBrief({packet,pages:[invalid],read:()=>readOf('a',current),limit:4096}),null);
});
