// Read-only projection of the five previously delivered, public synthetic artifacts. No grants or replay.
import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {hash} from '../g4b/protocol.mjs';const pins=Object.freeze({'g3d-ranges-v1':'a0b17b063fe632335beb5066ee8dd156aca3fce2e5ddccf76d9794e3c30b574e','g4e-codex-sol-ranges-01':'2bf9b97ec322f9ff45caac87978164fa8dcc62d97f959548dd2b879de441a237','g5b7-ledger-delegation-01':'aaebf2cdf4df28d62f179cfc08bef75f79f7be2cdcbfd98d2e95eb1fceb6c4e8','g6d-web-ledger-01':'a16c9f5e5fd9bbd55dddd4e1b2edff2e76a0cac0e017c6980e50661bfd641e2d','g6f-ledger-outcome-01':'e83c98c2af0c2bc1759020443b0060fcea6c4f467eb990814d4381db5355b54e'});
const titles=Object.freeze({
  'g3d-ranges-v1':'整数列を連続区間にまとめる（初版）',
  'g4e-codex-sol-ranges-01':'整数列を連続区間にまとめる（Codex 版）',
  'g5b7-ledger-delegation-01':'台帳の分類別集計（分担実装）',
  'g6d-web-ledger-01':'台帳の分類別集計（Web 依頼）',
  'g6f-ledger-outcome-01':'台帳の分類別集計（対話から作成）'
});
export const archiveRows=c=>Object.entries(pins).flatMap(([id,digest])=>c.q("select i.j from inbox i join jobs j on i.j=j.id where i.j=? and i.kind='delivery' and j.state='delivered' and i.digest=?",id,digest)?[{j:id,kind:'delivery',archiveLabel:'保存済み納品 · '+id,displayTitle:titles[id],digest}]:[]);export function archive(c,id){const r=archiveRows(c).find(x=>x.j===id);assert.ok(r);const p=path.join(c.root,id+'.delivery.json');assert.equal(fs.realpathSync(p),p);const b=fs.readFileSync(p);assert.equal(hash(b),r.digest);return {files:JSON.parse(b),digest:r.digest}}
