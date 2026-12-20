import {inspection,browserCheckById,browserCheckByParser} from './browser-checks.mjs';

export const runTimeMutationCheck=inspection('run-time-test-quality','node-run-time-mutations-v1',{
  valid:'有効な日時', 'valid-with-fallback':'代替表示を指定した有効な日時', zero:'ゼロ', negative:'負数', fraction:'小数',
  'numeric-string':'数値文字列', 'empty-string':'空文字の入力', null:'null', omitted:'引数省略', nan:'NaN',
  infinite:'無限大', 'above-range':'日時の範囲超過', 'default-label':'既定の代替表示',
  'custom-label':'指定した代替表示', 'empty-label':'空文字の代替表示'
});

// Opt-in for registered synchronous functions only. A user-defined rule ID is
// never sufficient on its own to select or impersonate this report.
export const functionInspection=inspection('function-contract','node-function-contract-v1',{
  result:'戻り値・境界値',input:'入力の変更',output:'標準出力・標準エラー',state:'関数・外部状態の変更'
});

export const qualityParser='node-test-quality-v1';
// The command pins the ordered IDs. Never learn the allowed keys from stdout.
export function qualityReport(steps){
  if(!Array.isArray(steps)||steps.length<1||steps.length>64||new Set(steps).size!==steps.length||
    !Array.from(steps).every(id=>typeof id==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(id)&&
      !Object.hasOwn(Object.prototype,id)))return undefined;
  return inspection('test-quality',qualityParser,Object.fromEntries(steps.map(id=>[id,id])));
}

export const isQualityInspection=item=>item===runTimeMutationCheck||item?.parser===qualityParser;

export const isCalibratedInspection=item=>isQualityInspection(item)||item===functionInspection;

const checks=[runTimeMutationCheck];
export function inspectionById(id,groups,functionChecks){
  if(Array.isArray(functionChecks)&&functionChecks.some(item=>item.id===id))return functionInspection;
  const known=checks.find(item=>item.id===id)??browserCheckById(id);
  if(known||!Array.isArray(groups))return known;
  const steps=groups.find(group=>group.id===id)?.steps;
  if(!Array.isArray(steps)||!qualityReport(steps.map(step=>step?.id))||
    !steps.every(step=>typeof step.label==='string'&&step.label.trim()&&!/[\x00-\x1f\x7f]/.test(step.label)))return undefined;
  return inspection(id,qualityParser,Object.fromEntries(steps.map(step=>[step.id,step.label])));
}
export const inspectionByParser=parser=>parser===functionInspection.parser?functionInspection:
  checks.find(item=>item.parser===parser)??browserCheckByParser(parser);
