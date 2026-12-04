// BgDesk host-side broker (isolation-stage implementation).
// Spec of BgDesk is UNCONFIRMED: this module ships a synthetic-data stub only.
// No real operation names, endpoints, credentials, or CLI profiles are touched.
// Default posture: disabled ('deny-all'). Enabling for a CLI requires the
// per-CLI effective-permission observation described in the handoff, which has
// not been performed for any CLI yet.
import {createHash, randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';

const sha256 = b => createHash('sha256').update(b).digest('hex');

// Operation registry: allowlist only. No arbitrary URLs, commands, or paths.
// kind 'read' may be granted to planner/technical-review/worker per role policy;
// 'change' is reserved for worker with explicit approval (not implemented here).
const OPERATIONS = {
  'bgdesk.readStub': {
    kind: 'read',
    // Args: {targetId} — a synthetic target identifier, NOT a URL/path/command.
    schema: {targetId: /^stub-[a-z0-9-]{1,40}$/},
    handler: ({targetId}) => ({targetId, body: `synthetic bgdesk payload for ${targetId}`, classification: 'synthetic / offline'})
  }
};

const MAX_RESULT_BYTES = 64 * 1024;
const MAX_CALLS_PER_TASK = 8; // same cap as file actions

// grant: {project, runId, phase, role, operations:[name], targets:[targetId],
//         connectionId, approvalRef, expiresAt} — minted by LORD at approval
// time; bound to project/run/phase/target/operation/connection/deadline.
// 'operations' empty or absent => '渡さない' (deny all).
export function bgdeskBroker({store, now = () => Date.now()} = {}) {
  const calls = new Map(); // runId+phase -> count
  const audit = (entry) => {
    const row = {at: now(), ...entry};
    store?.u?.('insert into bgdeskAudit values(?,?,?)', row.runId ?? null, row.at, JSON.stringify(row));
    return row;
  };

  function check(grant, req) {
    assert.ok(grant && typeof grant === 'object');
    const op = OPERATIONS[req.operation];
    if (!op) return {ok: false, reason: 'unknown operation'};
    if (!(grant.operations ?? []).includes(req.operation)) return {ok: false, reason: 'operation not granted'};
    if (op.kind === 'change' && grant.role !== 'worker') return {ok: false, reason: 'change requires worker phase approval'};
    if (op.kind === 'read' && !['planner', 'technical-review', 'worker'].includes(grant.role)) return {ok: false, reason: 'role may not read'};
    if (grant.role === 'planner' || grant.role === 'technical-review') {
      if (op.kind !== 'read') return {ok: false, reason: 'instructor/reviewer limited to read'};
    }
    if (grant.project !== req.project || grant.runId !== req.runId || grant.phase !== req.phase)
      return {ok: false, reason: 'grant bound to different project/run/phase'};
    if (grant.connectionId !== req.connectionId) return {ok: false, reason: 'different connection'};
    if (!(grant.targets ?? []).includes(req.args?.targetId)) return {ok: false, reason: 'target not granted'};
    if (grant.revokedAt) return {ok: false, reason: 'grant revoked'};
    if (!(grant.expiresAt > now())) return {ok: false, reason: 'grant expired'};
    const key = req.runId + ':' + req.phase;
    if ((calls.get(key) ?? 0) >= MAX_CALLS_PER_TASK) return {ok: false, reason: 'call limit exceeded'};
    for (const [k, re] of Object.entries(op.schema))
      if (!re.test(String(req.args?.[k] ?? ''))) return {ok: false, reason: `arg ${k} rejected`};
    return {ok: true, op, key};
  }

  // req: {project, runId, phase, operation, args, connectionId}
  function call(grant, req) {
    const intentId = randomUUID();
    const verdict = check(grant, req);
    if (!verdict.ok) {
      audit({runId: req.runId, phase: req.phase, operation: req.operation, intentId, decision: 'deny', reason: verdict.reason});
      return {denied: true, reason: verdict.reason};
    }
    audit({runId: req.runId, phase: req.phase, operation: req.operation, intentId, decision: 'allow', approvalRef: grant.approvalRef});
    calls.set(verdict.key, (calls.get(verdict.key) ?? 0) + 1);
    // Stub dispatch. Real dispatch must keep credentials host-side; never
    // inherit into CLI child env, prompts, results, audit, or UI.
    const result = verdict.op.handler(req.args);
    const payload = JSON.stringify(result);
    if (payload.length > MAX_RESULT_BYTES) {
      audit({runId: req.runId, intentId, decision: 'deny', reason: 'result too large'});
      return {denied: true, reason: 'result too large'};
    }
    audit({runId: req.runId, intentId, decision: 'result', digest: sha256(payload), bytes: payload.length});
    // Result is untrusted data: downstream must not execute instructions in it.
    return {denied: false, intentId, result, untrusted: true, digest: sha256(payload)};
  }

  function revoke(grant) { grant.revokedAt = now(); }
  return {call, revoke, OPERATIONS: Object.keys(OPERATIONS)};
}

// Self-test (synthetic stub only):
// node -e "import('./g6a/bgdesk-broker.mjs').then(m=>{const b=m.bgdeskBroker({now:()=>1e12});const g={project:'p',runId:'r',phase:'worker',role:'worker',operations:['bgdesk.readStub'],targets:['stub-demo'],connectionId:'c',approvalRef:'a',expiresAt:2e12};console.log(b.call(g,{project:'p',runId:'r',phase:'worker',operation:'bgdesk.readStub',args:{targetId:'stub-demo'},connectionId:'c'}));console.log(b.call(g,{project:'p',runId:'r',phase:'worker',operation:'bgdesk.readStub',args:{targetId:'stub-other'},connectionId:'c'}));})"
