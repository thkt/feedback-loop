# feedback-loop

JavaScript／TypeScript の repo へ、静的検査と関連 quality テストの反復コマンド（`check:feedback`、`check:affected`、`check:classification`）を導入する CLI と、Claude Code と Codex のプラグインです。

導入には Bun 1.4.5 以上が必要です。対象は、パッケージマネージャーに npm、pnpm、Bun のいずれかを使い、テストランナーに Vitest または Bun テストを使う repo です。

## Claude Code へ導入する

```bash
claude plugin marketplace add thkt/feedback-loop
```

```bash
claude plugin install setup-feedback-loop@feedback-loop
```

導入後は、対象 repo の Claude Code で`setup-feedback-loop`スキルを呼びます。導入手順は[スキル本体](plugins/setup-feedback-loop/skills/setup-feedback-loop/SKILL.md)にあります。

プラグインを入れると、`improve-tests`スキルも使えます。`mutation`を接続した対象 repo の Claude Code で`/improve-tests src/x.ts`のように改善するモジュールを渡して呼ぶと、エージェントは対象 repo の[改善の手順](plugins/setup-feedback-loop/skills/setup-feedback-loop/references/improve-tests.md)`scripts/feedback-loop/improve-tests.md`に従います。

## Codex へ導入する

```bash
codex plugin marketplace add thkt/feedback-loop
```

```bash
codex plugin add setup-feedback-loop@feedback-loop
```

