import {createHash} from 'node:crypto';

const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = message => { throw new TypeError('normal-worker-report: '+message); };

function checkedRows(rows, label) {
  if (!Array.isArray(rows)) fail(label);
  return rows;
}

// Builds a compact report from LORD's durable operation ledger. It never trusts
// the worker's prose and fails if the ledger cannot describe one continuous
// sequence of approved versions.
export function normalWorkerReport({pin, rounds, current}) {
  if (!pin || !Array.isArray(pin.files) || !Array.isArray(rounds)) fail('shape');
  const paths = new Map();
  for (const row of pin.files) {
    if (!row || typeof row.path !== 'string' || !hash(row.digest) || paths.has(row.path)) fail('pin');
    paths.set(row.path, {original: row.digest, expected: row.digest, initial: row.digest, writes: 0, roundWrites: 0,
      lastRoundReads: []});
  }
  if (!paths.size) fail('pin');
  const now = new Map();
  for (const row of checkedRows(current, 'current')) {
    if (!row || typeof row.path !== 'string' || typeof row.content !== 'string' || !hash(row.digest) || now.has(row.path)) fail('current');
    if (digest(row.content) !== row.digest || !paths.has(row.path)) fail('current');
    now.set(row.path, row);
  }
  if (now.size !== paths.size || [...paths].some(([path]) => !now.has(path))) fail('current');

  let sequence = 0, finalWrite = -1;
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex++) {
    const operations = checkedRows(rounds[roundIndex], 'round');
    finalWrite = -1;
    for (const item of paths.values()) {
      item.roundWrites = 0;
      item.initial = item.expected;
    }
    const requested = new Map();
    const reads = new Map([...paths].map(([path]) => [path, []]));
    for (const op of operations) {
      if (!op || typeof op.action !== 'string') fail('operation');
      if (['read','write-requested','write-refused','updated'].includes(op.action) && !paths.has(op.path)) fail('foreign-path');
      if (!paths.has(op.path)) continue;
      const item = paths.get(op.path);
      if (op.action === 'read') {
        if (op.complete === true && hash(op.digest) && op.digest === item.expected) {
          const record = {sequence: ++sequence, digest: op.digest};
          reads.get(op.path).push(record);
        } else if (op.complete === true) fail('read');
      } else if (op.action === 'write-requested') {
        if (requested.size || !hash(op.before) || op.before !== item.expected ||
            !reads.get(op.path).some(read => read.digest === op.before && read.sequence > finalWrite) ||
            [...reads.values()].some(rows => !rows.length)) fail('write-requested');
        requested.set(op.path, op.before);
      } else if (op.action === 'write-refused') {
        if (requested.get(op.path) !== item.expected) fail('write-refused');
        requested.delete(op.path);
      } else if (op.action === 'updated') {
        if (!hash(op.digest) || requested.get(op.path) !== item.expected) fail('updated');
        requested.delete(op.path);
        item.expected = op.digest;
        item.writes++;
        item.roundWrites++;
        finalWrite = ++sequence;
      }
    }
    if (requested.size) fail('write-requested');
    for (const [path, item] of paths) {
      item.lastRoundReads = reads.get(path);
      if (!item.lastRoundReads.length || item.lastRoundReads.at(-1).sequence <= finalWrite) fail('missing-read');
    }
  }
  if (!rounds.length) fail('round');
  for (const [path, item] of paths) if (now.get(path).digest !== item.expected) fail('final');

  const lastRound = rounds.length;
  const roundHadWrites = [...paths.values()].some(item => item.roundWrites > 0);
  const files = [...paths].map(([path, item]) => {
    const workerReread = roundHadWrites
      ? item.lastRoundReads.some(read => read.sequence > finalWrite && read.digest === item.expected)
      : item.lastRoundReads.length >= 2 && item.lastRoundReads.at(-1).digest === item.expected;
    return {path, original: item.original, initial: item.initial, writes: item.writes,
      roundWrites: item.roundWrites, final: item.expected, workerReread};
  });
  return {round: lastRound, files};
}
