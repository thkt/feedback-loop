"""Compare the two build reads with a single snapshot, in an isolated checkout."""
import os
import shutil
import sys
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = "854785f1096de501e58a28faf1420dd173e89570"
SKILL = Path("plugins/setup-feedback-loop/skills/setup-feedback-loop")
INPUT = Path("references/improve-tests.md")
MARK = b"\nSecond read.\n"


def update_while_replaced(root, setup, label, reuse):
    # The writer gets a reader on the FIFO, installs the current bytes at its
    # pathname, then releases the first reader with the old bytes.
    repo = root / ('update-' + label)
    repo.mkdir()
    subprocess.run(['git', 'init', '-q', str(repo)], check=True)
    (repo / 'package.json').write_text('{"packageManager":"bun@1.4.5"}')
    (repo / '.feedback-loop.json').write_text('{"runner":"bun","testGlobs":["**/*.test.ts"],"mutation":false}')
    cmd = ['bun', str(setup), 'apply', '--update', '--repo', str(repo)]
    subprocess.run(cmd, capture_output=True, check=True)
    runtime = repo / 'scripts/feedback-loop/runtime.mjs'
    expected = runtime.read_bytes()
    replacement = runtime.with_suffix('.next')
    runtime.rename(replacement)
    os.mkfifo(runtime)
    writer = subprocess.Popen([sys.executable, '-c', """
import os, sys
with open(sys.argv[1], 'wb', buffering=0) as pipe:
    os.replace(sys.argv[2], sys.argv[1])
    pipe.write(b'old version without a header')
""", str(runtime), str(replacement)])
    try:
        run = subprocess.run(cmd, capture_output=True, timeout=20)
        assert writer.wait(timeout=5) == 0
    finally:
        if writer.poll() is None:
            writer.kill()
            writer.wait()
    assert runtime.read_bytes() == expected
    assert run.returncode == int(reuse), (label, run.stdout, run.stderr)
    if reuse:
        assert '未コミットの変更または未追跡'.encode() in run.stderr
    else:
        assert '生成物は最新です'.encode() in run.stdout and not run.stderr
    print(label, 'update exit', run.returncode)


