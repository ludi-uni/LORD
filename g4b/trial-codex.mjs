// Qualification-only capability delivered by Core on its private bootstrap pipe.
// No operation changes the normal registry or infers an owner grant from login.
import assert from 'node:assert/strict';import {hash} from './protocol.mjs';import {boundaryRanges,cost,packet,schema} from '../g3b/live-adapter.mjs';
export const trialJob='g4e-codex-sol-ranges-01';
export const trialRoute=Object.freeze({id:'codex-trial-once',driver:'codex',role:'worker',model:'gpt-6.2-sol',destination:boundaryRanges.route,classification:'synthetic',maxJPY:0,costRevision:2,capabilities:['ranges-v1'],qualified:false});
export function checkTrial(g,input,now=Date.now()){
 assert.deepEqual(input,{role:'worker',model:trialRoute.model,classification:'synthetic',capability:'ranges-v1',destination:trialRoute.destination,maxJPY:0,costRevision:2,attempt:1});
 assert.ok(g&&g.job===trialJob&&g.approved===true&&g.owner==='request-owner'&&g.funding==='included-plan'&&g.noPaidCredits===true&&g.noAutoReload===true&&g.maxSubmissions===1&&Number.isSafeInteger(g.issued)&&Number.isSafeInteger(g.expires)&&g.issued<=now&&g.expires-now>=316000&&g.expires-g.issued<=900000);
 assert.ok(g.work===boundaryRanges.work&&g.inputDigest===hash(JSON.stringify(packet(1,boundaryRanges.scope)))&&g.contractDigest===hash(JSON.stringify(input))&&g.costDigest===hash(JSON.stringify(cost))&&g.schemaDigest===hash(schema));return trialRoute}
