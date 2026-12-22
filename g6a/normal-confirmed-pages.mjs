import {createHash} from 'node:crypto';
import {Buffer} from 'node:buffer';
import {bodyPages} from './normal-body-pages.mjs';

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const scriptPath = /\.(?:[cm]?js|jsx)$/i;
const leadingPadding = /^\/\*( {1024,})\*\/\n/;

function validDocument(document) {
  return document && typeof document.path === 'string' && typeof document.content === 'string' &&
    typeof document.digest === 'string' && /^[a-f0-9]{64}$/.test(document.digest) &&
    ['original', 'current'].includes(document.version) && sha256(document.content) === document.digest;
}

function prefixFor(content) {
  const match = leadingPadding.exec(content);
  if (!match) return null;
  const prefix = match[0];
  return {prefix, spaces: match[1].length, bytes: Buffer.byteLength(prefix, 'utf8')};
}

// Omit only a pinned, unchanged leading padding comment. The returned chunks
// retain original UTF-8 offsets, so LORD can reconstruct the full body from
// confirmed plus the material sent to the model without trusting model prose.
export function confirmedBodyPages(documents, kiB = 48, originals) {
  if (!(originals instanceof Map)) throw new TypeError('originals must be a Map');
  if (!Array.isArray(documents) || documents.some(document => !validDocument(document)))
    throw new TypeError('invalid confirmed page document');
  for (const [path, content] of originals) {
    if (typeof path !== 'string' || typeof content !== 'string')
      throw new TypeError('invalid approved original');
  }

  const fullPages = bodyPages(documents, kiB);
  const eligible = new Map(), blocked = new Set();
  for (const document of documents) {
    if (blocked.has(document.path)) continue;
    if (!scriptPath.test(document.path) || !originals.has(document.path)) continue;
    const approved = prefixFor(originals.get(document.path));
    const current = prefixFor(document.content);
    if (!approved || !current || current.prefix !== approved.prefix) {
      eligible.delete(document.path);
      blocked.add(document.path);
      continue;
    }
    const key = document.path;
    const earlier = eligible.get(key);
    if (earlier && earlier.prefix !== approved.prefix) { eligible.delete(key); continue; }
    eligible.set(key, approved);
  }

  const confirmed = [];
  const stripped = documents.map(document => {
    const entry = eligible.get(document.path);
    if (!entry) return document;
    const prefix = entry.prefix;
    confirmed.push({path: document.path, version: document.version, digest: document.digest,
      spaces: entry.spaces, bytes: entry.bytes, prefixDigest: sha256(prefix)});
    return {...document, content: document.content.slice(prefix.length), confirmedBytes: entry.bytes};
  });

  if (!confirmed.length) return {pages: fullPages, confirmed: [], fullPages: fullPages.length};
  let pages;
  try { pages = bodyPages(stripped, kiB); }
  catch { return {pages: fullPages, confirmed: [], fullPages: fullPages.length}; }
  if (!pages.length || pages.length >= fullPages.length)
    return {pages: fullPages, confirmed: [], fullPages: fullPages.length};

  pages = pages.map(page => ({chunks: page.chunks.map(chunk => {
    const bytes = chunk.confirmedBytes ?? 0;
    const {confirmedBytes, ...rest} = chunk;
    return {...rest, offset: rest.offset + bytes};
  })}));
  // Verify the exact on-wire layout before issuing any abbreviated request.
  for (const page of pages) {
    if (Buffer.byteLength(JSON.stringify(page)) > kiB * 1024)
      return {pages: fullPages, confirmed: [], fullPages: fullPages.length};
  }
  const chunks = pages.flatMap(page => page.chunks);
  for (const doc of documents) {
    const same = item => item.path === doc.path && item.version === doc.version;
    const info = confirmed.find(same);
    let restored = info ? '/*' + ' '.repeat(info.spaces) + '*/\n' : '';
    let offset = Buffer.byteLength(restored);
    if (info && (offset !== info.bytes || sha256(restored) !== info.prefixDigest))
      throw new Error('confirmed prefix mismatch');
    for (const chunk of chunks.filter(same)) {
      if (chunk.offset !== offset || chunk.digest !== doc.digest) throw new Error('body range mismatch');
      restored += chunk.content;
      offset += Buffer.byteLength(chunk.content);
    }
    if (restored !== doc.content || sha256(restored) !== doc.digest) throw new Error('body reconstruction mismatch');
  }
  return {pages, confirmed, fullPages: fullPages.length};
}
