# 変更履歴

setup-feedback-loop プラグインのバージョンごとに、導入済みの repo の挙動が変わる点と、更新のときに確認する点を載せます。バージョンはプラグインの`plugin.json`の`version`です。

導入済みの repo を新しいバージョンへ上げる手順は、[README の「更新する」](README.md#更新する)にあります。各バージョンの PR の一覧は [GitHub の release](https://github.com/thkt/feedback-loop/releases) にあります。

## [0.5.7] - 2026-12-01

実行部を更新すると、最初の `check:affected` は旧版の依存記録を使わずにテストを再実行します。導入先で実行部の SHA-256 を照合している場合は、更新時に期待値を新版のものに変更してください。

## [0.5.6] - 2026-11-30

### 挙動の変更

- Bun の依存記録が使えるかを、テストが読んだ入力の中身で判定するようにしました。記録は、テストファイルごとに、読んだ入力とその hash を持ちます。入力のどれもが、今の差分にあるか、記録した時と同じ中身なら、その記録を使います（[#307]、[#310]）
  - commit、`git commit --amend`、比較元を取り込む rebase の後も、入力の中身が同じテストの記録を使い続けます。今までは、commit のたびに次の`check:affected`が全 quality を実行していました
  - 変更を比較元の中身へ戻すか、未追跡のファイルを消すと、そのファイルを入力に持つテストの記録だけが古くなります。古くなったテストは、記録の無い quality として選びます。一部の記録が古いときは、`依存記録が古いため、<N>件のqualityを記録なしとして選びます`を表示します
  - 実行の途中で中身の変わった入力を持つテストの記録は、保存しません。そのテストは、次の実行でも選びます
- 記録器が、テストの import に加えて、ファイルの読み込みも記録するようにしました。`node:fs`と`node:fs/promises`の読み込み、`readdir`と`opendir`での一覧、`stat`や`exists`での有無の確かめ、`Bun.file`に渡したパスを記録します。テストが`readFileSync`などで読むファイルを変えると、`dependencies`に書いていなくても、そのテストを選びます（[#310]）
  - 記録するのは、Git のルートの下にあり、Git が無視しないパスです。`node_modules`の下は記録しません
  - 記録器は、`bun:test`の`mock.module`で`node:fs`を差し替えます。差し替えが効かない Bun では、`node:fsの読み込みを記録できません`に続けて Bun のバージョンを表示して止まります
- 新しく作った worktree の最初の`check:affected`は、同じ repo のほかの worktree の依存記録を、同じ規則で確かめてから使います。使うのは、自分の worktree の記録のファイルがまだ無いときだけです。今までは、新しい worktree の最初の実行が全 quality を実行していました（[#310]）
- Bun のテストが落ちた`check:affected`でも、通ったテストファイルと実行しなかったテストファイルの依存記録を残すようにしました。落ちたテストファイルは、前の記録にその実行で読んだ入力を足して残します。今までは、1 件でも落ちるとすべての記録を消し、直した後の実行も全 quality になっていました（[#305]）
  - 取消の実行と、Bun の終了コードが JUnit の結果と食い違う実行は、今までどおりすべての記録を消します
- commit の前の hook が deny の理由に入れる`check:feedback`の出力を、ディレクトリごとに 1 万文字までにしました。超えた出力は、先頭の 2,000 文字と末尾の 8,000 文字を残し、省いた文字数と、全体を見るコマンドを 1 行で示します（[#303]）

### 更新のときに確認する点

- 依存記録の形が変わりました。`apply --update`の後の最初の`check:affected`は、`依存記録の形が古いため採用しません`を理由に、1 回だけ全 quality を実行します
- Codex では、プラグインの hook のスクリプトが変わったので、`/hooks`で hook を承認し直します。承認するまで、Codex は hook を飛ばします
- 記録器が拾えない読み込みは、今までどおり`dependencies`と`globalChanges`で補います。Bun でない子プロセスの読み込み、`Bun.Glob`による走査、`glob`・`cp`・`copyFile`による読み込み、テストが自分で`node:fs`を mock したときにその mock を通る読み込みが、これに当たります
- どのテストも読まないファイルを足すと、今までどおり全 quality を実行します。テストがディレクトリを一覧して読む構成でも同じです

### 確認していないもの

- 負荷の無い機械での、全 quality の実行時間の変化。同じ 117 件のテストを記録器だけ替えて交互に走らせた範囲では、差は実行ごとの揺れの中でした
- 導入先の型検査が、置いた`scripts/feedback-loop/record-modules.ts`を対象にする場合。記録器は、トップレベルの`await`を使うようになりました
- 実際の導入先で、テストが落ちた実行の後に関連選択へ戻ること。確かめたのは、この repo のテストです

## [0.5.5] - 2026-11-28

### 挙動の変更

- 対応する Bun の最低の版を 1.4.5 に上げました。`setup.mjs`は、1.4.4 以前の Bun で起動すると`Bun 1.4.5以上で起動してください`と示して止まり、repo を変えません（[#294]）
- `check:affected`は、`bun test`に`--no-orphans`を渡さなくなりました。テストが起動した bun のプログラムが`detached`で起動した子は、そのプログラムが終わっても止められません。導入先で`bun test`を直接走らせたときと、テストの結果が同じになります（[#293]）
  - 取消のシグナルは、今までどおり検査のコマンドのプロセスグループへ送ります。テストのコードが別のプロセスグループに起動したプロセスには届かず、取消の後も残ります

### 追加

- 実行漏れの対策の`PreToolUse` hook をプラグインに同梱しました。`.feedback-loop.json`を持つ repo では、エージェントの`git commit`の直前に、変更のあったディレクトリの`check:feedback`を実行します。失敗すると commit を止め、出力を理由としてエージェントへ返します（[#288]）
  - hook の`timeout`は 600 秒です。時間切れのときは、Claude Code と Codex のどちらも commit を止めません
  - `git commit`で始まるコマンドだけで動きます。`git -C <dir> commit`、alias、スクリプトの中の commit では動きません
  - `.feedback-loop.json`の`"commitHook": false`で、そのディレクトリの hook を切れます
- hook が`check:feedback`を実行せずに通すとき、理由をエージェントへの文脈（`additionalContext`）と利用者への警告（`systemMessage`）に出します。package manager を決められないときと、package manager の実行ファイルが PATH に無いときです（[#290]）

### 修正

- hook は、ディレクトリ名の`*`、`?`、`[`をグロブとして読まなくなりました。`app*`と`apps`があって`apps`だけを変えたとき、`app*`の`check:feedback`を実行しません（[#290]）

### 更新のときに確認する点

- Bun 1.4.4 の導入先は、Bun を 1.4.5 以上へ上げてから`apply --update`を実行します
- `commitHook`を書く前に、`apply --update`で導入版`scripts/feedback-loop/`を上げます。古い導入版は、`commitHook`を未知のキーとして拒否します
- 0.5.3 の手順書に従って hook を手で置いた repo は、その hook を外します。外さないと、commit のたびに`check:feedback`が 2 回走ります
- Codex では、`/hooks`でプラグインの hook を承認します。承認するまで、Codex は hook を飛ばします

### 確認していないもの

- 対話モードの Claude Code と Codex での hook の動き。確かめたのは、非対話の Claude Code 2.1.332（`claude -p --plugin-dir`）と codex-cli 0.172.0（`codex exec`）です
- Bun 1.4.4 で`setup.mjs`を起動して止まること。確かめたのは、Node.js での起動と、版の判定のテストです

## [0.5.4] - 2026-11-27

### 追加

- `mutation`に`--with-assurance`を足しました。`mutation <モジュール> --with-assurance`と`mutation <モジュール> --key <鍵> --with-assurance`は、quality に加えて assurance のテストも mutator に走らせて、壊し方を判定します。assurance のテストが製品のコードを同じプロセスで実行する repo では、assurance のテストで拾える壊し方は一覧から消えます。指定しなければ、今までどおり quality のテストだけを走らせます（[#284]、[#285]）
  - 1 モジュールの時間が延びます。この repo の`src/command.ts`では、899 秒が 1690 秒になりました
  - assurance のテストが製品のコードを子プロセスでだけ実行する repo では、mutator がその実行を見られないため、一覧は変わりません
  - 改善の手順`improve-tests.md`は、この指定を使いません

### 文書

- 改善の手順`improve-tests.md`の「結果の扱い」に、次のことを足しました（[#283]、[#285]）
  - 壊し方の種類（`uncovered`と`survived`）ごとの、テストの足し方の手がかり
  - 拾うテストの書き方の規則。期待値はテスト対象のコードを実行して得た値を写さず、呼び出す側から見える動きを assert します
  - 同じ壊し方で`--key`を 2 回確かめても`killed`にならなければ、テストの変更を戻し、埋めていない壊し方として控えます
  - 置き換えた後のコードの方が正しく見えるときは、テストを足さず、「不具合の疑い」として控えます。この確かめは、テストを足す前に行います

### 更新のときに確認する点

- 改善の手順の変更は、`apply --update`が導入版の`scripts/feedback-loop/improve-tests.md`を置き直すと届きます

### 確認していないもの

- 実際の導入先で`--with-assurance`を走らせ、一覧が変わること。上の時間は、この repo で、導入版を書き換えて測った値です
- 書き足した規則に従って、エージェントがテストを書くこと

## [0.5.3] - 2026-11-26

### 挙動の変更

- 検査のコマンドが終わった後の後始末で、失敗にしない場合を 1 つ足しました。プロセスグループへのシグナルが`EPERM`で拒まれ、グループを確かめる`ps`の起動も`EPERM`で拒まれた場合です。このときは、標準エラーへ`プロセスグループ<番号>の終了を確かめられません。psの起動が拒否されました: <psの起動のエラー>`を 1 行出し、検査の結果をそのまま返します。Claude Code などの sandbox の中で、通った`check:feedback`が`feedback-loop未完了: 子プロセスの終了を確認できません`で止まらなくなります（[#278]）
  - 検査を取り消すときのシグナルでも、同じ条件で警告になります
  - `ps`が見つからないときや、`ps`が非ゼロで終わるときは、今までどおり失敗にします
- `apply`が`AGENTS.md`へ新しく置く「変更後の確認」の節の 1 文目を、「commitする前と、作業を終える前に`check:feedback`を実行する」にしました。エージェントが commit する前にも`check:feedback`を実行させるためです（[#281]）

### 文書

- 実行漏れの対策として勧める hook を、`Stop` hook から、エージェントの`git commit`の直前に`check:feedback`を実行する`PreToolUse` hook に置き換えました。`check:feedback`が失敗すると commit を止め、診断をエージェントへ返します。質問に答えるだけの応答では`check:feedback`を実行しません。手順は`references/agent-instructions.md`の「実行漏れがある場合のPreToolUse hook」にあります。hook が動かない場合（`git -C <dir> commit`や alias での commit、時間切れ、人が commit する使い方、Codex がプロジェクトを信頼していない repo）を、同じ節の「前提と制限」の表に書きました（[#281]、[#282]）

### 更新のときに確認する点

- `apply --update`は、既存の`AGENTS.md`の「変更後の確認」の節を書き換えません。新しい文にするときは、節の 1 文目の「作業を終える前に」を、手で「commitする前と、作業を終える前に」に直します
- `Stop` hook の`scripts/feedback-hook.sh`を置いた repo は、次の 3 つを差し替えます
  - `scripts/feedback-hook.sh`を、「実行漏れがある場合のPreToolUse hook」のスクリプトにします
  - `.claude/settings.json`の`Stop`の項目を、`matcher`が`Bash`の`PreToolUse`の項目にします
  - `.codex/hooks.json`も同じく`PreToolUse`の項目にします。差し替えた後は、Codex の`/hooks`で新しい hook を承認します
- sandbox の中では、検査のコマンドの子孫が残っていても、失敗で止まらず警告だけになります。警告が出た実行では、残ったプロセスを`ps`で確かめていません

### 確認していないもの

- 実際の sandbox の中の導入先で、`check:feedback`がこの警告で済むこと。確かめたのは、`ps`の起動のエラーを差し替えたこの repo のテストです
- `PreToolUse` hook を、非対話の Claude Code 2.1.332（`claude -p`）と codex-cli 0.172.0（`codex exec`）で一時 repo に置き、`check:feedback`の失敗で commit が止まり、成功で通ることを確かめました。動かしたのは、手順書を書く前の案のスクリプトです。手順書のスクリプトそのものは、実際の CLI で動かしていません
- 対話モードの Claude Code と Codex での hook の動きと、hook が時間切れになったときの扱い

## [0.5.2] - 2026-11-25

### 挙動の変更

- `apply`が入れる`@mizchi/mutator`を 0.5.3 から 0.5.5 にしました。0.5.5 のコードは 0.5.4 と同じです。導入先から見える変更は次のとおりです（[#270]）
  - 既定の壊し方に、`MissingAwait`（`await p`を`p`にする）と`RegexFlag`（正規表現のフラグを 1 つ外す）が増えました。`mutation`の一覧に、この 2 種の壊し方が出ます
  - Vitest の repo では、型検査を壊し方の実行と並べて行うため、初回の実行が速くなります。どのテストも実行しない壊し方も型検査するので、型に通らない壊し方が`uncovered`に出なくなります
  - Vitest の repo では、テストが実行中に読むファイルと環境変数を変えると、そのテストが当たる壊し方を判定し直します

### 文書

- `references/mutation.md`の「mutator の 18 種の規則をすべて使う」を、mutator の既定の規則をすべて使い、既定で切られた規則（0.5.5 では`ArrayElement`と`ObjectProperty`）は使わない、に直しました（[#271]）

### 更新のときに確認する点

- `apply --update`は`@mizchi/mutator`を入れ替えません。0.5.5 にするときは、導入先の devDependencies の`@mizchi/mutator`を`0.5.5`にして、package manager で入れ直します。0.5.3 のまま`apply`を再実行すると、`既存のバージョンを置換しません: @mizchi/mutator=0.5.3`で止まります
- 0.5.4 の mutator は、0.5.3 の保存結果を使い回しません。上げた後の最初の`mutation`は、すべての壊し方を走らせ直します
- Bun の`minimumReleaseAge`を設定している repo では、`@mizchi/mutator`の 0.5.5 は公開（2026-11-24 13:14 UTC）から設定の期間が過ぎるまで入りません。待たずに入れるときは、`@mizchi/mutator`、`@mizchi/mutator-bun`、`@mizchi/mutator-core`、`@mizchi/mutator-jest`、`@mizchi/mutator-playwright`、`@mizchi/mutator-typecheck`、`@mizchi/mutator-vitest`、`@mizchi/test-impact`を`minimumReleaseAgeExcludes`に足します

### この repo の開発

- 実行部の監視プロセスから、時間の上限の経路を消しました。この経路を使っていたのは、0.5.0 で消えた自前の mutation の実装だけで、どの操作も時間の上限を指定していません。導入先の挙動は変わりません（[#272]）
- 使われない引数の既定値と、落ちることのないテストの assert などを消しました（[#271]）
- この repo の`bunfig.toml`で、`@mizchi/mutator`の 8 つのパッケージを`minimumReleaseAge`の待ちから外しました（[#270]）

### 確認していないもの

- 0.5.5 の`mutation`を、実際の導入先で走らせること。確かめたのは、この repo のテストの fixture です

## [0.5.1] - 2026-11-25

### 追加

- プラグインに 2 つ目のスキル`improve-tests`を同梱しました。Claude Code では`/improve-tests <モジュール>`、Codex では`$improve-tests <モジュール>`で呼べます。「テストを改善して」と頼んだときも使われます。スキルは手順を持たず、導入先の`scripts/feedback-loop/improve-tests.md`の手順に従わせます。導入先にこのファイルが無ければ、`setup-feedback-loop`スキルの`apply`で`mutation`を接続するよう案内して止まります。モジュールが渡されなければ、利用者に尋ねます（[#266]、[#267]）

### 文書

- 改善の手順`improve-tests.md`に、`mutation <モジュール>`が quality のテストを全件実行してから判定するため時間が掛かることを書きました。呼び出す側は、1 モジュールの`mutation`に掛けてよい時間の上限を渡せます。上限を超えた`mutation`は止め、そのモジュールを飛ばしたモジュールに数えます（[#265]）

### 更新のときに確認する点

- `improve-tests`スキルを使うには、プラグインを 0.5.1 に更新します。スキルは導入先の`scripts/feedback-loop/improve-tests.md`を読むので、`mutation`を接続していない repo では使えません
- `apply --update`を実行すると、`scripts/feedback-loop/improve-tests.md`が #265 の文に置き換わります

### 確認していないもの

- `improve-tests`スキルを試したのは、Claude Code の`claude -p`と codex-cli 0.172.0 の`codex exec`です。どちらも、手順の途中で止めました。スキルから手順を最後まで走らせてはいません（[#267]）

## [0.5.0] - 2026-11-24

### 追加

- Bun テストの repo と Vitest の repo に、改善のコマンド`mutation`を接続します。`mutation <モジュール>`は、モジュールの壊し方を [@mizchi/mutator](https://github.com/mizchi/mutator) で quality のテストに当て、既存のテストが拾わない壊し方を標準出力の JSON に書きます。項目は`survived`（テストが実行したのに落ちなかった）・`uncovered`（どのテストも実行しない）・`timedOut`・`errors`の 4 つです。終了コードは`errors`があるときだけ非ゼロです。実行の表示と案内は標準エラーへ書きます（[#194]、[#256]、[#263]）
- Vitest の repo では、`mutation`は`check:affected`と同じ`node`で動き、mutator を Vitest の runner で起こします。導入先の Vitest の設定を読み込み、`test.include`を quality のテストのファイルに置き換えた設定を生成して渡します。導入先の`test.exclude`は効いたままです。読み込む設定は、`testArgs`の`--config`か`-c`があればそのパス、無ければ Vitest の既定の探し方で決まるものです。`test.projects`か`test.includeSource`を持つ設定では、使えないことを示して止まります。型検査は mutator に任せ、型に通らない壊し方は一覧に入れません。mutator は Vitest 5 以上と Node.js 24 以上を求めます。Vitest 4.1.11 と Node.js 22 でも走りましたが、推奨しません（[#263]）
- `mutation <モジュール> --key '<鍵>'`は、鍵の壊し方 1 件を今のテストで確かめ、壊し方の項目に`verdict`を足した JSON を書きます。`verdict`が`killed`か`timedOut`なら終了 0、`survived`・`uncovered`・`error`なら非ゼロです。テストを足した後に呼ぶと、足したテストを含めて判定します（[#206]、[#256]）
- 拾わなくてよい壊し方は、`package.json`と同じディレクトリの`mutator.accepted.json`に`{"<鍵>": {"reason": "<理由>"}}`の形で書きます。mutator がこのファイルを読み、記録した鍵の壊し方を一覧に入れません。`--key`に記録した鍵を渡すと、壊し方を実行せずに、記録から外すよう示して非ゼロ終了します（[#206]、[#256]）
- `mutation --check-changes`は、比較元と HEAD の分岐点から作業ツリーまでの変更が、`testGlobs`に当たるテストのファイル、`mutator.accepted.json`、新しいファイルに収まるかを確かめます。外の変更があれば、パスと理由を示して非ゼロ終了します。比較元は`check:affected`と同じく、`.feedback-loop.json`の`base`か既定の比較元です（[#217]、[#256]）
- `apply`は、`mutation`を接続するとき、`@mizchi/mutator`を 0.5.3 の固定バージョンで devDependencies と lockfile へ入れ、改善の手順`scripts/feedback-loop/improve-tests.md`と、Bun テストの repo では`mutation`がテストに読ませる`scripts/feedback-loop/mutation-preload.ts`も置きます。違うバージョンか範囲の指定で`@mizchi/mutator`が入っていれば、どのファイルも変えずに`既存のバージョンを置換しません: @mizchi/mutator=<既存の指定>。`で止まります（[#216]、[#217]、[#256]）
- 改善の手順`improve-tests.md`は、CI や利用者のスケジュールから`claude -p`か`codex exec`で起動したエージェントが従う手順です。エージェントは、渡されたモジュールごとに`mutation`を実行し、拾うテストを足して`--key`で`killed`を確かめるか、理由を付けて`mutator.accepted.json`へ足し、`check:feedback`と`mutation --check-changes`を通してから draft PR を作ります。PR は merge しません。最後の行に`improve-tests: exit 0`か`improve-tests: exit 1`を書くので、呼び出す側はこの行を終了コードにします。呼び出しの例は`references/mutation.md`の「改善の手順の呼び出し」にあります（[#217]、[#241]、[#246]、[#256]）
- `.feedback-loop.json`に、真偽値のキー`mutation`を足しました。省略時は`true`です。`false`なら、`apply`は`@mizchi/mutator`を入れず、`mutation` script も手順と preload も置きません（[#216]、[#256]、[#263]）
- `mutator.accepted.json`だけの変更では、`check:affected`はテストを実行せず、`変更なし: 壊し方の記録ファイルの変更だけのため、テストを実行していません`を表示して終了 0 にします。`ignoredChanges`に書く必要はありません。Bun では依存記録を捨てません。Vitest では、`--repo`の外の変更もないときに限ります。`dependencies`の`inputs`に記録ファイルを書いた repo では、対応するテストを選びます（[#241]）

### 挙動の変更

- 実行部は、SIGHUP を SIGINT・SIGTERM と同じく取消として受けます。端末を閉じたときと、`nohup`で起動した後に SIGHUP を受けたときも取り消します。コマンドへは SIGTERM として送り、取消の診断には実行部が受けた SIGHUP を示します。0.4.6 までは SIGHUP を受け口に登録しておらず、実行部は後始末をせずに終わっていました（[#244]、[#256]）
- 呼び出し元の標準出力が端末でないとき、監視プロセスがコマンドの標準出力を pipe で受けて中継します。`check:feedback | tail`や hook のように出力を終わりまで読む側は、コマンドが別のプロセスグループに残した孫の終了を待たなくなりました。端末のときは、これまでどおりコマンドへ標準出力をそのまま渡します（[#222]）
- 実行部は、標準出力か標準エラーの書き込み先が閉じても、書き込みのエラーで落ちずに後始末を終え、非ゼロ終了します（[#244]）
- `compare-tests`は、比較のコマンドが JUnit を書かずに終わると`比較のコマンドがJUnitを書かずに終わりました`を表示して非ゼロ終了します。`bun test`が SIGINT・SIGTERM・SIGHUP のほかのシグナルで終わったときは、その前に`コマンドが<シグナル>で終わりました`を表示します。0.4.6 までは、JUnit のファイルを読む`ENOENT`で止まっていました（[#246]）
- `install`は、pnpm で`--repo`に`pnpm-workspace.yaml`があれば、`--workspace-root`を付けて追加します。0.4.6 までは付けず、pnpm が workspace の root への追加を拒否していました（[#216]）

### 不具合の修正

- コマンドが終わった後も、別のプロセスグループの孫が出力の pipe を開いたままだと、実行部が終わりませんでした。コマンドが終わってから 1000 ミリ秒たっても pipe が閉じなければ、`出力のpipe: 終了したプロセスの標準出力のpipeを、別のプロセスが1000ミリ秒たっても開いたままのため、閉じるのを待たずに終えます`の形の診断を出して pipe を閉じ、コマンド自身の終了コードで判定します（[#198]、[#222]）
- macOS で、取消のときにコマンドのプロセスグループへ送るシグナルが`EPERM`で失敗し、実行部が失敗で終わることがありました。`EPERM`のときは`ps -A -o pid=,pgid=,stat=`でグループを確かめ、zombie でないプロセスがなければ失敗にしません。`ps`を起動できないか非ゼロで終われば、`EPERM`に`プロセスの一覧を読めません`と`ps`の失敗を添えて失敗にします（[#219]）

### 文書

- 手順書を整理しました。`mutation`と改善の手順の呼び出しの説明は、`references/contract.md`から新しい`references/mutation.md`へ移しました。見出し`#改善のコマンド`と`#改善の手順の呼び出し`は`mutation.md`にあります。`compare-tests`は`contract.md`の独立した節「一覧と実行の照合」に、旧版からの移行の手順は`contract.md`の末尾の「旧版からの移行」にまとめました。同じことを書いていた箇所は 1 か所に寄せ、ほかはリンクにしました。挙動は変わりません（[#264]）
- `references/contract.md`に、`ignoredChanges`に当たる変更だけのときも、依存記録のない quality があれば実行し、`変更なし:`を表示しないことを書き足しました。挙動は変わりません（[#241]）
- `references/tools.md`の fallow の行に、`scripts/feedback-loop/`を解析から外す repo では`@mizchi/mutator`も未使用の依存の検査から外すことを足しました。`@mizchi/mutator`は`runtime.mjs`だけが実行時に解決するためです（[#256]）
- `references/agent-instructions.md`の Codex のサンドボックスの表で、`@mizchi/mutator`を入れる`apply`を、ネットワークの承認を得て実行する操作に移しました（[#216]、[#256]）

### 更新のときに確認する点

- `apply --update`を実行すると、`mutation`を明示しなくても、`scripts/feedback-loop/improve-tests.md`（Bun テストの repo では`scripts/feedback-loop/mutation-preload.ts`も）が置かれ、`mutation` script の差分が表示されます。`apply --update`は`@mizchi/mutator`を入れず、`package.json`も変えません。接続するときは、導入時と同じ引数のうち`--feedback-command`だけを今の`check:feedback`の値にして、`apply`を再実行します（[#217]、[#256]、[#263]）
- 接続しないときは、`apply --update`の後に`.feedback-loop.json`へ`"mutation": false`を書きます。0.4.6 の実行部は`mutation`を未知のキーとして拒否するので、実行部を更新する前に書くと`check:affected`が止まります。`apply --update`は同梱版から外れた生成物を消さないので、置かれたファイルは自分で消します（[#216]、[#256]）
- `apply`が`@mizchi/mutator`を入れるときは、パッケージの取得にネットワークを使います。Codex の既定のサンドボックスでは、ネットワークの承認を得て実行します（[#216]、[#256]）
- 名前が`mutation`で、生成するコマンドを含まない script がある repo では、`apply`が`既存コマンドと衝突しています: mutation`で止まります。名前を変えるか、`.feedback-loop.json`の`mutation`を`false`にします（[#216]）
- `mutation`は`bunArgs`を`BUN_OPTIONS`で渡すので、スクリプトのパスや空白を含む要素を渡せず、止まります。`bunArgs`でスクリプトに環境変数を設定させている repo は、スクリプトを`bunArgs`から外し、`check:affected`と`mutation`の script をそのスクリプトで包みます。`package.json`のディレクトリの`bunfig.toml`が`[install]`のほかの設定を持つ repo でも、`mutation`は止まります（[#256]）
- fallow で`scripts/feedback-loop/`を解析から外している repo では、`apply`が入れた`@mizchi/mutator`を、未使用の依存の検査から外します（[#256]）
- `nohup`で実行部を起動しても、SIGHUP を受けると取り消します。ログアウトの後も続けるときは、`setsid`や tmux で端末から切り離して起動します（[#244]）
- macOS で`ps`の起動を拒むサンドボックスでは、取消のときの`EPERM`を確かめられず、失敗として報告します。Claude Code の macOS サンドボックスがこれに当たります（[#219]）

### この repo の開発

- `@mizchi/mutator` 0.5.3 を devDependencies に足しました。`apply`が入れるバージョンは、`scripts/build.ts`がこの devDependencies から読んで生成物へ埋め込みます。上げるときは、devDependencies を変えてから再生成します（[#254]、[#256]）
- リポジトリの直下に`bunfig.toml`を置き、`linker = "isolated"`と`minimumReleaseAge = 259200`を手元・CI・クラウドのセッションでそろえました（[#243]）
- 決定の記録（DR）を、`docs/decisions/`から非公開の thkt/decisions へ移しました。この repo には DR のファイルが残りません。移す前の DR は、壊し方を自前の規則で作る決定と、その鍵の作り方と、mutator への乗り換えの判断の材料を記録していました（[#209]、[#232]、[#255]、[#258]）
- 監視プロセスの時間の上限まわりで、時間切れと取消が重なる順序を直しました。時間切れで終わった後に取消が届いても、時間切れとして伝えます。取消が先なら、`取り消しました。時間の上限も過ぎていました`で止まります。0.5.0 のどの操作も時間の上限を指定しないので、導入先の挙動は変わりません（[#221]、[#261]）
- 監視プロセスを強制終了するテストの後始末が、そのテストの実行が足した SIGTERM の受け口だけを呼ぶようにしました（[#252]）

### 確認していないもの

- Vitest の repo での`mutation`を、実際の導入先で走らせること。確かめたのは、この repo の Vitest 5.1.0 を使う fixture の repo と、試しのプロジェクトです（[#263]）
- `npm run -s mutation`と`pnpm -s mutation`で`mutation`を起こすこと。本物の mutator を起こすテストは、Bun の repo で実行しています。`apply`が npm で`@mizchi/mutator`を入れる段は、npm の代わりの偽のコマンドで確かめています
- `improve-tests.md`の手順を、CI のエージェントが最後まで実行して draft PR を作ること。`mutation`を導入先で走らせることは確かめましたが、手順を最後まで走らせてはいません
- 監視プロセスが時間切れで終わった後に取消が届く順序を、実プロセスで起こしていません。確かめたのは、状態の遷移の関数に事象を直接渡すテストだけです（[#261]）

## [0.4.6] - 2026-11-16

### 挙動の変更

- `collect`を省略した Bun の repo で、名前が`.`で始まるテストファイルを、内蔵の一覧に入れます。`test/.hidden.test.ts`のようなファイルです。0.4.5 までは一覧から除いていたため、このファイルが`testGlobs`に当たると、`apply`と`check:classification`が`testGlobsに当たって収集にない`で止まりました。Bun はこのファイルを実行します。`.`で始まるディレクトリの下は、これまでどおり除きます（[#184]）

### 文書

- 手順書`references/agent-instructions.md`の`Stop` hook のスクリプトは、失敗を終了コード 0 と`{"decision":"block","reason":...}`の JSON で返します。0.4.5 までの例は、終了コード 2 と標準エラーで返していました。Claude Code 2.1.325 は、標準エラーにファイルの欠落を示す行があると、停止を取り消さずにエージェントを止めました。`cat`の`No such file or directory`と、Node.js の`ENOENT: no such file or directory`です（[#182]）
- `references/contract.md`に、`collect`を指定した repo で`testGlobs`の側の集合を作る探索の規則を書き足しました。`.`で始まるディレクトリもたどり、`.git`と`node_modules`の下には入りません。挙動は変わりません（[#183]）

### 更新のときに確認する点

- 0.4.5 までの手順書で`scripts/feedback-hook.sh`を作った repo は、新しい手順書のスクリプトへ差し替えます。プラグインは hook を同梱しないので、`apply --update`ではこのファイルは変わりません。Codex は hook の内容が変わると確認を求めるので、差し替えた後に`/hooks`で確認します（[#182]）

### この repo の開発

- 分類検査の規則のうち、実装を壊しても既存のテストが落ちなかった規則を、テストで固定しました。依存対応の`tests`に集合外のテストを含めたときの拒否、収集結果の repo の外を指すパス、診断に載せる標準出力の長さの境界と制御文字、`collect`指定での探索です（[#183]）
- fallow を 3.42.0 へ、oxlint を 1.93.0 へ上げました（[#181]）

### 確認していないもの

- `Stop` hook の`reason`が長いときの扱い。`check:feedback`の出力が 10,000 文字を超える場合を、Claude Code と Codex で試していません
- Claude Code の対話モードで、JSON による停止の取り消しが働くこと。確かめたのは非対話の実行です

## [0.4.5] - 2026-11-14

### 挙動の変更

- `.feedback-loop.json`の項目が文字列の配列でないときの診断が、キーの名前を示します。`collectは空でない文字列の配列で指定してください`の形です。0.4.4 までは、どのキーでも`文字列配列が必要です`でした。対象は`collect`・`testGlobs`・`prepare`・`testArgs`・`globalChanges`・`ignoredChanges`・`bunArgs`です。`dependencies`の中は、`dependenciesのinputs`・`dependenciesのtests`と示します。検査の条件は変わりません。配列でない値と、空文字列を含む配列を拒否します（[#179]）

### 文書

- プラグインが配る手順書`references/agents.md`を、`references/agent-instructions.md`へ改名しました。中身は同じです。大文字小文字を区別しないファイルシステムでは、`references/agents.md`が`AGENTS.md`として扱われます。macOS で`references/`のファイルを読んだとき、エージェントのハーネスが、導入先向けの手順書をこの repo の指示として読み込みました。`SKILL.md`と README のリンクは、新しい名前を指します（[#178]）

### 更新のときに確認する点

- `文字列配列が必要です`の文を照合している script や手順があれば、新しい文に合わせます（[#179]）
- `references/agents.md`へ直接張ったリンクは切れます。`references/agent-instructions.md`へ張り直します（[#178]）

### この repo の開発

- 全体 check のテストを 4 並列で実行します。直列では手元で 210〜359 秒かかり、4 並列では 94〜124 秒になりました。`--parallel`の値を省くと CPU のコア数になり、コア数と同じ並列数では 4 並列より遅くなるので、4 に固定しています（[#177]）
- lockfile の名前の一覧を、lockfile と package manager の表から求めます。導入先のディレクトリ`scripts/feedback-loop`は、`installed.ts`が決めます。実行部は、操作ごとに自分の引数を読みます。挙動は変わりません（[#176]）

### 確認していないもの

- `prepare`・`testArgs`・`globalChanges`と、`dependencies`の`inputs`・`tests`の診断を、CLI から確かめるテストはありません。設定を読む関数を直接呼んで、文を確かめています。テストが CLI から確かめるのは、`collect`・`testGlobs`・`ignoredChanges`・`bunArgs`です
- プラグインを更新した Claude Code と Codex で、`SKILL.md`のリンクが新しい手順書を開くこと。同梱先でリンクが解決することは、テストが確かめています

## [0.4.4] - 2026-11-13

### 追加

- 環境変数`FEEDBACK_LOOP_BASE`で、`check:affected`と`changed`の比較元を指定できます。`check:affected`と`changed`を 1 つの script から呼ぶ導入先で、`FEEDBACK_LOOP_BASE=HEAD npm run check:feedback`のように付けると、両方が同じ比較元を使います。package manager は、script の名前の後に足した引数を script の本文の末尾にだけ付けるので、`--base`は片方にしか届きませんでした。環境変数は、npm・pnpm・Bun で同じ書き方になります（[#172]）
- 優先順位は、`--base`、`FEEDBACK_LOOP_BASE`、`.feedback-loop.json`の`base`、既定の規則の順です。script の本文に書いた`--base`も、`FEEDBACK_LOOP_BASE`より優先します（[#172]）
- `FEEDBACK_LOOP_BASE`で指定した実行は、`比較元: <参照>（FEEDBACK_LOOP_BASEの指定）`を表示し、再実行の案内の先頭に`FEEDBACK_LOOP_BASE=<参照> `を付けます。値が空なら、`FEEDBACK_LOOP_BASEには参照を指定してください`を表示して止まります。読めない参照と、HEAD と分岐点のない参照は、`--base`と同じ診断を、`FEEDBACK_LOOP_BASEに指定した参照`を主語にして表示します（[#172]）

### 挙動の変更

- `changed`は、対象が 0 件のとき、`比較元: <参照>（<出どころ>）`を、指定がなくても表示します。出どころは、`.feedback-loop.jsonのbase`か`既定の比較元`です。0.4.3 までは、`--base`を付けた実行だけが比較元を表示していました。script の名前の後に足した`--base`は実行するコマンドへ渡るので、比較元にならなかったことを、この行で確かめられます（[#172]）
- 実行部は、読んだ`FEEDBACK_LOOP_BASE`を、起動するコマンドへ引き継ぎません。テストや`prepare`が別の repo で実行部を起動しても、同じ参照を読みません（[#172]）

### 更新のときに確認する点

- `FEEDBACK_LOOP_BASE`は、1 回のコマンドに付けます。`export`したままにすると、その後の実行すべての比較元が変わります（[#172]）
- Bun は`.env`を読み込みます。Bun の repo では、`.env`に書いた`FEEDBACK_LOOP_BASE`も比較元になります。`.env`には書きません。Node.js で実行部を起動する Vitest の repo は、`.env`を読みません（[#172]）
- CI で、空になりうる式を`FEEDBACK_LOOP_BASE`の値にすると、`check:affected`と`changed`が止まります。空の値を、既定の比較元へ戻しません（[#172]）

### この repo の開発

- `plugin.json`を読む`tests/update.test.ts`を、依存に登録しました。`plugin.json`だけを変えると、`check:affected`がこのテストを実行していませんでした（[#173]）

### 確認していないもの

- npm と pnpm での`FEEDBACK_LOOP_BASE`。テストは Bun の repo で実行しています。環境変数は、package manager の引数の扱いを通らずに届きます
- `changed`を呼ぶ script の名前の後に`--base`を足し、対象がある場合。`--base`は実行するコマンドへ渡ります。比較元の行は出ません
- npm が、`--`を付けない`--base`を自分の設定として読む場合の`changed`。`check:affected`は 0.4.2 から診断で止めますが、`changed`は止めません
- `FEEDBACK_LOOP_BASE=<参照> `で始まる再実行のコマンドが、エージェントの許可規則に一致するか

## [0.4.3] - 2026-11-13

### 追加

- 実行部の`changed`が、引数`--base <参照>`を受け取ります。その実行だけ、指定した参照を比較元にします。`--base=<参照>`の形と、`--ext`との併用も受け取ります。`--`の前に書きます。導入したブランチでは、導入の変更を commit してから`--base HEAD`を足して直接実行すると、対象が 0 件のときにコマンドを実行しないことを確かめられます。指定したときは、出力に`比較元: <参照>（実行時の指定）`を表示します（[#163]）
- `check:classification`が、引数`--json`を受け取ります。`all`・`quality`・`assurance`のパス配列を持つ JSON を標準出力へ出します。npm では`npm run check:classification -- --json`、pnpm と Bun では`--`を付けない形で渡します（[#169]）
- 生成物の 2 行目に、`// バージョン: 0.4.3`の形で、生成したプラグインのバージョンを書きます。対象は`scripts/feedback-loop/runtime.mjs`と、Bun の repo に置く`scripts/feedback-loop/record-modules.ts`です（[#165]）
- `apply --update`は、配置済みの生成物のバージョンがプラグインより新しければ、どのファイルも書き換えません。`配置済みの生成物が、このプラグインのバージョン（<バージョン>）より新しいため、どのファイルも更新しません。プラグインを更新してから再実行してください: `に続けて、対象のパスと配置済みのバージョンを表示して非ゼロ終了します（[#165]）
- 「収集にあってtestGlobsに当たらない」の診断に、直し方を 1 行で続けます。テストなら、`.feedback-loop.json`の`testGlobs`へそのパスに当たる glob を足します。glob に当たるテストは、`assurance`へ登録しなければ quality になります。テストでなければ、収集から外します。`collect`を指定していれば収集用コマンドの出力から外し、指定していなければファイルの名前を変えます（[#170]）

### 挙動の変更

- `check:classification`は、成功すると件数の 1 行だけを表示します。`分類: all 3件、quality 2件、assurance 1件（パスの一覧: bun run check:classification --json）`の形です。括弧の中は、導入先の package manager でパスの一覧を出す呼び方です。0.4.2 までは、成功するたびに全パスの JSON を標準出力へ出していました（[#169]）
- `check:classification`は、`--json`以外の引数を`classificationの指定は--jsonだけです: `に続けて表示して止めます。0.4.2 までの診断は`classificationは引数を取りません: `でした（[#169]）
- コマンドが失敗したときの`feedback-loop未完了: 検査失敗または取消: `の行は、1 回だけ出ます。コマンドの終了コードかシグナルを示します。0.4.2 までは、同じ失敗を 2 回表示し、2 行目はどの失敗でも`: 1`でした。`check:affected`・`check:classification`・`changed`が対象です（[#168]）
- `apply`と`compare-tests`は、収集や比較のコマンドが失敗すると、`feedback-loop未完了: `の 1 行だけを表示します。0.4.2 までは、続けて`setup-feedback-loop未完了: 検査失敗または取消: 1`も表示していました（[#168]）
- `apply --update`は、どの生成物も同じなら`生成物は最新です（<バージョン>）。変更しません`を表示します。0.4.2 までは`生成物は最新です。変更しません`でした（[#165]）
- `changed`の使い方の診断は`changedは「changed [--ext <拡張子>] [--base <参照>] -- <コマンド>」の形で呼びます`に、`--ext`と`--base`以外の指定の診断は`changedの指定は--ext <拡張子>と--base <参照>だけです: `になりました（[#163]）
- `changed`の再実行の案内は、package manager が起動した script の本文が`changed`を呼んでいるときだけ、その script の名前を示します。それ以外は、起動したコマンドをそのまま示します。0.4.2 までは、環境変数`npm_lifecycle_event`が`package.json`の script を指していれば、`changed`を呼ばない script の名前でも示していました（[#163]）
- `check:affected`と`check:classification`の再実行の案内は、実行部のパスを引用して書いた script も、同じ操作を呼ぶ script として見つけます（[#163]）
- `--json`を付けた`check:classification`の再実行の案内は、`--json`を含みます（[#169]）
- `setup.mjs`の診断とヘルプで、`version`を指す「版」を「バージョン」にしました。`--package NAME@固定バージョンを指定してください`、`自動導入はoxlint・oxfmt・fallowの固定バージョンだけに対応します: `、`複数のバージョンが指定されています: `、`既存のバージョンを置換しません: `、`指定した固定バージョンは導入済みです。変更しません`、`導入後のdevDependenciesが指定した固定バージョンと一致しません`、ヘルプの`--package <oxlint|oxfmt|fallow>@<バージョン>`が対象です（[#167]）

### 更新のときに確認する点

- `check:classification`の標準出力を JSON として読んでいる script と CI は、`--json`を足します。足さないと、件数の 1 行を受け取ります（[#169]）
- 診断の文面を照合している script と CI は、「挙動の変更」に挙げた文面へ書き換えます
- この更新では、`apply --update`が`runtime.mjs`と`record-modules.ts`を置き換えます。バージョンの行が加わるためです。0.4.3 より後も、実行部の中身が同じで 2 行目だけが変わる更新があります（[#165]）
- バージョンを比べるのは、0.4.3 以降のプラグインだけです。0.4.2 までのプラグインで`apply --update`を実行すると、新しいバージョンの生成物を置き換えます。プラグインを先に更新してください（[#165]）
- 古いバージョンのプラグインの生成物へ戻すときは、配置済みの生成物を削除してから`apply --update`を実行します（[#165]）

### 不具合の修正

- コマンドが失敗すると、`feedback-loop未完了: 検査失敗または取消: `の行が 2 回出ていました。コマンドを見張る監視プロセスと、それを起動した実行部の両方が表示していました（[#168]）

### 文書

- `references/tools.md`と`references/contract.md`に、導入したブランチで`changed`の対象が 0 件になることを確かめる手順を足しました（[#163]）
- 文書の、`version`を指す「版」を「バージョン」に揃えました。「導入版」「同梱版」「最新版」「安定版」は変えていません（[#167]）

### この repo の開発

- バージョンを上げるときは、`plugin.json`の`version`を変えた後に`bun run build:feedback-loop`で再生成し、`apply --update`で導入版を更新します。生成物がバージョンの行を持つためです。忘れると`check:generated`が失敗します（[#165]）

### 確認していないもの

- 同じバージョンのプラグインどうしの新旧。`apply --update`は、バージョンが同じなら、内容の違う生成物を置き換えます。リリースの間の`main`から導入したプラグインは、同じバージョンのまま中身が違います
- pnpm での`--json`。pnpm 12.18.0 が、script の名前の後の`--json`を script へ渡すことは、手で確かめました。テストは npm と Bun で、件数の行が案内するコマンドを実行しています
- `compare-tests`で比較のコマンドが失敗したときの表示。`apply`と同じ箇所を通りますが、テストは`apply`だけです
- npm で`--`を省いた`npm run check:classification --json`の検出。npm が`--json`を自分の設定として読み、script へ渡しません。件数の行を表示して終了 0 になります
- `changed`を呼ぶ script の名前の後に足した`--base`。実行するコマンドの引数になり、`changed`は既定の比較元で変更を集めます（[#164]）
- 実行するコマンドが、それ自身も feedback-loop の実行部である場合の表示。内側と外側の実行部が、失敗を 1 行ずつ表示します
- 実行部へ SIGINT を送ったときの表示は、手で確かめました。テストが送るのは SIGTERM です

## [0.4.2] - 2026-11-13

### 追加

- lockfile を workspace のルートに置く構成で、サブパッケージへ導入できます。`--repo`のディレクトリに lockfile も`packageManager`もなければ、Git のルートまでの祖先のうち、lockfile があるいちばん近いディレクトリで package manager を判定します。0.4.1 までは`packageManager`が`null`になり、`install`と`apply`が止まっていました（[#148]）
- `check:affected`が、引数`--base <参照>`を受け取ります。その実行だけ、指定した参照を比較元にします。導入したブランチでは、導入の変更を commit してから`--base HEAD`を付けると、取り込む前に、変更に関わる quality だけが選ばれることを確かめられます。npm では`npm run check:affected -- --base HEAD`、pnpm と Bun では`--`を付けない形で渡します（[#149]）
- 実行部に、変更したファイルをコマンドへ渡す操作`changed`を足しました。`node scripts/feedback-loop/runtime.mjs changed --ext .ts,.tsx -- eslint --max-warnings 0`のように、lint や formatter を変更したファイルだけへ実行します。対象が 0 件ならコマンドを実行しません。`apply`は script を接続しないため、`check:affected`の値と同じ実行系で package script へ書きます。書き方は[変更ファイルに整形検査をかける](plugins/setup-feedback-loop/skills/setup-feedback-loop/references/tools.md#変更ファイルに整形検査をかける)にあります（[#152]）

### 挙動の変更

- `--repo`のディレクトリに lockfile がなければ、祖先のいちばん近い lockfile の変更と削除で、`check:affected`は全 quality を実行します。理由に`../pnpm-lock.yaml`のようにパスを表示します。数えるのは、導入時に判定した package manager の lockfile です。0.4.1 までは外の変更として扱い、全 quality を実行していませんでした（[#148]）
- `inspect`の出力に`packageManagerFrom`が加わりました。祖先の lockfile で判定したときの、その lockfile のパスです。`--repo`のディレクトリで判定したときは`null`です（[#148]）
- `collect`の標準出力を読めないとき、理由と、標準出力の先頭と末尾の 200 文字ずつを表示します。0.4.1 までは、実行系の例外の文だけを表示していました（[#150]）
- `--base`を付けた実行では、診断が案内する再実行のコマンドも同じ`--base`を含みます（[#149]）

- 比較元を決められないとき、`check:affected`は収集コマンドを実行する前に止まります。0.4.1 までは、収集を最後まで実行してから止まっていました。`.feedback-loop.json`に`base`がなく、`origin/HEAD`も、1 つだけの`main`・`master`もない repo が対象です（[#155]）
- その診断は、差分を取る比較元の決め方として、`.feedback-loop.json`の`base`を示します。`origin`のある repo では、`git remote set-head origin --auto`も示します。実行部の`changed`も同じ診断を表示します（[#155]）
- `.feedback-loop.json`の`base`を Git の commit として読めないとき、`check:affected`は収集の前に止まり、読めない参照を示します。0.4.1 までは、収集を実行した後に、git のエラーをそのまま表示していました（[#155]）
- `origin/HEAD`の指す先がないとき、比較元を決められない場合として扱い、`inspect`の`base`は`null`になります。リモートで既定のブランチを改名した後の`git fetch --prune`で起きます。0.4.1 までは、指す先のない参照を比較元にして、git のエラーで止まっていました（[#155]）
- `apply`が収集の失敗で案内する再実行のコマンドは、記号を含まない引数を引用符で囲みません。実行部の案内と同じ書き方です（[#155]）

`check:affected`は、`--base`以外の引数を 0.4.1 までと同じく読みません。

### 不具合の修正

- Bun の repo で`scripts/feedback-loop/record-modules.ts`を読めないか、依存記録を保存できないと、`check:affected`が失敗するたびに一時ディレクトリが残っていました（[#155]）

### 更新のときに確認する点

- workspace の構成で、サブパッケージの`package.json`に`packageManager`を足して導入した場合は、足したままでも動きます。祖先の lockfile の変更で全 quality を実行するようになります。足した`packageManager`は外せます。外しても、祖先の lockfile から同じ package manager を判定します
- `--repo`のディレクトリに lockfile がなく、祖先に同じ package manager の lockfile がある Bun の repo は、更新後の最初の`check:affected`で全 quality を 1 回実行します。依存記録の基点に、その lockfile の内容が加わるためです（[#148]）
- 祖先の lockfile で判定する場合、対象の package がその workspace に属することは確かめません。スキルの手順で、導入担当が`packageManagerFrom`を見て確かめます

### 文書

- `references/runners.md`の「Vitestの収集用コマンド」に、package manager 経由で Vitest を呼ぶと警告が標準出力に混ざることと、`node node_modules/vitest/vitest.mjs list`のように直接起動する書き方を足しました。pnpm 9 と 10 は、警告を標準出力へ出します（[#150]）
- `references/tools.md`と`references/contract.md`に、`changed`の使い方を足しました。flat config の ESLint へ変更したファイルを渡すときは、`--no-warn-ignored`を付けます（[#152]）

### この repo の開発

- oxlint の`suspicious`と`perf`のカテゴリと、型の扱いを絞る個別ルールを有効にしました。導入先へ配る実行部の挙動は変わりません（[#153]）
- 変更の取得を`src/changes.ts`にまとめ、runner へ渡す入力を簡素にしました（[#155]）
- 届いていなかった分岐を確かめるテストを書き直し、重複したテストとテスト本体のループをなくしました（[#155]）

### 確認していないもの

- package の`packageManager`と、祖先の lockfile の package manager が違う構成。祖先の lockfile の変更では、全 quality を実行しません
- submodule。祖先の探索は git が返すルートで区切ります。テストは通常の checkout と worktree だけです
- 導入先から報告のあった、`pnpm exec`が標準出力へ出す警告。pnpm 9 と 10 が`pnpm install`の警告を標準出力へ出すことは確かめました
- `check:feedback`のような、`check:affected`を呼ぶ script へ`--base`を渡す場合の pnpm と Bun の動き。npm は`--base`を自分の設定として読むため、診断で止めて書き方を案内します

## [0.4.1] - 2026-11-12

Vitest の`experimental.recordDependencies`を有効にした repo だけが対象です。`sinceLastRun`はこの設定を有効にするため、同じ扱いになります。どちらも使わない repo の挙動は、0.4.0 と同じです。

### 不具合の修正

- 手元の依存記録が古いと、quality が import するファイルを変更しても、`check:affected`がテストを実行せず終了 0 になっていました。記録の上で assurance にしか届かない変更を終了 0 にする、0.4.0 の動きによるものです（[#140]）
- 手元の依存記録が古いと、記録の上で別の quality にしか届かない変更が、import が増えた quality を選んでいませんでした。0.3.0 以前にもある動きです（[#140]）
- 依存記録のない quality があると、届く先のない変更で全 quality を実行せず、記録のない quality だけを実行していました（[#140]）

Vitest はこの設定のとき、届くテストを手元の依存記録だけで決めます。記録はテストを実行した時点の import で、Git では共有しません。`git pull`で import が増える変更を取り込むと、次にそのテストを実行するまで記録は古いままです。

`check:affected`は、import のつながりと依存記録の両方で照会し、どちらかで届く quality を実行します。依存記録だけが知る依存（実行時に組み立てたパスの import）で届く quality も、変更前と同じく実行します。

### 挙動の変更

- 依存記録のない quality は、変更によらず実行します。届く先のない変更があれば、変更のパスを理由に全 quality を実行します（[#140]）
- assurance のテストに依存記録がなくても、assurance のテストだけが import するファイルの変更は、全 quality へ広げません。変更前は全 quality を実行していました。`check:affected`は assurance を実行しないため、assurance には記録ができません（[#140]）

### 確認していないもの

- 到達先の照会の時間。依存記録を使う repo は、変更 1 件につき 2 回照会します。plugin や TSX の変換がある repo では計っていません
- `vcsProvider: 'mtime'`だけを指定した場合の照会
- テストが`scripts/feedback-loop/runtime.mjs`を import する repo。そのテストは依存記録のないテストと同じ扱いになり、実行するテストが増えます

### この repo の開発

- 変更履歴の先頭のバージョンが`plugin.json`のバージョンと同じであることと、README の導入と更新のコマンドが`marketplace.json`の名前を使っていることを、テストで確かめます（[#141]）

## [0.4.0] - 2026-11-12

### 挙動の変更

- Vitest の repo で、assurance のテストだけが import するファイルを変更したとき、`check:affected`は全 quality を実行しなくなりました。その変更だけなら、テストを実行せず、`変更なし: assuranceのテストにしか届かない変更だけのため、テストを実行していません`を表示して終了 0 にします。変更前は全 quality を実行していました（[#135]）
- その変更があれば、`assuranceのテストにしか届かない変更は、このコマンドでは確かめません。全体checkとCIで実行します: `に続けてパスを表示します。届く quality を実行する場合にも表示します（[#135]）

assurance のテストは、helper と一緒に直すことが多くあります。0.3.0 では、assurance のテストファイル自体の変更だけが対象でした。

次の場合は、変更前と同じく全 quality を実行します。

- どのテストにも届かない変更が同時にある
- `dependencies`の対応先が assurance だけである入力。assurance のテストが import していても同じです
- 読み込みに失敗する assurance のテスト（存在しないファイルの import、構文エラー）だけが import するファイル
- Bun の repo。`check:affected`は assurance を実行しないため、assurance の依存記録がありません

### 設定の確認が要る場合

assurance のテストだけが import するファイルを、quality のテストが import 文以外の方法で使っている repo では、そのファイルの変更で quality が選ばれなくなります。ファイル読込み、子プロセス、`require`、実行時に組み立てたパスの import がこれに当たります。変更前は全 quality を実行していました。

該当する場合は、`.feedback-loop.json`の`dependencies`で、そのファイルと quality のテストの対応を指定してください。書き方は[`references/runners.md`の「関連選択を補う」](plugins/setup-feedback-loop/skills/setup-feedback-loop/references/runners.md#関連選択を補う)にあります。

### 文書

- README に、導入済みの repo を新しいバージョンへ上げる手順を足しました。この変更履歴も、このバージョンから置いています（[#137]）

### この repo の開発

- テストファイルを個別に実行する`test:file`を足しました。`bun test`を直接呼ぶと Bun の既定の 5 秒で動き、ほかの処理と並行して走るとテストが時間切れになっていました（[#134]）

### 確認していないもの

- Vitest の`experimental.recordDependencies`を使う構成
- `package.json`の変更などで全 quality の実行が先に決まった場合は、到達先を調べません。assurance にしか届かない変更があっても、表示は出ません
- 読み込みに失敗する assurance の扱いは、Vitest 5.1.0 のテストで確かめています。4.1.11 は手で確かめました
- 到達先の照会の時間。素の TypeScript の fixture（テスト 250 件、assurance 20 件）では、変更前後の差は約 20 ミリ秒でした。plugin や TSX の変換がある repo では計っていません

## [0.3.0] - 2026-11-11

### script 名の改名

- `apply`が接続する script 名が、`test:affected`から`check:affected`に変わりました。`test:*`を一括実行する repo で、変更がなければ非ゼロ終了するこのコマンドが、全テストの実行に混ざっていたためです（[#122]）

導入済みの repo は、`test:affected`のままでも実行できます。診断の「再実行」も、`check:affected`がなければ`test:affected`を案内します（[#131]）。名前を移す場合は、`apply --update`が表示する差分に従ってください。移す値、消す名前、`test:affected`を呼ぶほかの script の書き換えを表示します。`package.json`は変更しません。手順は[導入済みのファイルを更新する](plugins/setup-feedback-loop/skills/setup-feedback-loop/SKILL.md#導入済みのファイルを更新する)にあります。

`check:*`を一括実行している repo では、`check:affected`と`check:feedback`を除く明示集合へ接続し直してください。

### 挙動の変更

- assurance に指定したテストファイルだけを変更したとき、`check:affected`はテストを実行せず、`変更なし: assuranceのテストファイルの変更だけのため、テストを実行していません`を表示して終了 0 にします。変更前は全 quality を実行していました。届く quality があれば実行し、ほかに届かない変更があれば全 quality を実行します（[#121]）
- 変更に assurance のテストファイルがあれば、`assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: `に続けてパスを表示します（[#121]、[#127]、[#131]）
- `check:classification`の「通常収集とtestGlobsの集合が一致しません」は、片方にしかないパスだけを向きごとに表示します。収集だけにあるパスは、実在しない、`testGlobs`に当たらない、`testGlobs`に当たるが探索で見つからない、の 3 つに分けます（[#118]、[#126]）
- 診断の「再実行」は、`check:classification`の実行では`check:classification`を案内します。変更前は`check:affected`でした（[#131]）
- Bun の依存記録の持ち主は、`bun test`が実行するテストファイルになりました。名前が`.test`・`.spec`などの規則に合わないテストファイルも記録します。持ち主を決められない場合は、`依存記録の持ち主を決められません`に続けて`Bun.main`の値と Bun のバージョンを表示して失敗します（[#127]）

### 不具合の修正

- Bun の repo で、テストが別のテストファイルを import していると、`check:affected`が`読み込んだテストとJUnitのファイル集合が一致しません`で必ず失敗していました（[#127]）
- Vitest の repo で、assurance を指定するか`testArgs`に`--exclude`があると、到達先の照会のときだけ、設定ファイルの`exclude`が外れていました。除外したテストファイルについて`vi.mock`の警告が出て、そのテストが変更したソースを import していれば`Vitestの到達先がquality集合と一致しません`で失敗していました（[#128]）
- Vitest の repo で、repo のパスに`(`・`[`などの glob の記号があると、assurance の除外が効かず、`check:affected`が失敗していました（[#130]）

Bun は、import されたファイルの`test()`を、import した側のテストとして実行します。assurance のテストファイルを import する quality を選ぶと、その assurance のテストも`check:affected`で実行されます。

### 文書

- `references/runners.md`に、導入先で書く補助スクリプトの書き方を足しました。直接実行されたときだけ処理を始める判定と、子プロセスを起動するテストのタイムアウトです（[#125]）
- `references/contract.md`に、`testGlobs`を通常 check の収集範囲に合わせることと、負荷による失敗を関連選択の失敗と見分ける 2 点を足しました（[#125]）

### 確認していないもの

- Windows。Vitest の assurance の除外は、Windows のパスでは一致しません
- Vitest 5.1.0 より古いバージョンでのテスト。[#128] の原因と修正は 4.1.11 で手で確かめましたが、テストは 5.1.0 で動きます
- `Bun.main`が実行中のテストファイルを指すことは、Bun の文書にありません。1.4.4 と、CI が使う最新の Bun で、記録のテストが確かめています
- 実物の pnpm での実行。pnpm 12.18.0 が実行中の script 名を渡すことは手で確かめました

## [0.2.1] - 2026-11-11

### 不具合の修正

- Vitest の repo で、絞り込みの実行（`test:affected`）だけが`NODE_ENV=development`で動いていました。全 quality の実行と同じく、`NODE_ENV`が未設定なら`test`で動きます（[#109]）

`NODE_ENV`を読むテストが、絞り込みのときだけ失敗していた場合は、このバージョンで成功します。回避のために`NODE_ENV=test`を`test:affected`の前に足していた場合は、外せます。

### 確認していないもの

- Vitest のバージョンによって書き込まれる`DEV`、`MODE`、`PROD`、`BASE_URL`。テストで確かめているのは`NODE_ENV`だけです。照会の前の環境を渡すため、これらもテストの実行へ渡らない作りです

## [0.2.0] - 2026-11-11

### 挙動の変更

- package manager を決められない診断が、原因ごとの文になりました。判定材料なし・指定の競合・未対応・`packageManager`の値に名前がない、の 4 通りです（[#105]）
- 比較元を決められない診断が、原因ごとの文になりました。`main`と`master`の両方がある場合と、`origin/HEAD`も`main`も`master`もない場合です（[#105]）
- `install`・`apply`・`test:affected`が止まるときも、同じ理由を続けて表示します（[#105]）
- `quality全件の理由:`は、変更したファイルのパスを先に、依存記録の理由を後に並べます。依存記録の理由は原因ごとに 1 つになり、`信頼できる依存記録なし`は`依存記録がありません`に変わりました（[#106]）

`inspect`の JSON の項目は変わっていません。診断と理由の文は`references/contract.md`に表で載せています。

### 内部の変更

- `test:affected`が変更を調べる`git diff`を 1 回にまとめました（[#91]）
- 依存の記録で、JSON と TOML の読み込みをテストの終わりの 1 か所で記録します（[#101]）
- 到達しない起動前の取消の保留を削除しました（[#98]）

### 確認していないもの

- 実物の pnpm での実行。代用の pnpm が受け取った引数と、配置された実行部の出力で確かめています
- 1.4.4 より古い Bun での起動。バージョンの判定のテストと Node.js での起動で確かめています

## [0.1.1] - 2026-11-10

### 導入できる対象

- Bun 1.4.4 以上で`setup.mjs`を起動できます。0.1.0 は 1.4.4 と完全に一致するバージョンだけでした（[#71]）
- pnpm を使う repo へ導入できます（[#77]）
- `package.json`が Git のルートより下にある repo へ導入できます。`--repo`にそのディレクトリを指定します（[#79]）

### 追加

- `.feedback-loop.json`の`ignoredChanges`で、テストに影響しないファイル（ドキュメントなど）を glob で宣言できます。当たる変更は全 quality を実行する理由になりません。当たる変更だけの場合は、テストを実行せず終了 0 で終わります（[#86]）
- `inspect`が、Git のルートの設定ファイルと CI 定義も返します（[#79]）

### 挙動の変更

- 依存記録の基点の形が変わりました。更新後の最初の`test:affected`は、1 回だけ全 quality を実行します（[#67]、[#77]）
- `bun test`へ`--isolate`を渡さなくなりました。`--parallel`がテストファイルごとの分離を含むため、挙動は変わりません（[#89]）
- 診断文が変わりました。`--repo`の指定に関する文言と、`bunArgs`・`testArgs`の分離の指定を拒否する文言です（[#79]、[#89]）
- `--check-command`を省略した`apply`は、再実行の案内に`--check-command`を付けません（[#79]）

### 不具合の修正

- Bun の runner で、`describe`を使ったテストがあると`test:affected`が必ず失敗していました（[#81]）
- Vitest の runner で、package の外にある共有コードの変更を見逃していました（[#84]）
- テストが環境変数を必要とする repo で、診断が案内する`test:affected`が失敗していました。環境変数を読み込むコマンドで包んだ`test:affected`と`check:classification`を、`apply`が保持します（[#85]）
- `collect`を省略した設定で探索場所のディレクトリがないと、生の ENOENT が出ていました。場所を示す診断になります（[#69]）
- `inspect`の`configFiles`が`.oxlintrc.json`と`.oxfmtrc.json`を返していませんでした（[#63]）

### 確認していないもの

- 実物の pnpm での実行。代用の pnpm が受け取った引数と、配置された実行部の出力で確かめています
- 1.4.4 より古い Bun での起動。バージョンの判定のテストと Node.js での起動で確かめています

## 0.1.0 - 2026-11-09

プラグインにバージョンを付けた最初のバージョンです。tag と GitHub の release はありません。

[0.5.6]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.6
[0.5.5]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.5
[0.5.4]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.4
[0.5.3]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.3
[0.5.2]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.2
[0.5.1]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.1
[0.5.0]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.0
[0.4.6]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.6
[0.4.5]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.5
[0.4.4]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.4
[0.4.3]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.3
[0.4.2]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.2
[0.4.1]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.1
[0.4.0]: https://github.com/thkt/feedback-loop/releases/tag/v0.4.0
[0.3.0]: https://github.com/thkt/feedback-loop/releases/tag/v0.3.0
[0.2.1]: https://github.com/thkt/feedback-loop/releases/tag/v0.2.1
[0.2.0]: https://github.com/thkt/feedback-loop/releases/tag/v0.2.0
[0.1.1]: https://github.com/thkt/feedback-loop/releases/tag/v0.1.1
[#63]: https://github.com/thkt/feedback-loop/pull/63
[#67]: https://github.com/thkt/feedback-loop/pull/67
[#69]: https://github.com/thkt/feedback-loop/pull/69
[#71]: https://github.com/thkt/feedback-loop/pull/71
[#77]: https://github.com/thkt/feedback-loop/pull/77
[#79]: https://github.com/thkt/feedback-loop/pull/79
[#81]: https://github.com/thkt/feedback-loop/pull/81
[#84]: https://github.com/thkt/feedback-loop/pull/84
[#85]: https://github.com/thkt/feedback-loop/pull/85
[#86]: https://github.com/thkt/feedback-loop/pull/86
[#89]: https://github.com/thkt/feedback-loop/pull/89
[#91]: https://github.com/thkt/feedback-loop/pull/91
[#98]: https://github.com/thkt/feedback-loop/pull/98
[#101]: https://github.com/thkt/feedback-loop/pull/101
[#105]: https://github.com/thkt/feedback-loop/pull/105
[#106]: https://github.com/thkt/feedback-loop/pull/106
[#109]: https://github.com/thkt/feedback-loop/pull/109
[#118]: https://github.com/thkt/feedback-loop/pull/118
[#121]: https://github.com/thkt/feedback-loop/pull/121
[#122]: https://github.com/thkt/feedback-loop/pull/122
[#125]: https://github.com/thkt/feedback-loop/pull/125
[#126]: https://github.com/thkt/feedback-loop/pull/126
[#127]: https://github.com/thkt/feedback-loop/pull/127
[#128]: https://github.com/thkt/feedback-loop/pull/128
[#130]: https://github.com/thkt/feedback-loop/pull/130
[#131]: https://github.com/thkt/feedback-loop/pull/131
[#134]: https://github.com/thkt/feedback-loop/pull/134
[#135]: https://github.com/thkt/feedback-loop/pull/135
[#137]: https://github.com/thkt/feedback-loop/pull/137
[#140]: https://github.com/thkt/feedback-loop/pull/140
[#141]: https://github.com/thkt/feedback-loop/pull/141
[#148]: https://github.com/thkt/feedback-loop/pull/148
[#149]: https://github.com/thkt/feedback-loop/pull/149
[#150]: https://github.com/thkt/feedback-loop/pull/150
[#152]: https://github.com/thkt/feedback-loop/pull/152
[#153]: https://github.com/thkt/feedback-loop/pull/153
[#155]: https://github.com/thkt/feedback-loop/pull/155
[#163]: https://github.com/thkt/feedback-loop/pull/163
[#165]: https://github.com/thkt/feedback-loop/pull/165
[#167]: https://github.com/thkt/feedback-loop/pull/167
[#168]: https://github.com/thkt/feedback-loop/pull/168
[#169]: https://github.com/thkt/feedback-loop/pull/169
[#170]: https://github.com/thkt/feedback-loop/pull/170
[#172]: https://github.com/thkt/feedback-loop/pull/172
[#173]: https://github.com/thkt/feedback-loop/pull/173
[#176]: https://github.com/thkt/feedback-loop/pull/176
[#177]: https://github.com/thkt/feedback-loop/pull/177
[#178]: https://github.com/thkt/feedback-loop/pull/178
[#179]: https://github.com/thkt/feedback-loop/pull/179
[#181]: https://github.com/thkt/feedback-loop/pull/181
[#182]: https://github.com/thkt/feedback-loop/pull/182
[#183]: https://github.com/thkt/feedback-loop/pull/183
[#184]: https://github.com/thkt/feedback-loop/pull/184
[#194]: https://github.com/thkt/feedback-loop/pull/194
[#198]: https://github.com/thkt/feedback-loop/pull/198
[#206]: https://github.com/thkt/feedback-loop/pull/206
[#209]: https://github.com/thkt/feedback-loop/pull/209
[#216]: https://github.com/thkt/feedback-loop/pull/216
[#217]: https://github.com/thkt/feedback-loop/pull/217
[#219]: https://github.com/thkt/feedback-loop/pull/219
[#221]: https://github.com/thkt/feedback-loop/pull/221
[#222]: https://github.com/thkt/feedback-loop/pull/222
[#232]: https://github.com/thkt/feedback-loop/pull/232
[#241]: https://github.com/thkt/feedback-loop/pull/241
[#243]: https://github.com/thkt/feedback-loop/pull/243
[#244]: https://github.com/thkt/feedback-loop/pull/244
[#246]: https://github.com/thkt/feedback-loop/pull/246
[#252]: https://github.com/thkt/feedback-loop/pull/252
[#254]: https://github.com/thkt/feedback-loop/pull/254
[#255]: https://github.com/thkt/feedback-loop/pull/255
[#256]: https://github.com/thkt/feedback-loop/pull/256
[#258]: https://github.com/thkt/feedback-loop/pull/258
[#261]: https://github.com/thkt/feedback-loop/pull/261
[#263]: https://github.com/thkt/feedback-loop/pull/263
[#264]: https://github.com/thkt/feedback-loop/pull/264
[#265]: https://github.com/thkt/feedback-loop/pull/265
[#267]: https://github.com/thkt/feedback-loop/pull/267
[#270]: https://github.com/thkt/feedback-loop/pull/270
[#271]: https://github.com/thkt/feedback-loop/pull/271
[#272]: https://github.com/thkt/feedback-loop/pull/272
[#278]: https://github.com/thkt/feedback-loop/pull/278
[#281]: https://github.com/thkt/feedback-loop/pull/281
[#282]: https://github.com/thkt/feedback-loop/pull/282
[#283]: https://github.com/thkt/feedback-loop/pull/283
[#284]: https://github.com/thkt/feedback-loop/pull/284
[#285]: https://github.com/thkt/feedback-loop/pull/285
[#288]: https://github.com/thkt/feedback-loop/pull/288
[#290]: https://github.com/thkt/feedback-loop/pull/290
[#293]: https://github.com/thkt/feedback-loop/pull/293
[#294]: https://github.com/thkt/feedback-loop/pull/294
[#303]: https://github.com/thkt/feedback-loop/pull/303
[#305]: https://github.com/thkt/feedback-loop/pull/305
[#307]: https://github.com/thkt/feedback-loop/pull/307
[#310]: https://github.com/thkt/feedback-loop/pull/310
[#164]: https://github.com/thkt/feedback-loop/issues/164
[#266]: https://github.com/thkt/feedback-loop/issues/266

[0.5.7]: https://github.com/thkt/feedback-loop/releases/tag/v0.5.7
