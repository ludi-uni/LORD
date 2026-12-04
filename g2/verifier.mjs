import {hash} from './policy.mjs';
// Golden bytes maintained on the verifier side, never import or execute the candidate.
const golden={'convert.mjs':`export const convert = csv => { const [h,...rows]=csv.trim().split('\\n').map(x=>x.split(',')); return rows.map(r=>Object.fromEntries(h.map((k,i)=>[k,r[i]]))); };`,'convert.test.mjs':`import assert from 'node:assert/strict'; import {convert} from './convert.mjs'; assert.deepEqual(convert('a,b\\n1,2'),[{a:'1',b:'2'}]);`};
export function verify(raw){if(raw!==JSON.stringify(golden))throw Error('VALUE');return JSON.stringify({check:'fixture-golden-v1',manifest:hash(raw),expected:hash(JSON.stringify(golden))});}
