# 実行一覧の承認期限を検査する

4工程のGOALで、実行一覧の残り時間、期限切れ、期限不明をブラウザーで確かめる任意の検査です。指定のプロジェクトと依頼をホスト側に登録した場合に使います。通常の依頼には影響しません。

## 対象と登録

[一覧検査の共通の準備とホスト登録例](project-directory-web-acceptance.md) と同じ環境、接続先の設定、管理者用の保管領域を使用します。プロジェクトごとに選べる検査方針は1つです。既存登録のあるプロジェクトはそのままにし、検査用に作成したコピーを対象にしてください。

登録例の読み込み先、対象の2パス、呼び出す関数を次のように変更します。

```js
import {projectRunListAcceptance} from './g6a/project-run-list-acceptance.mjs';

const paths = ['g6a/request-ui/expiry-time.mjs', 'g6a/request-ui/project-run-list.jsx'];
// 共通例の手順で、この paths から baseline を作り、保管した版と照合します。
export const goalAcceptances = [
  projectRunListAcceptance({
    projectId: approved.projectId,
    folderBinding: approved.folderBinding,
    task: approved.task,
    store, baseline,
    playwrightModules: 'D:/LORD-owner/tools/node_modules',
    promptStyle: 'scoped-v1'
  })
];
```

承認前に `project-run-list-browser` と対象2パス、依頼、送信先、権限、基点と検査計画の版を確認してください。残り時間の表示部品、状態表示、時刻の監視、リンクと一覧取得処理はホスト側の固定ソースを使用します。検査器や固定ソースが変わった場合は新しい検査計画を確認し、照合に使う以前の登録版を保管してください。

## 8項目の判定

| 結果ID | 観測内容 |
|---|---|
| `future` | 承認待ちに残り5秒が1つ表示される |
| `expired` | 期限切れにタイマーがない |
| `invalid` | 期限を取得できない場合はその旨を示し、タイマーがない |
| `non-draft` | 実行中と完了にタイマーがない |
| `held` | 保留のラベルを表示し、タイマーがない |
| `links` | 各行の詳細リンクと件名が時刻の変化後も一致する |
| `ticking` | 時刻を進めると残り4秒に変わる |
| `transition` | 期限を過ぎると残り時間が消え、期限切れに変わる。他の行は変わらない |

外部通信を許可しないコンテナ内で、Chromiumに模擬の6行と時刻を与えます。実ユーザーのデータは使いません。運用中の時計、ログイン、画面全体の操作や見た目は検査範囲外です。欠けた結果、不正な順序、ページの例外、想定外の要求、クッキーや回収異常があれば合格にしません。独立レビューの結果と同じ版で全条件が成立した場合にだけ納品されます。

## 検査器を確認する

共通の準備で `LORD_WEB_TEST_MODULES` と `LORD_RUNNER_DOCKER_TEST` を設定したシェルで実行します。

```powershell
node --test g6a/project-run-list-web.test.mjs
```

検査用の変数を指定しなかった場合、ブラウザーを使うテストはスキップされます。実ブラウザーの確認ではスキップ数も確認してください。
