# プロジェクト一覧のPlaywright検収

管理者が指定した1プロジェクトの4工程GOALで使う、任意の検査です。対象はプロジェクト一覧と保存順序の2ファイルです。ホストの接続登録に明示的に追加した場合だけ有効になります。通常の依頼やほかのプロジェクトは従来の経路を使います。

実行一覧で承認期限や詳細リンクを調べる場合は、別の[実行一覧の検査](project-run-list-web-acceptance.md)を選べます。

## 適用範囲

| 対象 | 内容 |
|---|---|
| 変更許可 | `g6a/request-ui/desk-navigation.mjs` と `g6a/request-ui/project-directory.jsx` の既存ファイルのみ |
| 入力 | 承認された基点、候補、登録した検査器、LORD側の固定CSSとReact。候補側の依存・設定・起動処理は使わない |
| ブラウザー | Linuxコンテナ内のChromium。テストごとに新しいコンテキストを作り、架空の3プロジェクトと模擬の保存先を使う |
| 観測 | DOM上の固定、履歴、件数、一時保存表示、ページ例外。候補の変換もコンテナ内で行う |
| 対象外 | 任意URL、実ユーザーのログイン・保存先、実際のstorageイベント配信、本番サービス、画像比較、アプリ全体のE2E |

### ホスト側で準備するもの

- 既存のLinux用Docker Engine、linux/amd64のイメージ `sha256:bcdbb3fb9610f14eda67f39fc609f162ad8c3c28697d6ff3f4adae55c15c3f1d`。検査で確認した実行環境はNode.js 24とChromium 156.0.8078.79。可変タグで代用せず、自動取得しない。
- 管理者が管理する `playwright` と `playwright-core` 1.64.1が入ったnode_modulesの絶対パス。Playwright同梱のJSX変換器を含む。LORDの `g6a/node_modules` は既存のReact / React DOM 19.3.1と対応schedulerを使用する。[登録処理](../../g6a/project-directory-acceptance.mjs) が指定ファイルのバイトを照合する。同じバージョン表記だけでは登録できない。
- 管理者側に用意した別々の保存先と検査用作業領域。どちらも候補の編集範囲の外に置く。下の例では既存のディレクトリを指定する。検査用データは約11MB。1ファイル4MiB以上、全体16MiB以上のTree Storeを用意する。
- 管理者が固定した基点の2ファイル。実装担当が作業するコピーと別に保存する。改行も照合対象。起動時に現在の作業ツリーを基点として自動採用しない。

## 登録例

[ホスト登録](../../g6a/orchestration-connections.mjs) が `LORD_ORCHESTRATION_REGISTRATION` の絶対パスから読み込む管理者用ESモジュールの例です。例の相対importは登録ファイルをLORDインストールのルートに置いた場合のものです。パスや識別子は管理者が取り決めた値に置き換えます。既にある接続設定とほかのプロジェクトの登録を維持してください。同じプロジェクトでも、依頼本文が異なれば[案件ごとの検査](test-quality-registration.md)を登録できます。同じ依頼への重複登録はできません。既存の検査条件をこの例だけで置き換えないでください。

```js
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createTreeStore, manifest, readRegular} from './g6a/tree-store-v2.mjs';
import {projectDirectoryAcceptance} from './g6a/project-directory-acceptance.mjs';

const store = createTreeStore({
  ownerRoot: 'D:/LORD-owner/ui/objects',
  workspaceRoot: 'D:/LORD-owner/ui/checks',
  profile: {maxFiles: 40, maxEntries: 64, maxFileBytes: 4194304, maxBytes: 16777216}
});
const base = 'D:/LORD-owner/ui/approved-source';
const paths = ['g6a/request-ui/desk-navigation.mjs', 'g6a/request-ui/project-directory.jsx'];
const baseline = manifest(paths.map(path => {
  const bytes = readRegular(join(base, path), store.limits.maxFileBytes);
  return {path, size: bytes.length, mode: '100644', sha256: store.put(bytes)};
}), store.limits);
const approved = JSON.parse(readFileSync('D:/LORD-owner/ui/approved.json', 'utf8'));
if (baseline.digest !== approved.baselineDigest) throw Error('baseline mismatch');

export const goalAcceptances = [
  projectDirectoryAcceptance({
    projectId: approved.projectId,
    folderBinding: approved.folderBinding,
    task: approved.task,
    store,
    baseline,
    playwrightModules: 'D:/LORD-owner/tools/node_modules',
    promptStyle: 'scoped-v1'
  })
];
```

`approved.json` は上の例で管理者が保管する対応表です。プロジェクトID、既存フォルダのbindingId、依頼本文、管理者が別に確認した基点マニフェストのdigestを使います。資格情報を含めません。実際の承認はLORDで別途行います。登録時の検査器・依存バイト・CLI・プロファイルが検査計画のダイジェストに含まれます。構成の差替え後に過去の承認で始めたり、別の計画で過去の納品を再評価したりしません。古い受領記録の照合には対応する登録版を保持してください。

計画と実装指示にはフォルダ操作を付けず、実装は編集、レビューは読取に限定します。登録と同じ依頼を準備し、承認画面で検査条件 `project-directory-browser`、2パス、基点・検査版、各担当・送信範囲を確認します。対象フォルダを直接編集する経路なので、作業用コピーを指定してください。登録の欠落や読込失敗を確認した際は、検査なしで続けず、先に登録を確認してください。

## 合否と停止時の確認

| 結果ID | 確認する動作 |
|---|---|
| `initial` | 固定と最近開いた履歴の初期表示 |
| `other-key`、`other-area` | 無関係なキーと別の保存先の変更を無視 |
| `clear`、`named` | 同じ保存先の一括削除と個別更新に同期 |
| `temporary`、`temporary-clear` | 書込み失敗時に一時保存し、削除通知が来ても維持 |
| `storage-denied` | 保存先の取得を拒否されても未処理例外を出さず、選択を維持 |

検査の実行上限は30秒です。コンテナ準備、検査後の照合と後処理には別途時間がかかります。通信なし、読取専用の入力、非root、プロセス数とメモリの上限を既存の[Docker実行処理](../../g6a/runner-docker.mjs)で強制します。検査器は固定ページだけをメモリ上で配信し、実環境のURL、Cookieやブラウザーのプロファイルを渡しません。

8項目が正しい順で揃い、終了コードと合否が整合した場合に限り判定します。不合格なら対象項目のIDをレビューに伝えます。生ログや検査コードは渡しません。検査が中断した、ツールが欠けた、出力が不正、作業先の回収が不明といった場合には納品を成立させません。停止状態が不明な実行は再送・自動解放せず、管理者が記録と対象の終了を確認します。検査合格後も、同じ候補への独立レビューとInbox受領の照合が必要です。

## テスト

LORDルートで次のPowerShellを実行します。プロジェクト所有の専用テストです。通常のユーザーブラウザーを操作しません。先にテスト用のDockerイメージと上記のファイル一式を用意します。

```powershell
$env:LORD_RUNNER_DOCKER_TEST = '1'
$env:LORD_WEB_TEST_MODULES = 'D:/LORD-owner/tools/node_modules'
node --test --test-concurrency=1 g6a/project-directory-web.test.mjs g6a/goal-outcome.test.mjs g6a/goal-review-evidence.test.mjs
```

環境指定がないと実コンテナ試験はスキップされます。スキップ数も確認してください。Playwright、ブラウザー、React、検査コードや期待結果の変更時には検査環境を見直し、旧版の不具合、取得拒否時の不具合、修正版を比較した上で新しい承認を用います。
