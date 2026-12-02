---
name: setup-feedback-loop
description: JavaScript／TypeScriptのrepoへ静的検査と関連qualityテストの反復コマンド（check:feedback・check:affected・check:classification）を導入・設定する。通常の修正や、テスト分類だけの依頼には使わない。
---

# 検査と修正の反復を導入する

対象repoの既存検証を保ち、不足するツールの固定依存、診断用コマンド、全体check・CIへの接続と、Claude CodeやCodexが反復中に`check:feedback`を使う指示を用意する。新しい修正エンジンや常駐監視は作らない。

## 導入前に確認する

依頼の範囲、対象repoの指示・README・テスト方針、採用commit・設定・作業中差分を確認する。対象はnpm・pnpm・BunとVitest・Bunテストである。[呼出し仕様](references/contract.md)からCLIの入力・出力・失敗条件を確認する。

CLIはスキルに同梱した`${CLAUDE_SKILL_DIR}/scripts/setup.mjs`である。`${CLAUDE_SKILL_DIR}`はこのSKILL.mdのあるディレクトリの絶対パスで、Codex等の展開しない環境ではそのパスへ書き換える。Bun 1.4.5以上で`bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs inspect --repo /absolute/project`のように起動する。Bunが1.4.5より古ければ導入を止め、利用者にBun 1.4.5以上の用意を依頼する。`scripts/`の生成物は直接編集しない。

## 導入する

