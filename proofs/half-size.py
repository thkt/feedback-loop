"""Check half-size historical checkouts that expose the installed runtime entry point."""
import json
import subprocess
import tempfile
from collections import defaultdict
from functools import cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = "854785f1096de501e58a28faf1420dd173e89570"
ENTRY = "scripts/feedback-loop/runtime.mjs"
SCRIPTS = ("scripts/build.ts", "scripts/lint/fallow.ts")


def git(*args, cwd=ROOT):
    return subprocess.check_output(["git", *args], cwd=cwd)


@cache
def lines(blob):
    return len(git("cat-file", "blob", blob).splitlines())


def size_and_runtime(revision, minima=None):
    listing = git("ls-tree", "-r", revision, "--", "src", *SCRIPTS, ENTRY)
    size = 0
    runtime = None
    for row in listing.decode().splitlines():
        meta, name = row.split("\t", 1)
        blob = meta.split()[-1]
        path = Path(name)
        if name == ENTRY:
            runtime = blob
        elif (path.parent == Path("src") and path.suffix == ".ts") or name in SCRIPTS:
            length = lines(blob)
            size += length
            if minima is not None and name in minima:
                minima[name] = min(minima[name], length)
    return size, runtime


def main():
    baseline, reference = size_and_runtime(BASE)
    assert baseline == 5702 and reference
    files = [*(ROOT / "src").glob("*.ts"), *(ROOT / name for name in SCRIPTS)]
    minima = {str(path.relative_to(ROOT)): len(path.read_bytes().splitlines()) for path in files}
    current = sum(minima.values())
    print(f"Baseline {baseline}, candidate {current}, half-size target {baseline // 2}")
    candidates = defaultdict(list)
    for revision in git("rev-list", BASE).decode().splitlines():
        size, runtime = size_and_runtime(revision, minima)
        if runtime and 0 < size <= baseline // 2:
            candidates[runtime].append((revision, size))

    print(f"Keeping all {len(minima)} current paths and picking the smallest existing blob "
          f"at each path from any baseline ancestor or the candidate takes {sum(minima.values())} lines "
          "even without compatibility constraints.")

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        repo = root / "fixture"
        repo.mkdir()
        git("init", "-q", cwd=repo)
        (repo / "package.json").write_text("{}")
        (repo / ".feedback-loop.json").write_text(json.dumps(
            {"runner": "bun", "base": "HEAD", "testGlobs": ["**/*.test.ts"]}))
        git("add", ".", cwd=repo)
        git("-c", "user.name=Proof", "-c", "user.email=proof@localhost",
            "commit", "-qm", "fixture", cwd=repo)
        entry = repo / ENTRY
        entry.parent.mkdir(parents=True)
        git('config', 'core.excludesFile', str(root / 'excludes'), cwd=repo)
        (root / 'excludes').write_text('/scripts/feedback-loop/\n')

        def observe(blob):
            entry.write_bytes(git("cat-file", "blob", blob))
            result = subprocess.run(["bun", str(entry), "mutation", "--check-changes"],
                                    capture_output=True, cwd=repo, timeout=30)
            return result.returncode, result.stdout, result.stderr

        expected = observe(reference)
        assert expected[0] == 0
        matches = []
        diagnostics = set()
        failures = defaultdict(int)
        for blob, revisions in candidates.items():
            actual = observe(blob)
            if actual == expected:
                matches.extend(revisions)
            else:
                failures[actual[0]] += len(revisions)
                diagnostics.add(actual[2].decode().strip())
        print(f"{sum(map(len, candidates.values()))} half-size revisions, "
              f"{len(candidates)} distinct installed runtimes; reference exit {expected[0]}")
        print(f"Distinguished by this command, by exit code: {dict(failures)}")
        for diagnostic in sorted(diagnostics):
            print(diagnostic)
        for revision, size in matches:
            print(f"Needs additional comparison: {revision} ({size} lines)")


if __name__ == "__main__":
    main()
