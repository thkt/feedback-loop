<!-- 生成元: thkt/feedback-loop references/contract.md。直接編集せず、正本を変更して再生成してください -->

# feedback-loopの導入と動作確認

対象のpackage.jsonがあるディレクトリを `--repo` に指定します。操作と引数の一覧は `bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs --help` で確認できます。

## 構成の調査

```sh
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs inspect --repo /absolute/project
```

## 不足依存のインストール

```sh
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs install --repo /absolute/project --package oxlint@<バージョン> --package oxfmt@<バージョン> --package fallow@<バージョン>
```

[ツール選定](tools.md)に従って不足する依存だけを選び、導入後にdevDependenciesとlockfileの差分を確認します。

## 導入設定

対象packageに `.feedback-loop.json` を置き、通常checkと同じrunner、収集範囲、準備コマンドを指定します。次はBunの設定例です。実際のパスとコマンドは対象repoに合わせます。

```json
{
  "runner": "bun",
  "testGlobs": ["test/**/*.test.ts"],
  "assurance": ["test/recovery.test.ts"],
  "dependencies": [{"inputs": ["fixtures/order.json"], "tests": ["test/order.test.ts"]}],
  "prepare": ["bun", "run", "prepare:tests"],
  "bunArgs": ["--no-env-file"],
  "testArgs": ["--timeout", "15000"],
  "globalChanges": ["config/**", "scripts/**"]
}
```

Vitestでは `collect` に通常checkのテストを列挙するコマンドを指定します。Bunで独自の収集処理を使う場合も同様です。ファイルの分類、`assurance` に登録するパス、`globalChanges`・`dependencies`・`ignoredChanges` の使い分けは[分類と関連テストの接続](runners.md)に従います。

既定ブランチ以外へ取り込む場合は、取り込み先の参照を `base` に指定します。`allowSkipped` は既存のskip・todoの方針に合わせます。Bunの並列数は `bunWorkers` で調整します。改善の手順を導入しない場合は `mutation` を `false` にします。

## 一覧と実行の照合

導入時は、通常checkが実行する`bun test`のargvを導入担当AIがコードから確認し、次の操作で分類の`all`と実行されたファイルを照合します。

```sh
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs compare-tests --repo /absolute/project -- bun test ./test
```

一覧に差があれば、通常checkの引数と収集範囲を確認します。JUnitに出ないファイルは本文を読み、テストがあるかを確かめます。

## 型検査とlintの対象の照合

`.feedback-loop.json`のあるrepoで、分類の`all`に入るテストのファイルのうち、型検査の対象の外のものとlintの対象の外のものを示します。VitestとBunテストは型を検査せずにテストを実行するため、対象の外のテストのファイルでは、実行時に例外を出さない型の誤りがどの検査にもかかりません。操作はファイルを変えません。対象を広げるかは導入先が決めます。

```sh
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs test-targets --repo /absolute/project --tsconfig tsconfig.json --linter oxlint --lint-path src --lint-path tests
```

通常の型検査が使うtsconfigと、lintの実行対象のパスを渡します。専用設定や自作スクリプトを介する場合は、その内容とも照合します。対象外のファイルと調べられなかった項目を利用者に示し、対象を広げるか確認します。

## ファイルの配置と接続

```sh
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs apply --repo /absolute/project --feedback-command 'bun run lint:feedback && bun run format:feedback && bun run check:unused && bun run check:affected'
```

テストが環境変数を必要とするrepoでは、`apply`の前に`check:affected`と`check:classification`を、環境変数を読み込むコマンドで包んで`package.json`へ書きます。`mutation`を接続するrepoでは、`mutation`も包みます。`mutation`は`bunArgs`のスクリプトを使えないため、`bunArgs`でスクリプトに環境変数を設定させるrepoも、そのスクリプトを`bunArgs`から外し、同じスクリプトでscriptを包みます。たとえば`dotenv -e .env.sample -- node scripts/feedback-loop/runtime.mjs affected`です。

全体checkのコマンドを別途指定する場合は `--check-command` で渡します。既存の指示は[エージェントへの指示](agent-instructions.md)に従って統合します。

テストの前提になる準備（codegen・依存の照合・型検査など）は`prepare`に置き、それ以外の静的検査は`check:feedback`に置きます。同じ段を両方に置きません。

`check:affected`の名前は`test:`で始めません。`test:*`を一括実行するrepoで、変更がなければ非ゼロ終了するこのコマンドが全テストの実行に混ざるためです。`check:*`を一括実行するrepoでは、`check:affected`と`check:feedback`を除く明示集合へ接続し直します。

`mutation`の名前は`check:`でも`test:`でも始めません。一括実行に混ざると、引数のないまま起動して止まるか、壊し方の数だけテストを実行するためです。生成するコマンドを含まない`mutation` scriptが既にあれば、`apply`はほかのscriptと同じく衝突として止まり、`.feedback-loop.json`の`mutation`を`false`にすれば接続しないと示します。

導入済みの生成物を更新する前に、手で変更したファイルを確認します。Gitの除外対象にした未追跡の生成物は更新後にGitから戻せないので、必要な内容を先に保存します。

```bash
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs apply --update --repo /absolute/project
```

