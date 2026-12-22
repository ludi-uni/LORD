import {Buffer} from 'node:buffer';

const supportedKiB = new Set([24, 48]);
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function validate(documents, kiB) {
  if (!supportedKiB.has(kiB)) throw new TypeError('body page size must be 24 or 48 KiB');
  if (!Array.isArray(documents)) throw new TypeError('documents must be an array');
  for (const document of documents) {
    if (!document || typeof document.path !== 'string' || typeof document.digest !== 'string' ||
        typeof document.content !== 'string' || !['original', 'current'].includes(document.version))
      throw new TypeError('invalid body page document');
  }
}

function boundaries(text) {
  const result = [0];
  for (let index = 0; index < text.length;) {
    const point = text.codePointAt(index);
    index += point > 0xffff ? 2 : 1;
    result.push(index);
  }
  return result;
}

// Pages carry byte offsets so a receiver can reconstruct every approved body
// exactly, while each JSON page remains independently bounded.
export function bodyPages(documents, kiB = 48) {
  validate(documents, kiB);
  const limit = kiB * 1024, pages = [];
  let chunks = [];
  const finish = () => { if (chunks.length) { pages.push({chunks}); chunks = []; } };
  const fits = chunk => bytes({chunks: [...chunks, chunk]}) <= limit;

  for (const document of documents) {
    if (document.content.length === 0) {
      const chunk = {...document, offset: 0, content: ''};
      if (!fits(chunk) && chunks.length) finish();
      if (!fits(chunk)) throw new RangeError('body page metadata exceeds the selected limit');
      chunks.push(chunk);
      continue;
    }
    const points = boundaries(document.content);
    let point = 0, offset = 0;
    while (point < points.length - 1) {
      let low = point + 1, high = points.length - 1, best = -1;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const content = document.content.slice(points[point], points[middle]);
        const chunk = {...document, offset, content};
        if (fits(chunk)) { best = middle; low = middle + 1; }
        else high = middle - 1;
      }
      if (best === -1) {
        if (chunks.length) { finish(); continue; }
        throw new RangeError('body page metadata exceeds the selected limit');
      }
      const content = document.content.slice(points[point], points[best]);
      chunks.push({...document, offset, content});
      offset += Buffer.byteLength(content, 'utf8');
      point = best;
      if (point < points.length - 1) finish();
    }
  }
  finish();
  return pages;
}
