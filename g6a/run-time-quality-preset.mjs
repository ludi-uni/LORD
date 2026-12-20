import {runTimeMutationCheck} from './inspection-checks.mjs';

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

const examples=values=>`
  assert.equal(fn(1,'other'),new Date(1).toLocaleString('ja-JP'));
  for(const input of [0,-1,1.5,'1','',null,NaN,8640000000000001${values}])assert.equal(fn(input),'時刻未記録');
  assert.equal(fn(),'時刻未記録');
  assert.equal(fn(0,'other'),'other');
  assert.equal(fn(0,''),'');
`;

export function timeInspection(){
  return {
    id:runTimeMutationCheck.id,
    description:'生成テストの品質。既存テストを保ち、正しい日時関数と候補で全件合格するテストを追加し、日時や代替表示に関する15種類の誤りをすべて追加テストで検出します。',
    testFile:'g6a/expiry-time.test.mjs',moduleFile:'g6a/request-ui/expiry-time.mjs',
    target:{name:'formatRunTime',parameters:['value','fallback'],
      setup:"if(fallback===undefined)fallback='時刻未記録';const valid=validExpiryTime(value);",
      body:"return valid?new Date(value).toLocaleString('ja-JP'):fallback;"},
    conditions:Object.entries(faults).map(([id,when])=>({id,label:runTimeMutationCheck.labels[id],when})),
    calibration:{positive:examples(',Infinity'),missed:examples(''),missedIds:['infinite'],probeArgs:[1]}
  };
}
