<!-- 生成元: thkt/feedback-loop references/runners.md。直接編集せず、正本を変更して再生成してください -->

# 分類と関連テストの接続

設定は[導入設定](contract.md#導入設定)に従う。通常checkが収集する自動テストを既定のquality集合にし、内容を確認してassuranceに分類したファイルのパスを指定する。実サービス・手動検証等は別扱いのまま一覧へ残し、呼出し方と範囲を保つ。

qualityは要求、入出力、権限、保存、状態遷移、公開契約を確認する。assuranceは環境障害、中断・復帰、後始末、履歴保全、repo全体の整合等を主目的とする。異常系・DB・結合範囲・遅さだけでassuranceにしない。混在ファイルはqualityに残すか、必要性を確かめて分割する。意味分類をOxlintへ任せない。

## 全テストの分類

導入担当AIは収集集合の全テストファイルを読んで分類する。現行の実行単位はファイルなので、各ファイル内のテストの主目的を確認し、ファイル単位で判断する。目的の判断にhelper・fixtureの内容が必要なら、それも読む。一括移動や不要な分割を前提にしない。

## 分類の独立評価

導入時に、分類に関わっていない新しいセッションかagentが、assuranceに指定した全ファイルを読み、指定に同意するかと根拠のテスト名・行を返す。同意しないものは導入担当が直すか、理由を添えて人の判断へ戻す。

## 関連選択を補う

ファイル読込み、動的import、子プロセス、生成入力が関連選択から漏れる場合は、テストが実際に読む入力を確認し、入力とテストの対応を`dependencies`に指定する。全qualityに影響する共通入力は`globalChanges`に指定する。Vitestで`?raw`や`?url`を使う場合は、導入済みの版でそのファイルを変更して関連選択を確かめる。

Bunでは次の読み込みを使うテストを探し、`dependencies`か`globalChanges`で補う。

- Bunでない子プロセスの読み込み
- `Bun.Glob`による走査
- 記録する関数のほかの`node:fs`の関数による読み込み。`glob`・`cp`・`copyFile`がこれに当たる
- テストが自分で`node:fs`をmockしたときに、そのmockを通る読み込み

関連選択の漏れは、次の2つの形で起きやすい。導入時に対象repoの該当箇所を探し、対応を確認する。

- `dependencies`の`inputs`へ`src/**`等の広いglobを書くと、記録にない入力まで既知の入力と扱われる。その入力を読む別のテストは選ばれず、全qualityへも広がらない。`inputs`は、対応先のテストが実際に読む範囲に限る。対応が分からない入力は`dependencies`へ入れず、全qualityへ広がるままにする。
- テストが`env`を置き換えて子Bunを起動すると、記録器を渡す`BUN_OPTIONS`が子へ届かない。子が読んだファイルは記録されず、そのテストは子の読む入力の変更で選ばれない。`env:`を指定して子プロセスを起動するテストを検索し、子へ`BUN_OPTIONS`を引き継ぐか、子が読む範囲を`dependencies`で補う。変数に入れた環境を渡す形は検索で漏れるため、子を起動するテストは本文を読む。

ドキュメントや作業メモを`ignoredChanges`に加える前に、テストと実行系のどちらも読まないことを確認する。対象がテストに届くという診断が出たら、下の表に従って指定を見直す。

最初に全qualityの`check:affected`を成功させる。次に、対象packageで`git ls-files --cached --others --exclude-standard`を実行し、`ignoredChanges`の候補を探す。次のファイルは候補から除く。

- `testGlobs`に当たるファイル
- `globalChanges`に当たるファイルと、`dependencies`の`inputs`に当たるファイル
- `package.json`、lockfile、`tsconfig.json`、`.feedback-loop.json`、`scripts/feedback-loop/`の下のファイル。これらは`ignoredChanges`に入れても、変えると全qualityを実行する
- すでに`ignoredChanges`に当たるファイル
- 壊し方の記録ファイル`mutator.accepted.json`

残ったファイルから、runnerごとに次の方法で候補を挙げる。

| runner | 候補の挙げ方 |
| --- | --- |
| Bun | `.feedback-loop-records/records.json`の`tests`の下で、どのテストファイルの`inputs`にも鍵として無いパスを候補にする。鍵は、テストが読んだファイルの`--repo`からの相対パスである。パスの後ろにNUL文字と`list`か`tree`が付いた鍵は、ディレクトリの一覧を表す。JSONでは`\u0000list`のように表示される。この鍵はファイルのパスと照らさない |
| Vitest | ファイルを1つずつ`vitest related <パス> --run --passWithNoTests -t '^feedback-loop-never-matches$'`へ渡し、`No affected test files found`を表示したパスを候補にする。`.feedback-loop.json`の`testArgs`も渡す。`-t`の正規表現はどのテスト名にも当たらないため、テストの本体は実行しない。ただし、届く先のテストファイルはimportする。費用はファイル1つにつきVitestの起動1回である。`experimental.recordDependencies`を有効にしたrepoでは、Vitestはこの照会で依存記録だけを使う |

候補をすべて読み、テストと実行系の設定から参照を探す。Bunでは`bunfig.toml`のpreload、package scripts・`testArgs`・`bunArgs`の`--preload`とそのimport先を確認する。Vitestでは`globalSetup`と`setupFiles`を確認する。実行系が自動で読む環境変数ファイルも対象に含め、次の表で扱いを決める。

| 候補を読むもの | 扱い |
| --- | --- |
| どのテストもテストの実行系も読まない | `ignoredChanges`へ足す |
| テストの実行系が読む | `globalChanges`へ足す。そのファイルは全qualityの結果を変える。`ignoredChanges`へ入れると、変えてもqualityが選ばれないまま成功になる |
| qualityのテストが読む | `dependencies`で、そのファイルと読むテストの対応を指定する |
| assuranceのテストだけが読む | `ignoredChanges`と`dependencies`のどちらにも足さず、候補のまま残す。`check:affected`はassuranceを実行しないため、Bunの依存記録にassuranceの記録は無く、qualityへの`dependencies`でも対応を指定できない。テストが読むファイルなので、`ignoredChanges`にも入れない。残したファイルを変えると、`check:affected`は全qualityを実行する |

qualityのテストがassuranceのテストファイルを通常のファイル読込みで読む場合も、`dependencies`で対応を指定する。assuranceのテストファイルの変更は全qualityへ広がらないため、指定がないと、そのqualityは選ばれないまま成功になる。Vitestでは、assuranceのテストだけがimportするファイルも同じである。qualityのテストが、そのファイルをimport文以外の方法で使う場合は、`dependencies`で対応を指定する。ファイル読込み、子プロセス、`require`、実行時に組み立てたパスのimportがこれに当たる。

## Vitestの収集用コマンド

対象repoに導入済みのVitestで、`vitest list`の出力をrepo相対パスのJSON文字列配列へ整えるコマンドを用意し、`collect`へ指定する。通常checkと同じconfig・global setup・環境変数・codegen・DB準備を保ち、収集集合を通常checkと照合する。

収集用コマンドは標準出力にJSONの文字列配列だけを出す。package managerの警告が混ざる場合は、`node node_modules/vitest/vitest.mjs list` のようにVitestを直接起動する。

テストの除外パターンは1か所に置く。Vitestの設定ファイルの`exclude`に置けば、`vitest list`、通常check、`check:affected`が同じ値を読む。コマンドの引数で渡す場合は`.feedback-loop.json`の`testArgs`に置き、収集用コマンドはその値を読む。収集用コマンド、`testArgs`、既存のテストscriptが同じglobを別々に持つと、1か所だけ変えたときに、分類検査がCIと違う集合を比べる。

## 導入先で書く補助スクリプト

収集用コマンドや変更ファイルの整形検査のように、導入先で書く補助スクリプトとそのテストは、次の書き方にする。

| 対象 | 書き方 | 別の書き方で起きること |
| --- | --- | --- |
| 直接実行されたときだけ処理を始める判定 | `import.meta.main`を使う。固定した実行系が`import.meta.main`を持たないバージョンなら、`import.meta.url`を`pathToFileURL(realpathSync(process.argv[1])).href`と比べ、`process.argv[1]`がなければ処理を始めない | `file://`に`process.argv[1]`をつなげた文字列と比べると、checkout先のパスに空白か非ASCII文字がある場合に一致しない。`path.resolve(process.argv[1])`から作ったURLと比べると、Node.jsではシンボリックリンクを通るパスで一致しない。どちらも処理が呼ばれず、検査が何もせずに終了0になる |
| 補助スクリプトを子プロセスで起動するテスト | 子プロセスを待つ時間の合計より長い時間を、テストのタイムアウトへ渡す | VitestとBunのテストの既定のタイムアウトは5秒である。負荷の高い環境では子プロセスの起動だけで5秒を超える。テストのタイムアウトが子プロセスを待つ時間以下だと、子プロセスの終了コードと標準エラーを確かめる前にテストが失敗する |
