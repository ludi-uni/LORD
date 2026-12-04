import {createHash} from 'node:crypto';
export const hash=s=>createHash('sha256').update(s).digest('hex');
export const spec=Object.freeze({version:1,project:'lord-g2-fixture',revision:1,authority:'local-only:no-tools:no-network',deliverable:'local:manifest',acceptance:'fixture-golden-v1',inputDigest:hash('a,b\n1,2'),jobLimitMs:900000,quotaWaitMs:120000,adapterLimitMs:5000,providerUnits:0,route:'fixture:local',tenant:'synthetic',purpose:'csv-code',input:'a,b\n1,2',class:'PUBLIC-SYNTHETIC',procedure:'generate-verify-local',maxAttempts:2,fee:0});
export function packet(repair=false){return {...spec,feedback:repair?'VALUE':null}}
export function inspect(p){if (![false,true].some(r=>JSON.stringify(packet(r))===JSON.stringify(p))) throw Error('packet denied');}