1. `inspect --repo /absolute/project`で既存構成を調べる。
   - `--repo`には対象の`package.json`があるディレクトリを渡す。Gitのルートより下にある場合の扱いは[呼出し仕様](references/contract.md#gitのルートより下のpackage)で確かめる。
   - 次の項目を実際のコードへ照合する：package manager・runtime・lockfile、lint・formatter・型検査・参照解析、通常テストの収集と準備、全体check・coverage・build・CI。
   - 型検査のコマンドが使うtsconfigと、lintのコマンドが使うlintと検査するパスを控える。手順7の[型検査とlintの対象の照合](references/contract.md#型検査とlintの対象の照合)に渡す。lintのコマンドが設定のファイルを引数で指定するか、自前のスクリプトでlintを呼ぶ場合は、その設定とスクリプトも控える。
   - `packageManagerFrom`が`null`でなければ、祖先のlockfileで判定している。対象のpackageが、そのlockfileを持つworkspaceに属することを、workspaceの定義（`package.json`の`workspaces`、`pnpm-workspace.yaml`）で確かめる。属していなければ、導入を進めず利用者へ確認する。
   - 不明な項目は採用済みと推測しない。
   - `inspect`の`base`が`null`のrepoや、既定ブランチ以外へ取り込むrepoでは、比較元を利用者に確かめ、手順3で用意する`.feedback-loop.json`の[`base`](references/contract.md#導入設定)へ指定する。
   - 次へ進む前に、各項目の照合結果と不明な項目を確かめる。前項に当たるrepoでは、比較元が決まっていることも確かめる。
2. [ツール選定](references/tools.md)に従い、既存ツールを優先して不足分だけを固定バージョンで導入する。
   - 初期候補のOxlint・Oxfmt・fallowは必要性を個別に判断し、一律の採用指定としない。
   - `install`には、ツール選定の手順でregistryから選んだバージョンを渡す。
   - Bunプロジェクトの型検査は、[内蔵型検査の接続手順](references/tools.md#bun内蔵の型検査を接続する)で`bun check --no-script`を候補にし、固定バージョンの機能・既存範囲・互換性を確認して、採用するか既存の型検査を保つかを決める。
   - 次へ進む前に、不足ツールが固定バージョンで導入され、devDependenciesとlockfileの差分を確認したことを確かめる。Bunプロジェクトでは、型検査の採否も確かめる。
3. [分類とrunnerの接続](references/runners.md)に従い、通常checkの収集集合を保ったまま、`.feedback-loop.json`・静的検査の専用設定・診断用package scriptsを用意する。
   - Bunでは[一覧と実行の照合](references/contract.md#一覧と実行の照合)の`compare-tests`へ通常checkの`bun test`のargvを渡し、ファイル名まで一致させる。
   - `missing`のうち、`test()`を持たずJUnitに出ないファイルは本文を読んで判断する。
   - 収集用コマンドなどの補助スクリプトを書く場合は、[Vitestの収集用コマンド](references/runners.md#vitestの収集用コマンド)と[導入先で書く補助スクリプト](references/runners.md#導入先で書く補助スクリプト)の書き方にする。
   - 次へ進む前に、3つが揃ったことを確かめる。Bunでは、`extra`が空で、`missing`が空か、本文で`test()`を持たないと確かめたファイルだけであることも確かめる。
4. [`apply`](references/contract.md#ファイルの配置と接続)へ採用した診断用コマンドを渡して実行する。
   - `package.json`に`check` scriptがなければ、`--check-command`で全体checkのコマンドも渡す。
   - テストが環境変数を必要とするrepoと、`bunArgs`にスクリプトのパスを置くrepoでは、`apply`の前に[環境変数を読み込むコマンドでscriptを包む](references/contract.md#ファイルの配置と接続)。
   - `.feedback-loop.json`の`mutation`が`false`でなければ、`apply`は[`mutation`のキー](references/contract.md#導入設定)のとおり、@mizchi/mutatorをdevDependenciesへ固定バージョンで入れ、`mutation` scriptと[改善の手順](references/mutation.md#改善の手順の呼び出し)を置く。Codexの既定のサンドボックスでは、[ネットワークの承認](references/agent-instructions.md#codexのサンドボックス)を得て実行する。違うバージョンの@mizchi/mutatorや、生成するコマンドを含まない`mutation` scriptがあって止まった場合は、そろえるか`mutation`を`false`にするかを利用者に確かめる。未使用の依存を検査するツールが`scripts/feedback-loop/`を解析から外していれば、[ツール選定](references/tools.md)のfallowの行に従い、`@mizchi/mutator`を検査から外す。
   - 既存の同名コマンドや生成物との衝突は上書きせず、未完了箇所として報告する。
   - 設定・補助ファイルの更新を再実行で自動採用しない。
   - 導入済みの生成物を更新するときは、[`apply --update`](references/contract.md#ファイルの配置と接続)を明示する。
   - 次へ進む前に、`apply`が終了0で終わり、生成物とpackage scriptsの差分を確認したことを確かめる。@mizchi/mutatorを入れた場合は、devDependenciesとlockfileの差分も確認したことを確かめる。終了0でなければ進まない。衝突で止まった場合は、報告した未完了箇所を利用者が判断するまで待つ。
5. 収集集合の全テストファイルを読み、[全テストの分類](references/runners.md#全テストの分類)でquality／assuranceを判断する。
   - ファイル名・件数・キーワードの一致だけで確認済みとしない。
   - assuranceに分類したテストのパスを`.feedback-loop.json`の`assurance`に列挙する。
   - [分類の独立評価](references/runners.md#分類の独立評価)でassuranceの指定を照合する。
   - 次へ進む前に、全テストファイルを分類し、独立評価で同意を得たか、同意しないものを直すか人の判断へ戻したことを確かめる。
6. 採用した必須検査を既存の全体checkとCIへ追加する。
   - 既存のcoverage・build・準備・全テストを保つ。
   - `check:*`を一括実行している場合は、`check:affected`と`check:feedback`が混入しないよう、従来の明示集合に接続し直す。`check:affected`は変更がなければ非ゼロ終了する。
   - 次へ進む前に、全体checkとCIに必須検査が加わり、既存の検査が残っていることを確かめる。
7. 導入した反復コマンドの動作を確かめる。
   - `check:affected`を実行し、全qualityが実行され、assuranceが実行されないことを確かめる。Bunではその成功で、テストファイルごとの分離と`bunWorkers`の並列数での互換性も確かめる。
   - 全件の`check:affected`が終了0で終わった後に、[関連選択を補う](references/runners.md#関連選択を補う)に従い、どのテストにも届かないファイルを`ignoredChanges`の候補として挙げる。候補をすべて読み、扱いを決める。
   - 候補と扱いを、パス・種類・理由の3列の表にまとめ、完了の報告で利用者に示す。種類は「`ignoredChanges`に足した」「`globalChanges`に足した」「`dependencies`に足した」「残した」のどれかである。`test-targets`の結果も、同じ表に同じ列の行として並べる。
   - 全件の`check:affected`が終了0で終わった後に、[型検査とlintの対象の照合](references/contract.md#型検査とlintの対象の照合)の`test-targets`へ、手順1で控えたtsconfig・lint・lintが検査するパスを渡し、`testGlobs`に当たるファイルのうち型検査とlintの対象の外のものを調べる。lintのコマンドが設定のファイルを引数で指定するrepoと、自前のスクリプトでlintを呼ぶrepoでは、その設定とスクリプトを読んで結果を判断する。`outside`の各ファイルと、`unchecked`の各側を、パス・種類・理由の3列で前の項目の表に足す。種類は「型検査の対象の外」「lintの対象の外」「確かめられない」のどれかである。`unchecked`の行のパスには、型検査かlintのどちらの側かを書く。対象を広げるかは利用者が決める。tsconfigとlintの設定は書き換えない。
   - 候補の扱いを決めた後に、[導入したブランチでの関連選択の確認](references/contract.md#導入したブランチでの関連選択の確認)に従い、関連するqualityだけが選ばれることを確かめる。候補を`ignoredChanges`か`globalChanges`か`dependencies`へ足すと`.feedback-loop.json`が変わり、次の`check:affected`は全件になる。この全件の実行は、その節の手順1で成功させる。確かめた後に、確かめるために変えたソースを元へ戻す。
   - `check:feedback`を、導入先で反復に使う環境（Codexでは既定のサンドボックス）で全段通す。各段の個別の成功では代えない。
   - 採用した各検査が小さな既知の違反で診断を出して非ゼロで終わり、直すと通ることを確かめる。
   - 次へ進む前に、上の確認がすべて済んだことを確かめる。候補をすべて読んで扱いを決めたこと、`test-targets`の結果を表に足したこと、確認のために入れた違反を取り除いたこと、関連選択を確かめるために変えたソースを元へ戻したことも確かめる。
8. [エージェントへの指示](references/agent-instructions.md)に従い、エージェント向けの検証指示を整える。
   - `apply`が`AGENTS.md`へ置いた節を確かめ、既存の検証指示と重なれば統合する。
   - `CLAUDE.md`の検証の指示は`AGENTS.md`へ移す。
   - 共有しない`CLAUDE.local.md`だけがあれば、利用者へ`@AGENTS.md`の追加を伝える。
   - Codexでは同じ文書のサンドボックスの扱いも確かめる。
   - `git commit`の直前に`check:feedback`を実行するPreToolUse hookがプラグインに同梱されて既定で動くことと、切り方を、同じ文書に従って利用者へ伝える。
   - 次へ進む前に、`AGENTS.md`に検証の指示があることを確かめる。`CLAUDE.md`があるrepoではその先頭に`@AGENTS.md`があること、`CLAUDE.local.md`だけのrepoでは利用者へ伝えたことも確かめる。

## 完了と引き継ぎ

`check:feedback`を手順7の環境で全段通し、対象repoの`AGENTS.md`に[エージェントへの指示](references/agent-instructions.md)の節を置くまで、導入を完了と報告しない。`CLAUDE.md`があるrepoでは、その先頭の`@AGENTS.md`も完了の条件に含める。これがないとClaude Codeは`AGENTS.md`を読まない。

完了の報告には、手順7で関連選択を確かめた結果を書く。結果は、変えたソースと、選ばれたqualityのテストファイルである。同じ報告に、手順7でまとめた候補と扱いと`test-targets`の結果の表を示す。

改善の手順を置いた導入先では、完了の報告で、手順を起動するきっかけ（CIか利用者のスケジュール）と、エージェントの認証とPRを作る権限は導入担当が用意することを伝え、[改善の手順の呼び出し](references/mutation.md#改善の手順の呼び出し)を示す。

検査の失敗・起動失敗・解析不完全・取消・未実行を成功へ読み替えない。

`src/**`等を一括で`globalChanges`へ指定し、通常変更でも常に全qualityを実行する状態は、関連テストの絞り込みを確認したことにならない。