更新後はpackage scriptsの差分を確認します。新たにmutationを接続する場合は、現在の `check:feedback` を `--feedback-command` に渡して `apply` を実行します。

## Gitのルートより下のpackage

対象packageのディレクトリを起点に設定とscriptsを用意します。祖先のlockfileを使う場合は、対象packageがそのworkspaceの定義に含まれることを確認します。Gitルートに置くエージェント向けの指示では、対象packageに移動してから検査を実行します。複数のpackageに導入するときは、それぞれで `apply` を実行し、GitルートのAGENTS.mdに各packageの検査手順をまとめます。

## 導入後の呼出しと結果

```sh
bun run check:classification
bun run check:affected
bun run check:feedback
bun run check
```

作業ツリーの変更だけを調べるときは、npmなら `npm run check:affected -- --base HEAD` を実行します。複数の検査に同じ比較元を使う場合は `FEEDBACK_LOOP_BASE=HEAD npm run check:feedback` を実行します。

全体checkとCIには分類検査と全テストを接続します。日々の修正では `check:feedback` を実行し、assuranceを変更した場合や影響を判断できない場合は全体checkも実行します。

### 導入したブランチでの関連選択の確認

導入したブランチでは、比較元からの変更に`package.json`・`.feedback-loop.json`・`scripts/feedback-loop/`が含まれます。最初の`check:affected`は、これらを`全件の入力`として全qualityを実行します。その全件の実行が成功した後は、導入の変更が同じ中身のままなら、全qualityへ広げる理由になりません。関連するqualityだけが選ばれることは、次の手順で確かめます。

1. `check:affected`を実行し、全qualityの実行が成功するまで直す。
2. qualityのテストが読み込み、`globalChanges`に当たらないソースを1つ、テストが通る範囲で変える。
3. `check:affected`を実行する。`quality全件の理由: `が出ずに、関連するqualityだけが選ばれれば、確認は済む。導入の変更は、`全件で確かめた中身のままのため、全件の理由にしません。`の行に出る。
4. Bunで全件になったら、branchを切り替えずに、作業ツリーの同じ変更のまま再実行する。記録が無いか古い最初の実行は、全qualityを実行するためである。記録が古くなるのは、テストの読んだ入力が差分の外で記録した時と違う中身になった後と、基点が変わった後である。
5. Bunで最初の実行が失敗したら、直してから3からやり直す。関連選択では、変更が届くテストファイルに加え、有効な依存記録がないテストファイルも選ぶ。

比較元の参照（リモート追跡ブランチなど）を書き換えて確かめることはしません。

### 変更したファイルをコマンドへ渡す

実行部の`changed`は、変更したファイルをコマンドの引数の後に足して実行します。lintやformatterを変更したファイルだけへ実行するために、導入先のpackage scriptから呼びます。`apply`はこのscriptを接続しません。

```bash
node scripts/feedback-loop/runtime.mjs changed --ext .ts,.tsx -- eslint --max-warnings 0
```

実行系は`check:affected`の値と同じにします。Vitestのrepoは`node`、Bunテストのrepoは`bun`です。`--`の前が`changed`への指定、後が実行するコマンドです。

導入したブランチで、対象が0件のときにコマンドを実行しないことを確かめるには、導入の変更をcommitし、scriptに書いた`changed`の呼出しの`--`の前に`--base HEAD`を足して直接実行します。commitしていない変更だけが比較の対象になります。対象が0件ならコマンドを起動しないため、`node_modules/.bin`にあるコマンドの名前のままで確かめられます。

```bash
node scripts/feedback-loop/runtime.mjs changed --base HEAD --ext .ts,.tsx -- eslint --max-warnings 0
```

変更したファイルは、lintの無視の設定に当たるものも渡します。ESLintは、明示して渡した無視の対象に警告を出し、`--max-warnings 0`と併用すると非ゼロ終了します。flat configでは、`--no-warn-ignored`を付けると、この警告を出しません（[ESLintの`--no-warn-ignored`](https://eslint.org/docs/latest/use/command-line-interface#--no-warn-ignored)）。eslintrc形式のESLint 8は、このオプションを受け付けません。

### `test:affected`から`check:affected`へ

0.2.1までの導入は、`check:affected`を`test:affected`の名前で接続しています。`test:affected`のままでも実行でき、`check:affected`がなければ診断もその名前の再実行を案内します。ただし、`test:*`の一括実行には混ざったままです。名前を移す場合は、`apply --update`が表示する差分に従って、次の順で`package.json`を直します。

1. `test:affected`の値を、`check:affected`の名前へ移す。環境変数を読み込むコマンドで包んだ値は、そのまま移す。
2. `test:affected`を消す。`pretest:affected`・`posttest:affected`があれば、`precheck:affected`・`postcheck:affected`へ名前を変える。
3. `test:affected`を呼ぶほかのscriptと、全体check、CIの中の呼出しを`check:affected`へ変える。`package.json`のscriptは差分に出る。`test:*`のようなglobで呼んでいる箇所は差分に出ない。
4. `test:*`の一括実行をやめて明示集合へ変えていた場合は、一括実行へ戻せる。
5. `check:*`を一括実行している場合は、`check:affected`を除く明示集合へ接続し直す。
