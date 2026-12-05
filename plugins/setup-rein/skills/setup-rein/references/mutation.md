# 改善の手順を定期実行する

CIやスケジュールから、導入先の`scripts/rein/improve-tests.md`と`scripts/rein/improve-lint.md`を、それぞれエージェントに渡します。

Claude Codeの例が使う`--permission-mode bypassPermissions`と、Codexの例が使う`--sandbox danger-full-access`は、確認なしにコマンドを実行します。使い捨てのCIのrunnerか、改善のためだけのcheckoutで使います。

## テストの改善の手順の呼び出し

`apply`は、`mutation`が`true`のときだけ`scripts/rein/improve-tests.md`を置きます。

呼び出す側は、次のことを用意します。

| 用意すること | 内容 |
| --- | --- |
| checkout | 既定のブランチの最新のcommitをcheckoutする。ほかの人やエージェントが使っていないcheckoutで実行する。手順は始めに作業ツリーの変更の有無を確かめるが、実行中にほかの作業が書き込むことは検出しない |
| モジュールの一覧 | 改善するモジュールのパスを、`package.json`のディレクトリから書いて渡す。`git diff --name-only --relative`などで作る。手順は、一覧がなければ何も変えずに非ゼロで終わる |
| `gh` | 認証済みの`gh`。手順は、開いている改善のPRの確認とPRの作成に`gh`を使う。`gh auth status`が失敗すれば、何も変えずに非ゼロで終わる |
| ネットワークとGitへの書き込み | 手順は、commit、push、PRの作成を行う。Codexのサンドボックスの`read-only`と`workspace-write`は、`.git`への書き込みかネットワークを止めるため、隔離した環境で`--sandbox danger-full-access`を指定する |
| CIの認証 | エージェントの認証のsecret（Claude CodeのAPIキーなど）と、branchのpushとPRの作成の権限を持つtoken。GitHub Actionsでは、`contents: write`と`pull-requests: write`を与え、tokenを`GH_TOKEN`で渡す。`GITHUB_TOKEN`でPRを作るには、repoの設定で[Allow GitHub Actions to create and approve pull requests](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)を有効にする。[`GITHUB_TOKEN`で作ったPRでは、ほかのworkflowが起動しない](https://docs.github.com/en/actions/concepts/security/github_token)ため、PRでCIを走らせるならGitHub Appのtokenなどを使う |

エージェントは、終わり方を最後の行に`improve-tests: exit <0か1>`の形で書きます。`claude -p`と`codex exec`の終了コードはエージェントの判断を表さないため、呼び出す側がこの行を終了コードにします。この行がなければ、非ゼロとして扱います。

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
claude -p --permission-mode bypassPermissions "scripts/rein/improve-tests.mdの手順に従ってください。モジュール: $modules" | tee "$log"
code=$(sed -n 's/^improve-tests: exit \([01]\)$/\1/p' "$log" | tail -n 1)
exit "${code:-1}"
```

Codex（`codex exec`）で呼ぶ例です。checkoutとモジュールの一覧は、上の例と同じです。`-o`で、エージェントの最後のメッセージをcheckoutの外のファイルへ書きます。

```sh
last=$(mktemp)
codex exec --sandbox danger-full-access -o "$last" "scripts/rein/improve-tests.mdの手順に従ってください。モジュール: $modules"
code=$(sed -n 's/^improve-tests: exit \([01]\)$/\1/p' "$last" | tail -n 1)
exit "${code:-1}"
```

## lintの規則の提案の手順の呼び出し

`apply`は、`mutation`の値によらずこの手順を置きます。

呼び出す側が用意するもののうち、checkout、`gh`、ネットワークとGitへの書き込み、CIの認証は、テストの改善の手順と同じです。モジュールの一覧は渡しません。手順はrevertのcommitを`git log`で読むため、CIでは履歴を省かずにcheckoutします。

エージェントは終わり方を最後の行に`improve-lint: exit <0か1>`の形で書きます。テストの改善の手順と同じく、呼び出す側がこの行を終了コードにし、この行がなければ非ゼロとして扱います。

```sh
set -eu
git fetch origin
git checkout --detach "origin/$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)"
log=$(mktemp)
claude -p --permission-mode bypassPermissions "scripts/rein/improve-lint.mdの手順に従ってください。" | tee "$log"
code=$(sed -n 's/^improve-lint: exit \([01]\)$/\1/p' "$log" | tail -n 1)
exit "${code:-1}"
```
