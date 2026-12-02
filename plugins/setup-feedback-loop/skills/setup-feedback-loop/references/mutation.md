<!-- 生成元: thkt/feedback-loop references/mutation.md。直接編集せず、正本を変更して再生成してください -->

# 改善のコマンドと手順

`.feedback-loop.json`の[`mutation`](contract.md#導入設定)が`true`のrepoで、`apply`が接続する`mutation`と、それを使う改善の手順の呼び出し方を定めます。

## 改善のコマンド

Vitestで改善を使う場合は、導入前に `@mizchi/mutator-vitest` の依存条件（Vitest 5系、Node.js 24以上）を確認します。

対象packageで [改善の手順](improve-tests.md) に従い、モジュールの検査、個別の鍵の再検査、PRに含める変更の確認を行います。コマンドの標準出力をJSONとして読むときは、npmでは `npm run -s mutation -- src/a.ts`、pnpmでは `pnpm -s mutation src/a.ts` としてscriptの見出しを抑えます。

## 改善の手順の呼び出し

改善の手順`scripts/feedback-loop/improve-tests.md`は、スケジュールやCIで走るエージェントが従う手順です。エージェントは、[改善のコマンド](#改善のコマンド)で、既存のテストがすり抜ける壊し方を見つけ、拾うテストを足し、draft PRを作ります。手順はPRをmergeしません。起動のきっかけ（CI、利用者のスケジュール）は、導入担当が用意します。

利用者が対話で呼ぶときは、プラグイン`setup-feedback-loop`に同梱した`improve-tests`スキルを使えます。Claude Codeで`/improve-tests src/x.ts`のように改善するモジュールを渡すと、エージェントはこの手順に従います。

呼び出す側は、次のことを用意します。

| 用意すること | 内容 |
| --- | --- |
| checkout | 既定のブランチの最新のcommitをcheckoutする。ほかの人やエージェントが使っていないcheckoutで実行する。手順は始めに作業ツリーの変更の有無を確かめるが、実行中にほかの作業が書き込むことは検出しない |
| モジュールの一覧 | 改善するモジュールのパスを、`package.json`のディレクトリから書いて渡す。`git diff --name-only --relative`などで作る。手順は、一覧がなければ何も変えずに非ゼロで終わる |
| `gh` | 認証済みの`gh`。手順は、開いている改善のPRの確認とPRの作成に`gh`を使う。`gh auth status`が失敗すれば、何も変えずに非ゼロで終わる |
| ネットワークとGitへの書き込み | 手順は、commit、push、PRの作成を行う。Codexのサンドボックスの`read-only`と`workspace-write`は、`.git`への書き込みかネットワークを止めるため、隔離した環境で`--sandbox danger-full-access`を指定する |
| CIの認証 | エージェントの認証のsecret（Claude CodeのAPIキーなど）と、branchのpushとPRの作成の権限を持つtoken。GitHub Actionsでは、`contents: write`と`pull-requests: write`を与え、tokenを`GH_TOKEN`で渡す。`GITHUB_TOKEN`でPRを作るには、repoの設定で[Allow GitHub Actions to create and approve pull requests](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)を有効にする。[`GITHUB_TOKEN`で作ったPRでは、ほかのworkflowが起動しない](https://docs.github.com/en/actions/concepts/security/github_token)ため、PRでCIを走らせるならGitHub Appのtokenなどを使う |

エージェントは、終わり方を最後の行に`improve-tests: exit <0か1>`の形で書きます。`claude -p`と`codex exec`の終了コードはエージェントの判断を表さないため、呼び出す側がこの行を終了コードにします。この行がなければ、非ゼロとして扱います。

手順の費用は、壊し方1件ごとのテストの実行です。mutatorは、壊す前のテストの実行で、どのテストがどの壊し方の場所を実行するかを調べ、壊し方ごとにその場所を実行するテストだけを走らせます。前の実行の結果は`.mutator/`に残り、変えていないモジュールとテストの判定は次の実行で使い直します。

次の例は、CIのjobと、利用者のスケジュール（cronやlaunchd）のどちらからも、同じスクリプトとして実行します。Claude Code（`claude -p`）で呼ぶ例です。直近7日に追加・変更したモジュールを渡します。7日より前のcommitがなければ、すべてのモジュールを渡します。モジュールがなければ、エージェントを起動せずに終了0で終わります。CIでは、`rev-list --before`が7日前のcommitを読めるよう、履歴を省かずにcheckoutします。

```sh
set -eu
git fetch origin
git checkout --detach "origin/$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)"
since=$(git rev-list -1 --before='7 days ago' HEAD)
since=${since:-$(git hash-object -t tree /dev/null)}
modules=$(git diff --name-only --relative --diff-filter=AM "$since" HEAD -- 'src/*.ts' ':!*.test.ts' | tr '\n' ' ')
[ -n "$modules" ] || exit 0
log=$(mktemp)
claude -p --permission-mode bypassPermissions "scripts/feedback-loop/improve-tests.mdの手順に従ってください。モジュール: $modules" | tee "$log"
code=$(sed -n 's/^improve-tests: exit \([01]\)$/\1/p' "$log" | tail -n 1)
exit "${code:-1}"
```

Codex（`codex exec`）で呼ぶ例です。checkoutとモジュールの一覧は、上の例と同じです。`-o`で、エージェントの最後のメッセージをcheckoutの外のファイルへ書きます。

```sh
last=$(mktemp)
codex exec --sandbox danger-full-access -o "$last" "scripts/feedback-loop/improve-tests.mdの手順に従ってください。モジュール: $modules"
code=$(sed -n 's/^improve-tests: exit \([01]\)$/\1/p' "$last" | tail -n 1)
exit "${code:-1}"
```

`--permission-mode bypassPermissions`と`--sandbox danger-full-access`は、確認なしにコマンドを実行します。使い捨てのCIのrunnerか、改善のためだけのcheckoutで使います。
