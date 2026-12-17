import {inspection,browserCheckById,browserCheckByParser} from './browser-checks.mjs';

export const runTimeMutationCheck=inspection('run-time-test-quality','node-run-time-mutations-v1',{
  valid:'有効な日時', 'valid-with-fallback':'代替表示を指定した有効な日時', zero:'ゼロ', negative:'負数', fraction:'小数',
  'numeric-string':'数値文字列', 'empty-string':'空文字の入力', null:'null', omitted:'引数省略', nan:'NaN',
  infinite:'無限大', 'above-range':'日時の範囲超過', 'default-label':'既定の代替表示',
  'custom-label':'指定した代替表示', 'empty-label':'空文字の代替表示'
});

const checks=[runTimeMutationCheck];
export const inspectionById=id=>checks.find(item=>item.id===id)??browserCheckById(id);
export const inspectionByParser=parser=>checks.find(item=>item.parser===parser)??browserCheckByParser(parser);