導入後は、対象 repo の Codex で`$setup-feedback-loop`を呼びます。動作確認は[導入手順](plugins/setup-feedback-loop/skills/setup-feedback-loop/SKILL.md#導入したブランチで動作を確かめる)に従います。

`improve-tests`スキルも、対象 repo の Codex で`$improve-tests`として呼べます。

## 更新する

バージョンごとの変更と、更新のときに確認する点は[変更履歴](CHANGELOG.md)にあります。

プラグインを新しいバージョンにします。Claude Code では次の 2 つを実行して、Claude Code を再起動します。

```bash
claude plugin marketplace update feedback-loop
```

```bash
claude plugin update setup-feedback-loop@feedback-loop
```

Codex では次の 2 つを実行します。

```bash
codex plugin marketplace upgrade feedback-loop
```

```bash
codex plugin add setup-feedback-loop@feedback-loop
```

プラグインを更新しても、対象 repo の`scripts/feedback-loop/`は古いバージョンのままです。対象 repo で`setup-feedback-loop`スキルを呼び、導入済みの実行部の更新を頼みます。スキルは[`apply --update`](plugins/setup-feedback-loop/skills/setup-feedback-loop/SKILL.md#導入済みのファイルを更新する)を実行し、`package.json`の scripts との差分を表示します。

## 導入後の対象 repo

対象 repo の全体 check（`package.json`の`check` script）は、静的検査と全テストを実行します。feedback-loop は、全体 check が実行するテストを quality と assurance に分けます。

- quality：品質担保のためのテスト。コードが約束する振る舞い（要求、入出力、公開契約など）が変更で壊れていないかを確かめる。全体 check のテストは既定ですべて quality になる
- assurance：安心のためのテスト。中断や環境障害などの異常時にも壊れないことを確かめる。`check:affected`の実行対象には選ばないが、全体 check と CI では必ず実行する

assurance は、`setup-feedback-loop`スキルを実行したエージェントが内容を読んで判断し、該当するテストのパスを`.feedback-loop.json`に登録します。その指定は、分類に関わっていない別のエージェントが読んで照合します。同意しない指定は、スキルを実行したエージェントが直すか、理由を添えて人の判断に回します。

スキルを実行したエージェントは、既存の検査やテストを外さず、採用した静的検査を全体 check と CI に追加します。そのうえで、対象 repo へ次のものを置きます。

| 置かれるもの | 役割 |
| --- | --- |
| `.feedback-loop.json` | テストの収集範囲、quality と assurance の分類、関連選択の補いを書く設定。スキルを実行したエージェントが内容を確かめて用意する |
| `scripts/feedback-loop/` | `check:affected`、`check:classification`、`mutation`の実行部。Bun テストの repo では依存の記録器も置く。`mutation`を接続する repo では、エージェントがテストの改善の draft PR を作る手順`improve-tests.md`も置き、Bun テストの repo では`mutation`がテストに読ませる preload`mutation-preload.ts`も置く。`mutation`は[@mizchi/mutator](https://github.com/mizchi/mutator)を起こし、`apply`がそれを`devDependencies`へ固定バージョンで入れる |
| `package.json`の scripts | 反復コマンド（`check:feedback`、`check:affected`、`check:classification`）と、改善のコマンド（`mutation`）の登録 |
| `AGENTS.md`の「変更後の確認」 | Claude Code と Codex が変更のたびに`check:feedback`を実行して直す指示。`CLAUDE.md`があれば、その先頭で`@AGENTS.md`を読み込む |
| `.feedback-loop-records/` | Bun テストの repo で`check:affected`が保存する依存記録。Git の変更には現れない |

対象 repo へ追加される3つのコマンドの役割は次のとおりです。

| コマンド | 役割 |
| --- | --- |
| `check:feedback` | 導入時に選んだ静的検査と`check:affected`をまとめた診断用コマンド。失敗時は非ゼロで終了する |
| `check:affected` | Git の変更と依存関係（Bun では依存記録、Vitest では import のつながり）から、影響を受ける quality テストだけを実行する。影響範囲を特定できない変更では全 quality を実行し、理由を表示する |
| `check:classification` | テストの収集範囲と assurance の指定を検査する。`check:affected`の実行前にも同じ検査を行う |

### `check:feedback`の実行が漏れるとき

プラグインは`PreToolUse` hook を同梱しています。プラグインを有効にし、repo に`.feedback-loop.json`があれば、hook は既定で動きます。エージェントが`git commit`で始まるコマンドを実行する直前に、変更のあるディレクトリで`check:feedback`が実行されます。失敗したときは commit が止まり、エージェントは`check:feedback`の診断を受け取ります。質問に答えるだけの応答や、`git commit`以外のコマンドでは実行されません。

hook を切るには、`.feedback-loop.json`に`"commitHook": false`を書きます。repo に commit されるので、チームの全員で揃います。Codex では`/hooks`で hook を承認します。手で置いた hook があれば外します。手動hookからの移行は[エージェントへの指示と引き継ぎ](plugins/setup-feedback-loop/skills/setup-feedback-loop/SKILL.md#エージェントへの指示と引き継ぎ)に従います。

## 開発

CIは `proofs/*.lean` のモデルを検証します。モデルとTypeScript実装の対応は手作業で確認します。

| 置き場所 | 内容 |
| --- | --- |
| `src/` | CLI と実行部の正本 |
| [導入スキルのreferences](plugins/setup-feedback-loop/skills/setup-feedback-loop/references) | 手順書の正本 |
| `tests/` | テスト。直下に`<対象>.test.ts`を置き、assurance に分類したテストのパスを`.feedback-loop.json`に登録する |
| `scripts/` | 生成（`build.ts`）や lint のスクリプト。`feedback-loop/`はこの repo へ`apply`で配置した導入版 |
| `plugins/setup-feedback-loop/` | プラグイン。スキルの`scripts/`は生成物 |

`src/`または改善手順の正本（`improve-tests.md`）を変更したら`bun run build:feedback-loop`で再生成します。`bun run check`は、静的検査、生成物と正本の照合、全テストを実行します。全テストは 4 並列で実行します。`--parallel`の値を省くと CPU のコア数になり、コア数と同じ並列数では 4 並列より遅くなるためです。

テストファイルを個別に実行するときは、`bun run test:file ./tests/<ファイル名>`を使います。`bun test`を直接呼ぶと Bun の既定の 5 秒で動き、ほかの処理と並行して走るとテストが時間切れになります。

バージョンを上げるときは、`plugins/setup-feedback-loop/.claude-plugin/plugin.json`の`version`と[変更履歴](CHANGELOG.md)を同じ PR で変えます。生成物の先頭にバージョンを書くので、`version`を変えたら`bun run build:feedback-loop`で再生成します。このコマンドは導入版の`scripts/feedback-loop/`も書きます。

Bun のバージョンは`package.json`の`packageManager`、Node.js のバージョンは`.node-version`で固定しています。CI も同じファイルを読みます。`~/.bun`へ書き込めないサンドボックスでは、`bun install --frozen-lockfile --ignore-scripts --cache-dir=<書ける場所>`で依存を導入します。

thkt/dotagents の`5d572fc36408`から移しました。それ以前の履歴は thkt/dotagents にあります。

## ライセンス

[MIT](LICENSE)
