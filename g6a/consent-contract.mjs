import {isDeepStrictEqual} from 'node:util';
import {KIND} from './approval.mjs';

// Independent of execution revision, whose pins are deliberately unchanged.
export const CONSENT_VERSION=1;
export const CONSENT_FIELDS=['consentVersion','constraints','scope','notVerified','routeProviders','transmission','irreversible'];
export const WORKSPACE_CONSENT_FIELDS=CONSENT_FIELDS.filter(k=>k!=='scope');
const routes={planner:'gpt-6.2-sol','technical-review':'gpt-6.2-sol',worker:'swe-2-1'};
const workspaceScope=[{path:'src/',ops:['add']},{path:'test/',ops:['add']}];
const workspaceTools=['read-snapshot','edit-workspace'];
const pureKeys=['projectId','contractId','execution','revision','template','classification','destination','maxJPY','costRevision','due','budget','review','routes','tasks','brief','source','notes',...CONSENT_FIELDS].sort();

// Descriptions bind the existing code paths, not new permissions. Their values are
// recomputed on approval; an arbitrary self-description cannot make a body approvable.
export function expectedConsent(kind,s) {
  if(kind===KIND.project) {
    if(s?.destination!=='approved-role-cli'||s.classification!=='synthetic'||s.maxJPY!==0||s.budget!==5||s.execution?.externalEffects!==false
      ||!isDeepStrictEqual(s.routes,routes)||Object.hasOwn(s,'tools')) return null;
    return {consentVersion:CONSENT_VERSION,scope:{none:true},
      routeProviders:{planner:'openai','technical-review':'openai',worker:'devin-local'},
      constraints:['公開合成データのみ。承認対象に利用者のファイル・作業領域は含めない。',
        '納品候補は単一の同期 ES module。依存・ツール・外部作用を許可しない。独立検収の隔離は納品候補に対して適用する。',
        '計画・詳細化・実装の合計は最大5起動。計画と実装の再作業もこの上限に含む。'],
      notVerified:['契約の検収例以外の入力に対する正しさ','性能および網羅性','プロバイダー側での処理・保管・精算の完了'],
      transmission:{content:['承認後の接続・設定確認：OpenAIの既存アカウント認証を使用し、クライアント識別、モデル、専用作業領域の指定とスレッド情報を扱う。作業指示を含むモデル実行要求とは別。Devinの既存認証は実装起動時に使用する。',
        '承認済み仕様の射影（目的、入出力説明、要求、基準ID、モジュール名、ABI）と固定の役割指示',
        '承認本文・親成果のdigest、前段の計画・実装指示。再作業時は不一致の情報、失敗基準と前回の候補コードを該当する役割へ送る。']},
      irreversible:['接続確認に伴う外部通信やセッションの生成と、作業指示の送信は取り消せない。送信前停止でも外部精算は別途確認が必要。', 'プロバイダーへの送信と、開始済み起動による既存利用枠の消費は取り消せない。']};
  }
  if(kind!==KIND.qualification||s?.destination!=='workspace-qualification'||s.classification!=='synthetic'||s.maxJPY!==0||s.budget!==1
    ||s.externalEffects!==false||!isDeepStrictEqual(s.routes,{worker:'gpt-6.2-sol'})||!isDeepStrictEqual(s.scope,workspaceScope)
    ||!isDeepStrictEqual(s.tools,workspaceTools)||!isDeepStrictEqual(s.commands,[])||!isDeepStrictEqual(s.dependencies,[])
    ||!Array.isArray(s.baseline?.inputs)||s.baseline.inputs.length!==0||s.baseline.source!==null||s.baseline.commit!==null) return null;
  return {consentVersion:CONSENT_VERSION,routeProviders:{worker:'openai'},
    constraints:['公開合成データのみ。空の専用 workspace を使い、登録済み入力ファイルはない。',
      '作業指示・納品差分で許可される操作は指定パスへの追加のみ。sandbox の書き込み境界は専用 workspace 全体であり、各パスへの一時操作を OS が個別に禁止するとは保証しない。',
      '独立検収と差分検証を通過した成果物のみ納品する。コマンド実行、依存追加、外部サービスは許可しない。'],
    notVerified:['必須の検収例以外の入力に対する正しさ・性能・網羅性','補足テストの実行結果（補足テストは実行しない）',
      'workspace 内の一時操作、およびプロバイダー側の処理・保管・精算の完了'],
    transmission:{content:['承認後の接続・設定・利用枠確認：OpenAIの既存アカウント認証を使用し、クライアント識別、モデル、専用作業領域、スレッドと利用枠の照会情報を扱う。作業指示を含むモデル実行要求とは別。',
      '空の専用 workspace を実行時の作業領域として指定する。登録済み入力ファイルは送らない。',
      '目的、要求、パスと操作、ツール、コマンド制限、空 baseline のdigest、承認本文のdigest、固定の実装指示と実行設定']},
    irreversible:['接続確認に伴う外部通信やセッションの生成と、作業指示の送信は取り消せない。送信前停止でも外部精算は別途確認が必要。', 'プロバイダーへの送信と、開始済みの試験1回による既存利用枠の消費は取り消せない。']};
}
export function attachConsent(kind,body) {
  const expected=expectedConsent(kind,body);
  if(!expected) throw Error('execution profile cannot bind consent');
  return {...body,...expected};
}
export function matchesConsent(kind,body) {
  if(!body||body.consentVersion!==CONSENT_VERSION||Object.hasOwn(body,'externalEffectTargets'))return false;
  if(kind===KIND.project&&!isDeepStrictEqual(Object.keys(body).sort(),pureKeys)) return false;
  const expected=expectedConsent(kind,body);
  return !!expected&&Object.entries(expected).every(([k,v])=>isDeepStrictEqual(body[k],v));
}