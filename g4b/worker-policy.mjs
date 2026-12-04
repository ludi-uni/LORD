import fs from 'node:fs';import assert from 'node:assert/strict';
export const workers=JSON.parse(fs.readFileSync(new URL('./worker-profiles.json',import.meta.url)));
export const fixedDigest='dcfeaf8df8322741052d86b8ab91206b6e691766b38372961369b5eb30ba4905';
// Owner-approved synthetic snapshot only, never authorize a real quota transition from client data.
export function workerChoice(c,now=Date.now()){
 const w=c.worker;assert.ok(w&&c.classification==='synthetic'&&c.destination==='offline'&&c.maxJPY===0&&c.costRevision===2&&c.capability==='ranges-v1'&&c.role==='worker'&&(!c.attempt||c.attempt===1),'worker contract denied');
 assert.deepEqual(Object.keys(w).sort(),['audience','digest','expires','primary','secondary'].sort());assert.ok(['available','exhausted-before-start','unknown','running','unavailable'].includes(w.primary)&&['available','unknown','unavailable'].includes(w.secondary));assert.equal(w.digest,fixedDigest);assert.ok(Number.isSafeInteger(w.expires)&&w.expires>now&&w.expires<=now+360000,'expired or unbounded');
 if(w.audience==='closed-candidate'){if(w.primary==='available')return 'devin';throw Error('wait until deadline')}
 assert.equal(w.audience,'public-approved');if(w.primary==='available')return 'logfare';if(w.primary==='exhausted-before-start'&&w.secondary==='available')return 'qoder';throw Error('wait until deadline');
}