def main():
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        archive = subprocess.check_output(["git", "archive", BASE], cwd=ROOT)
        subprocess.run(["tar", "-xf", "-"], input=archive, cwd=root, check=True)
        (root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
        script = root / "scripts/build.ts"
        baseline = script.read_text()
        current = (ROOT / "scripts/build.ts").read_text()
        # Both sync calls receive the first snapshot in this rejected candidate.
        assert current.count("check, await generate()") == 2
        single = current.replace("  const { stale, extra } =", "  const snapshot = await generate();\n  const { stale, extra } =")
        single = single.replace("check, await generate()", "check, snapshot")
        preload = root / "edit-at-report.cjs"
        preload.write_text("""
const fs = require('node:fs');
const log = console.error;
console.error = (...args) => {
  log(...args);
  if (args[0] === '生成: references/improve-tests.md') {
    fs.appendFileSync('references/improve-tests.md', '\\nSecond read.\\n');
  }
};
""")
        text = (root / INPUT).read_bytes()
        expected = (root / SKILL / INPUT).read_bytes()
        # Read both versions' native parser and resolver diagnostics in the same checkout.
        caller = root / "caller"
        caller.mkdir()
        probe = root / "diagnostics.ts"
        probe.write_text("""
import { generate, generateCommitHook } from './scripts/build.ts';
import assert from 'node:assert/strict';
process.chdir(process.argv[2]);
const cwd = process.cwd();
try { await (process.argv[3] === 'commit-hook' ? generateCommitHook() : generate()); }
catch (error) {
  assert(error instanceof AggregateError);
  assert(error.errors.length > 0);

  assert.equal(process.cwd(), cwd);
  console.log(JSON.stringify([error.name, error.message, error.errors.map(e => [e.constructor.name, e.message, e.position, e.code, e.specifier, e.level, e.notes])]));
  process.exit(0);
}
process.exit(2);
""")
        walks = []
        diagnostics = []
        observations = []
        for name, code in [('baseline', baseline), ('grouped', current), ('single snapshot', single)]:
            if name == 'grouped':
                shutil.copytree(ROOT / 'src', root / 'src', dirs_exist_ok=True)
                shutil.copytree(ROOT / 'references', root / 'references', dirs_exist_ok=True)
                manifest = Path('plugins/setup-feedback-loop/.claude-plugin/plugin.json')
                shutil.copyfile(ROOT / manifest, root / manifest)
            script.write_text(code)
            if name == 'grouped':
                # Valid JavaScript can contain a file-heading lookalike inside a literal.
                entry = root / 'src/commit-hook.ts'
                saved = entry.read_bytes()
                try:
                    entry.write_text("export const text = `first\n// src/commit-hook.ts\nend`;")
                    locations = root / 'locations.ts'
                    locations.write_text("""
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {generateCommitHook} from './scripts/build.ts';
const root = import.meta.dir;
const outputs = [];
for (const cwd of [root, join(root, 'caller')]) {
  process.chdir(cwd);
  const {outputs: [raw]} = await Bun.build({entrypoints: [join(root, 'src/commit-hook.ts')],
    target: 'node', root, tsconfig: join(root, 'tsconfig.json')});
  const bundle = await generateCommitHook();
  const module = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));
  assert.equal(module.text, ['first', '// src/commit-hook.ts', 'end'].join(String.fromCharCode(10)));
  outputs.push([await raw.text(), bundle]);
}
assert.notEqual(outputs[0][0], outputs[1][0]);
assert.equal(outputs[0][1], outputs[1][1]);
""")
                    subprocess.run(['bun', str(locations)], cwd=root, check=True)
                finally:
                    entry.write_bytes(saved)
            if name != 'single snapshot':
                observed = []
                for entry in ('commit-hook', 'setup', 'runtime'):
                    target = root / 'src' / (entry + '.ts')
                    source = target.read_bytes()
                    try:
                        for broken in ["const = ;", "import './does-not-exist.ts'"]:
                            target.write_text(broken)
                            observed.append(subprocess.check_output(
                                ['bun', str(probe), str(caller), entry], cwd=root))
                    finally:
                        target.write_bytes(source)
                diagnostics.append(observed)
            # Establish each version's own generated state before injecting the edit.
            subprocess.run(['bun', str(script)], cwd=root, capture_output=True, check=True)
            if name != 'single snapshot':
                # Build compares decoded text, including when the installed bytes
                # differ from the bundled reference at a replacement character.
                source_file = root / INPUT
                old_text = source_file.read_bytes()
                marker = b"\xef\xbf\xbd"
                try:
                    source_file.write_bytes(old_text + marker)
                    subprocess.run(['bun', str(script)], cwd=root, capture_output=True, check=True)
                    installed_ref = root / "scripts/feedback-loop/improve-tests.md"
                    bundled_ref = (root / SKILL / INPUT).read_bytes()
                    assert installed_ref.read_bytes() == bundled_ref and bundled_ref.endswith(marker)
                    installed_ref.write_bytes(bundled_ref[:-len(marker)] + b"\xff")
                    assert installed_ref.read_bytes() != bundled_ref
                    subprocess.run(['bun', str(script), '--check'], cwd=root, capture_output=True, check=True)
                finally:
                    source_file.write_bytes(old_text)
                    subprocess.run(['bun', str(script)], cwd=root, capture_output=True, check=True)
                print(name, 'accepts unequal installed bytes that decode to the same text')
                setup = root / SKILL / 'scripts/setup.mjs'
                update_while_replaced(root, setup, name, False)
                if name == 'grouped':
                    target = root / 'src/setup.ts'
                    source = target.read_text()
                    call = 'changedPlacements(root, generated)'
                    assert source.count(call) == 2
                    snapshot = source.replace(call, 'placed').replace(
                        '  const newer = Array.from(', '  const placed = [...' + call + '];\n  const newer = Array.from(')
                    try:
                        target.write_text(snapshot)
                        subprocess.run(['bun', str(script)], cwd=root, capture_output=True, check=True)
                        update_while_replaced(root, setup, 'one-read', True)
                    finally:
                        target.write_text(source)
                        subprocess.run(['bun', str(script)], cwd=root, capture_output=True, check=True)
                # Links are leaves even when they point to directories. A regular
                # build removes extra references before reporting extra scripts.
                orphan = root / SKILL / 'references' / 'walk-probe'
                orphan.mkdir()
                extra = root / SKILL / 'scripts' / 'walk-probe'
                extra.write_text('keep')
                target = caller / 'keep'
                target.write_text('untouched')
                link = orphan / 'dir-link'
                link.symlink_to(caller, target_is_directory=True)
                outputs = []
                for args in [['--check'], []]:
                    run = subprocess.run(['bun', str(script), *args], cwd=root, capture_output=True)
                    assert run.returncode == 1, run
                    assert extra.read_text() == 'keep' and target.read_text() == 'untouched'
                    assert link.is_symlink() == bool(args)
                    assert b'scripts/walk-probe' in run.stderr
                    assert (b'references/walk-probe/dir-link' in run.stderr) == bool(args)
                    outputs.append((run.stdout, run.stderr))
                walks.append(outputs)
                orphan.rmdir()
                extra.unlink()
                target.unlink()
            (root / INPUT).write_bytes(text)
            (root / SKILL / INPUT).unlink()
            installed = root / "scripts/feedback-loop/improve-tests.md"
            installed.unlink()
            result = subprocess.run(["bun", "--preload", str(preload), str(script)], cwd=root, capture_output=True)
            if result.returncode:
                raise RuntimeError(result.stderr.decode())
            assert (root / INPUT).read_bytes() == text + MARK
            assert (root / SKILL / INPUT).read_bytes() == expected
            observed = installed.read_bytes()
            assert observed == (expected if name == 'single snapshot' else expected + MARK), name
            observations.append((result.stdout, result.stderr, observed))
            print(name, "installed", "first read" if observed == expected else "second read")
        assert observations[0] == observations[1]
        assert walks[0] == walks[1], walks
        print("Extra scripts, symlinks and orphan references match in check and repair modes.")
        assert diagnostics[0] == diagnostics[1], diagnostics
        print("Syntax and resolution failures have identical native diagnostics.")


if __name__ == "__main__":
    main()
