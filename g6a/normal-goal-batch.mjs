// One complete, bounded read for an approved normal GOAL. The caller supplies
// the trusted file facade and decides whether this material was ever delivered.
import {createHash} from 'node:crypto';
import {Buffer} from 'node:buffer';

const MAX_BATCH_BYTES = 48 * 1024;
const INVALID_RESULT = '一括読取の版または一覧が一致しません。';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function captureGoalBatch(source, scope, check) {
  const listings = [];
  const files = [];

  for (const {path, digest} of scope.directories) {
    check();
    const listing = source.list(path, {cursor: 0, limit: 100, withInventory: true});
    if (listing?.path !== path || !Array.isArray(listing.entries) || listing.next === undefined) {
      throw new Error(INVALID_RESULT);
    }

    // The trusted API signs the entire inventory, even on page one. Check
    // the pin first; a page is never a complete inventory or read evidence.
    if (listing.inventoryDigest !== digest || listing.entries.length > 100) throw new Error(INVALID_RESULT);
    const entries = [];
    for (const entry of listing.entries) {
      const name = entry?.name;
      const entryPath = entry?.path;
      const kind = entry?.kind;
      if (typeof name !== 'string' ||
          entryPath !== (path === '' ? name : `${path}/${name}`) ||
          (kind !== 'file' && kind !== 'folder')) {
        throw new Error(INVALID_RESULT);
      }
      entries.push({name, path: entryPath, kind});
    }

    if (listing.next !== null) {
      if (listing.next !== 100 || entries.length !== 100) throw new Error(INVALID_RESULT);
      return null;
    }
    const inventoryDigest = sha256(JSON.stringify(entries));
    if (inventoryDigest !== digest) throw new Error(INVALID_RESULT);
    listings.push({path, entries, inventoryDigest});
  }

  for (const path of scope.paths) {
    check();
    const file = source.read(path);
    if (file?.path !== path) {
      throw new Error(INVALID_RESULT);
    }
    const {digest, content} = file;
    // In Unicode mode a surrogate pair is one code point, so this only matches lone surrogates.
    if (typeof content !== 'string' || /[\uD800-\uDFFF]/u.test(content) || sha256(content) !== digest) {
      throw new Error(INVALID_RESULT);
    }
    files.push({path, digest, content});
  }

  const batch = {listings, files};
  return batch;
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

// A bounded normal GOAL read can be delivered in two complete, independently
// pinned pages. A page never represents only part of a file or directory.
export function readGoalBatchPages(source, scope, check) {
  const batch = captureGoalBatch(source, scope, check);
  if (batch === null) return null;
  if (byteSize(batch) <= MAX_BATCH_BYTES) return [batch];

  // Splitting is only useful when the two independently complete groups both
  // fit. A caller must fall back to ordinary reads for any larger group.
  if (!batch.listings.length || !batch.files.length) return null;
  const pages = [
    {listings: batch.listings, files: []},
    {listings: [], files: batch.files},
  ];
  return pages.every((page) => byteSize(page) <= MAX_BATCH_BYTES) ? pages : null;
}

export function readGoalBatch(source, scope, check) {
  const pages = readGoalBatchPages(source, scope, check);
  return pages?.length === 1 ? pages[0] : null;
}
