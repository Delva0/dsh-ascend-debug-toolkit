#!/usr/bin/env python3
"""Layer 1: Exhaustive GNU differential, log-forensics, and feature-toggle tests for bin/grep."""
from __future__ import annotations

import bz2
import gzip
import io
import lzma
import os
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI_DIR = ROOT / "bin"
SMART_GREP = str(CLI_DIR / "grep")
SMART_EGREP = str(CLI_DIR / "egrep")
SMART_FGREP = str(CLI_DIR / "fgrep")
SMART_RG = str(CLI_DIR / "rg")
GNU_GREP = "/usr/bin/grep"


def _locate_rg() -> str:
    env_rg = os.environ.get("ASCEND_BETTER_GREP_RG_BIN", "").strip()
    if env_rg and Path(env_rg).is_file():
        return env_rg
    found = shutil.which("rg")
    if found:
        return str(Path(found).resolve())
    dsh_bin = shutil.which("dsh")
    if dsh_bin:
        dsh_root = Path(dsh_bin).resolve().parents[1]
        for sub in ("node_modules/@vscode/ripgrep/bin/rg", "node_modules/@vscode/ripgrep-linux-x64/bin/rg"):
            cand = dsh_root / sub
            if cand.is_file():
                return str(cand)
    for cand in (
        Path.home() / ".vscode-server/extensions/openai.chatgpt-26.917.62051-linux-x64/bin/linux-x86_64/rg",
        Path("/opt/bin/rg"),
        Path("/usr/bin/rg"),
    ):
        if cand.is_file():
            return str(cand)
    raise FileNotFoundError("rg binary not found")


RG_BIN = _locate_rg()


def run(cmd: list[str], stdin: str | None = None, cwd: str | None = None, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "ASCEND_BETTER_GREP_RG_BIN": RG_BIN}
    if extra_env:
        env.update(extra_env)
    return subprocess.run(cmd, input=stdin, cwd=cwd, capture_output=True, text=True, env=env)


def test_gnu_bre_ere_fixed_differential() -> int:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / "repoA/sub").mkdir(parents=True)
        (root / "repoB/sub").mkdir(parents=True)
        (root / "test_dir").mkdir()
        (root / ".hidden").mkdir()
        (root / ".git").mkdir()
        (root / ".git/HEAD").write_text("ref: refs/heads/main\nfoo bar\n")
        (root / ".hidden/ci.yml").write_text("aop_single_enabled: false\nnp.take(x)\n.take(y)\n")
        (root / "test_dir/inside.py").write_text("exclude_dir_probe\n")
        (root / "test_file.py").write_text("exclude_dir_probe\n")
        (root / "repoA/sub/a-12-b.yaml").write_text("before_key: 1\nTARGET_CTX: hit\nafter_key: 2\n")
        (root / "repoA/sub/a.py").write_text(
            "def foo(x):\n"
            "    return np.take(x) + a^b + $HOME + (1+2)\n"
            "bar baz\n"
            "foo_bar\n"
            "aaa123\n"
            "aab\n"
            "a\\b\n"
            "start*star\n"
            "*leading_star\n"
            "^leading_caret\n"
        )
        (root / "repoB/sub/b.md").write_text(
            "# Heading\n"
            "foo and bar\n"
            "line with {1,3} literal braces\n"
            "aabbcc\n"
            "foo?bar+baz|qux\n"
        )

        cases = [
            (["-rn", r"foo\|bar"], "BRE alternation"),
            (["-rn", r"np\.take\|\.take("], "BRE alternation + unescaped paren"),
            (["-rn", r"foo?bar+baz|qux"], "BRE literal ? + |"),
            (["-rn", r"{1,3}"], "BRE literal braces"),
            (["-rn", r"a\{2,3\}"], "BRE interval quantifier"),
            (["-rn", r"a\{,2\}b"], "BRE omitted-lower interval"),
            (["-rn", "-E", r"a{,2}b"], "ERE omitted-lower interval"),
            (["-rn", r"(1+2)"], "BRE literal parens and +"),
            (["-rn", r"a^b"], "BRE mid-line literal ^"),
            (["-rn", r"^^leading"], "BRE anchored ^ + literal ^"),
            (["-rn", r"^*leading"], "BRE anchored ^ + literal *"),
            (["-rn", r"$HOME"], "BRE mid-line literal $"),
            (["-rn", r"^def\|^#"], "BRE anchored ^ after \\|"),
            (["-rn", r"baz$\|qux$"], "BRE anchored $ before \\|"),
            (["-rn", r"*leading"], "BRE leading literal *"),
            (["-rn", r"[a\\b]"], "BRE literal backslash in [...]"),
            (["-rn", r"\<foo\>"], "GNU word boundaries"),
            (["-rn", r"\d"], "GNU BRE \\d literal"),
            (["-rn", r"\t"], "GNU BRE \\t literal"),
            (["-rn", r"\n"], "GNU BRE \\n literal"),
            (["-rn", "-E", r"\d"], "GNU ERE \\d literal"),
            (["-rn", "-E", r"\t"], "GNU ERE \\t literal"),
            (["-rn", "-E", r"\n"], "GNU ERE \\n literal"),
            (["-rn", r"\`def"], "GNU BRE \\` anchor"),
            (["-rn", r"qux\'"], "GNU BRE \\' anchor"),
            (["-rn", "-E", r"[a\\b]"], "GNU ERE backslash in [...]"),
            (["-rn", "-E", r"foo|bar"], "ERE alternation"),
            (["-rn", "-F", r"(1+2)"], "Fixed string"),
            (["-rni", r"HEADING\|AOP_SINGLE"], "Case-insensitive BRE"),
            (["-rl", r"aop_single_enabled"], "Hidden dir search"),
            (["-rn", "--include=*.py", r"return"], "Include glob *.py"),
            (["-rn", r"foo", "--include=*.md"], "Include glob after pattern"),
            (["-rn", "--exclude=*.md", r"foo"], "Exclude glob"),
            (["-rn", "--exclude-dir=repoA", r"foo"], "Exclude dir exact"),
            (["-rn", "--exclude-dir=test*", r"exclude_dir_probe"], "Exclude dir wildcard"),
            (["-rn", "-A", "1", "-B", "1", r"Heading"], "Context -A/-B"),
            (["-rn", "-C", "1", r"TARGET_CTX"], "Context -C with -n"),
            (["-r", "-C", "1", r"TARGET_CTX"], "Context -C without -n"),
            (["-rn", "-e", r"Heading", "-e", r"aop_single"], "Multiple -e"),
            (["-rn", "-e", "-12-"], "Leading-hyphen pattern"),
            (["-rc", r"foo"], "Count mode (-rc)"),
            (["-rc", "-m", "1", r"foo"], "Count mode with -m 1"),
            (["-rn", r"\(a\)\1"], "Backreference GNU fallback"),
            (["-rn", "--", "*leading"], "Pattern after --"),
            (["-rnh", r"Heading\|TARGET_CTX"], "No-filename recursive"),
            (["-R", "TARGET_CTX", "-n"], "Flags after pattern (DS 1214 idiom)"),
        ]

        for flags, desc in cases:
            p_gnu = run([GNU_GREP, "--exclude-dir=.git", *flags, td])
            p_smt = run([SMART_GREP, *flags, td])
            assert p_smt.returncode == p_gnu.returncode, f"RC mismatch on {desc}: {p_smt.returncode} vs {p_gnu.returncode}"
            assert p_smt.stderr == p_gnu.stderr, f"STDERR mismatch on {desc}: {p_smt.stderr!r} vs {p_gnu.stderr!r}"
            assert sorted(p_smt.stdout.splitlines()) == sorted(p_gnu.stdout.splitlines()), (
                f"Output mismatch on {desc}:\nSMART:\n{p_smt.stdout}\nGNU:\n{p_gnu.stdout}"
            )

        # Auto .git exclusion
        p_git = run([SMART_GREP, "-rl", "--include=*", "ref: refs/heads/", td])
        assert p_git.returncode == 1 and ".git" not in p_git.stdout

        # Dangling symlink stealth error normalization (`grep:`, never `rg:`)
        os.symlink("does_not_exist", root / "broken.md")
        p_sym = run([SMART_GREP, "-R", "-n", "Heading", td])
        assert p_sym.returncode == 2 and "Heading" in p_sym.stdout
        assert "grep:" in p_sym.stderr and "rg:" not in p_sym.stderr

        # egrep / fgrep symlinks and stdin passthrough
        p_eg = run([SMART_EGREP, "-rn", "foo|bar", td])
        assert p_eg.returncode == 0 and "foo and bar" in p_eg.stdout
        p_fg = run([SMART_FGREP, "-rn", "(1+2)", td])
        assert p_fg.returncode == 0 and "(1+2)" in p_fg.stdout
        p_in = run([SMART_GREP, "-n", "alpha"], stdin="beta\nalpha\n")
        assert p_in.returncode == 0 and p_in.stdout.strip() == "2:alpha"
        return len(cases) + 5


def test_compressed_and_nul_logs_and_toggles() -> int:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        # 1. Compressed rotated logs (.gz, .bz2, .xz) + .tar.gz archive (must skip)
        gz_log = root / "Thermal.log.1.gz"
        with gzip.open(gz_log, "wt", encoding="utf-8") as fp:
            fp.write("2026-12-10 INFO ok\n2026-12-10 ERROR ThermalTrip temp=105C\n")

        bz_log = root / "BMC.log.2.bz2"
        with bz2.open(bz_log, "wt", encoding="utf-8") as fp:
            fp.write("2026-12-10 ERROR BmcResetEvent code=0x42\n")

        xz_log = root / "Host.log.3.xz"
        with lzma.open(xz_log, "wt", encoding="utf-8") as fp:
            fp.write("2026-12-10 ERROR XzRotatedFault\n")

        inner = root / "payload.txt"
        inner.write_text("TARBALL_SECRET_SENTINEL\n")
        tgz = root / "archive.tar.gz"
        with tarfile.open(tgz, "w:gz") as tf:
            tf.add(inner, arcname="payload.txt")
        inner.unlink()

        # 2. NUL-padded kernel ring-buffer log + real ELF/SQLite binaries (must skip)
        nul_log = root / "linux_kernel_log"
        nul_log.write_bytes(
            b"[  12.345] ascend_drv: init ok\n"
            + b"\x00" * 128
            + b"[  14.888] mctp_pcie: link down err=-110\n"
            + b"\x00" * 256
        )
        elf_bin = root / "fake_driver.bin"
        elf_bin.write_bytes(b"\x7fELF\x02\x01\x01\x00" + b"mctp_pcie ThermalTrip" + b"\x00" * 512)
        db_bin = root / "msprof.db"
        db_bin.write_bytes(b"SQLite format 3\x00" + b"mctp_pcie ThermalTrip" + b"\x00" * 512)

        # Default (all enabled): finds .gz (and .bz2/.xz when decompressor CLI exists) and NUL-padded log;
        # skips .tar.gz, ELF, SQLite
        p_all = run([SMART_GREP, "-rn", r"ThermalTrip\|BmcResetEvent\|XzRotatedFault\|mctp_pcie\|TARBALL_SECRET_SENTINEL", td])
        assert p_all.returncode == 0, p_all.stderr
        assert "ThermalTrip" in p_all.stdout
        if shutil.which("bzip2"):
            assert "BmcResetEvent" in p_all.stdout
        if shutil.which("xz"):
            assert "XzRotatedFault" in p_all.stdout
        assert "mctp_pcie: link down" in p_all.stdout
        assert "TARBALL_SECRET_SENTINEL" not in p_all.stdout
        assert "fake_driver.bin" not in p_all.stdout
        assert "msprof.db" not in p_all.stdout
        assert "\x00" not in p_all.stdout

        # Explicit non-recursive `.gz` and NUL-padded file targets
        p_gz_single = run([SMART_GREP, "-n", "ThermalTrip", str(gz_log)])
        assert p_gz_single.returncode == 0 and "ThermalTrip" in p_gz_single.stdout
        p_nul_single = run([SMART_GREP, "-n", "mctp_pcie", str(nul_log)])
        assert p_nul_single.returncode == 0 and "mctp_pcie" in p_nul_single.stdout and "\x00" not in p_nul_single.stdout

        # Toggle OFF: ASCEND_BETTER_GREP_SEARCH_ZIP=0
        p_nozip = run([SMART_GREP, "-rn", "ThermalTrip", td], extra_env={"ASCEND_BETTER_GREP_SEARCH_ZIP": "0"})
        assert p_nozip.returncode == 1 and "ThermalTrip" not in p_nozip.stdout
        p_nozip_single = run([SMART_GREP, "-n", "ThermalTrip", str(gz_log)], extra_env={"ASCEND_BETTER_GREP_SEARCH_ZIP": "0"})
        assert p_nozip_single.returncode == 1

        # Toggle OFF: ASCEND_BETTER_GREP_NUL_TEXT=0
        p_nonul = run([SMART_GREP, "-rn", "mctp_pcie", td], extra_env={"ASCEND_BETTER_GREP_NUL_TEXT": "0"})
        assert "mctp_pcie: link down" not in p_nonul.stdout

        # Toggle ON: ASCEND_BETTER_GREP_BYPASS=1 -> raw GNU grep ignores .gz
        p_bypass = run([SMART_GREP, "-rn", "ThermalTrip", td], extra_env={"ASCEND_BETTER_GREP_BYPASS": "1"})
        assert "ThermalTrip" not in p_bypass.stdout

        return 10


def test_stratification_and_max_columns_toggles() -> int:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        # 4 repos under /repos/<org>/<repo> where repo1 has 50 matches and repo2..4 have 2 matches each
        for idx, name in enumerate(("orgA/repo1", "orgA/repo2", "orgB/repo3", "orgB/repo4"), 1):
            d = root / "repos" / name
            d.mkdir(parents=True)
            lines = [f"MATCH_TOKEN line {k} in {name}" for k in range(50 if idx == 1 else 2)]
            (d / "file.py").write_text("\n".join(lines) + "\n")

        # Stratify ON: first 8 lines MUST contain all 4 repos; total lines must remain lossless (56)
        p_strat = run([SMART_GREP, "-rn", "MATCH_TOKEN", str(root / "repos")])
        assert p_strat.returncode == 0
        lines = p_strat.stdout.splitlines()
        assert len(lines) == 56, f"Expected lossless 56 lines, got {len(lines)}"
        head_repos = {ln.split("/repos/")[1].split("/file.py")[0] for ln in lines[:8]}
        assert head_repos == {"orgA/repo1", "orgA/repo2", "orgB/repo3", "orgB/repo4"}, f"Not stratified: {head_repos}"

        # Stratify OFF: still lossless (56 lines)
        p_nostrat = run(
            [SMART_GREP, "-rn", "MATCH_TOKEN", str(root / "repos")],
            extra_env={"ASCEND_BETTER_GREP_STRATIFY": "0"},
        )
        assert p_nostrat.returncode == 0 and len(p_nostrat.stdout.splitlines()) == 56

        # Max-columns cap (800 vs unlimited 0) on a 25KB single-line minified blob
        blob_dir = root / "blobs"
        blob_dir.mkdir()
        (blob_dir / "min.json").write_text('{"prefix":"' + ("x" * 12000) + '","NEEDLE":42,"suffix":"' + ("y" * 12000) + '"}\n')

        p_capped = run([SMART_GREP, "-rn", "NEEDLE", str(blob_dir)], extra_env={"ASCEND_BETTER_GREP_MAX_COLUMNS": "800"})
        assert p_capped.returncode == 0 and len(p_capped.stdout) < 1200, f"Expected capped output, got {len(p_capped.stdout)}B"

        p_uncapped = run([SMART_GREP, "-rn", "NEEDLE", str(blob_dir)], extra_env={"ASCEND_BETTER_GREP_MAX_COLUMNS": "0"})
        assert p_uncapped.returncode == 0 and len(p_uncapped.stdout) > 24000

        # RIPGREP_CONFIG_PATH=bin/ripgreprc: native `rg` gets 800-col cap + .gz search + tarball skip + user override,
        # while `bin/grep` passes `--no-config` so its own env toggles (`SEARCH_ZIP=0`, `MAX_COLUMNS=0`) stay authoritative.
        rgrc = str(Path(SMART_GREP).parent / "ripgreprc")
        assert Path(rgrc).is_file(), f"Missing {rgrc}"
        with gzip.open(blob_dir / "rot.log.1.gz", "wb") as fp:
            fp.write(b"2026-12-17 ROTATED_NEEDLE_GZ\n")
        tar_path = blob_dir / "bundle.tar.gz"
        with tarfile.open(tar_path, "w:gz") as tf:
            payload = b"TAR_ONLY_NEEDLE\n"
            ti = tarfile.TarInfo("inner.log")
            ti.size = len(payload)
            tf.addfile(ti, io.BytesIO(payload))

        p_rg_capped = run([RG_BIN, "-n", "NEEDLE", str(blob_dir)], extra_env={"RIPGREP_CONFIG_PATH": rgrc})
        assert p_rg_capped.returncode == 0
        assert "ROTATED_NEEDLE_GZ" in p_rg_capped.stdout
        assert "TAR_ONLY_NEEDLE" not in p_rg_capped.stdout
        assert len(p_rg_capped.stdout) < 1500, f"Expected rg max-columns cap, got {len(p_rg_capped.stdout)}B"

        p_rg_override = run([RG_BIN, "--max-columns=0", "NEEDLE", str(blob_dir / "min.json")], extra_env={"RIPGREP_CONFIG_PATH": rgrc})
        assert p_rg_override.returncode == 0 and len(p_rg_override.stdout) > 24000

        # `bin/grep` with RIPGREP_CONFIG_PATH set AND SEARCH_ZIP=0 / MAX_COLUMNS=0 must still honor its own toggles
        p_grep_nozip = run(
            [SMART_GREP, "-rn", "ROTATED_NEEDLE_GZ", str(blob_dir)],
            extra_env={"RIPGREP_CONFIG_PATH": rgrc, "ASCEND_BETTER_GREP_SEARCH_ZIP": "0"},
        )
        assert p_grep_nozip.returncode == 1
        p_grep_uncap = run(
            [SMART_GREP, "-rn", "NEEDLE", str(blob_dir)],
            extra_env={"RIPGREP_CONFIG_PATH": rgrc, "ASCEND_BETTER_GREP_MAX_COLUMNS": "0"},
        )
        assert p_grep_uncap.returncode == 0 and len(p_grep_uncap.stdout) > 24000

        return 8


def test_stealth_better_rg_parity_and_enhancements() -> int:
    """Verify `bin/rg` preserves native rg semantics while adding 800-col cap, zip, NUL-text, and stratification."""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        # 1. Cross-repo stratification (lossless 56 lines, all 4 repos in first 8 lines)
        for idx, name in enumerate(("orgA/repo1", "orgA/repo2", "orgB/repo3", "orgB/repo4"), 1):
            d = root / "repos" / name
            d.mkdir(parents=True)
            lines = [f"RG_STRAT line {k} in {name}" for k in range(50 if idx == 1 else 2)]
            (d / "mod.py").write_text("\n".join(lines) + "\n")

        p_strat = run([SMART_RG, "-n", "RG_STRAT", str(root / "repos")])
        assert p_strat.returncode == 0, p_strat.stderr
        lines = p_strat.stdout.splitlines()
        assert len(lines) == 56, f"Expected lossless 56 lines from bin/rg, got {len(lines)}"
        head_repos = {ln.split("/repos/")[1].split("/mod.py")[0] for ln in lines[:8]}
        assert head_repos == {"orgA/repo1", "orgA/repo2", "orgB/repo3", "orgB/repo4"}, f"bin/rg not stratified: {head_repos}"

        # 2. Small log dir: .gz, .bz2, NUL-padded ring log, real ELF binary (skipped), .tar.gz (skipped), 25KB minified JSON (capped), hidden file (skipped by default like native rg!)
        logs = root / "logs"
        logs.mkdir()
        (logs / "normal.txt").write_text("HWTS总线访问错误 0x80F78009\n")
        (logs / ".hidden.txt").write_text("HIDDEN_ONLY_0x80F78009\n")
        (logs / "minified.json").write_text('{"p":"' + ("x" * 12000) + '","code":"0x80F78009","s":"' + ("y" * 12000) + '"}\n')
        with gzip.open(logs / "rot.log.1.gz", "wb") as fp:
            fp.write(b"GZ_HIT 0x80F78009\n")
        with bz2.open(logs / "rot.log.2.bz2", "wb") as fp:
            fp.write(b"BZ2_HIT 0x80F78009\n")
        with lzma.open(logs / "rot.log.3.xz", "wb") as fp:
            fp.write(b"XZ_HIT 0x80F78009\n")
        (logs / "ring_nul.log").write_bytes(b"boot ok\n\x00\x00\x00NUL_RING_HIT 0x80F78009\n\x00\x00")
        (logs / "real.bin").write_bytes(b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 32 + b"ELF_SKIP_0x80F78009\n")
        with tarfile.open(logs / "skip.tar.gz", "w:gz") as tf:
            b = b"TAR_SKIP_0x80F78009\n"
            ti = tarfile.TarInfo("inner.log")
            ti.size = len(b)
            tf.addfile(ti, io.BytesIO(b))

        p_dir = run([SMART_RG, "-n", "0x80F78009", str(logs)])
        assert p_dir.returncode == 0, p_dir.stderr
        assert "HWTS总线访问错误" in p_dir.stdout
        assert "GZ_HIT" in p_dir.stdout
        if shutil.which("bzip2"):
            assert "BZ2_HIT" in p_dir.stdout
        if shutil.which("xz"):
            assert "XZ_HIT" in p_dir.stdout
        assert "NUL_RING_HIT" in p_dir.stdout and "\x00" not in p_dir.stdout
        assert "ELF_SKIP" not in p_dir.stdout
        assert "TAR_SKIP" not in p_dir.stdout
        assert "HIDDEN_ONLY" not in p_dir.stdout, "bin/rg must preserve native rg default of skipping hidden files"
        assert len(p_dir.stdout) < 3500, f"bin/rg did not cap minified.json: {len(p_dir.stdout)}B"

        # 3. Explicit --hidden matches hidden file (native rg semantics preserved!)
        p_hid = run([SMART_RG, "--hidden", "-n", "HIDDEN_ONLY", str(logs)])
        assert p_hid.returncode == 0 and "HIDDEN_ONLY" in p_hid.stdout

        # 4. Explicit single NUL-padded file & .gz file
        p_nul_one = run([SMART_RG, "-n", "NUL_RING_HIT", str(logs / "ring_nul.log")])
        assert p_nul_one.returncode == 0 and "NUL_RING_HIT" in p_nul_one.stdout and "\x00" not in p_nul_one.stdout
        p_gz_one = run([SMART_RG, "-n", "GZ_HIT", str(logs / "rot.log.1.gz")])
        assert p_gz_one.returncode == 0 and "GZ_HIT" in p_gz_one.stdout

        # 5. Native rg passthrough modes: --version, --files, --json, -r replace, --max-columns=0, stdin pipe
        p_ver = run([SMART_RG, "--version"])
        assert p_ver.returncode == 0 and "ripgrep" in p_ver.stdout
        p_files = run([SMART_RG, "--files", str(logs)])
        assert p_files.returncode == 0 and "normal.txt" in p_files.stdout
        p_json = run([SMART_RG, "--json", "HWTS", str(logs / "normal.txt")])
        assert p_json.returncode == 0 and '"type":"match"' in p_json.stdout
        p_rep = run([SMART_RG, "-r", "REPLACED", "0x80F78009", str(logs / "normal.txt")])
        assert p_rep.returncode == 0 and "REPLACED" in p_rep.stdout
        p_uncap = run([SMART_RG, "--max-columns=0", "0x80F78009", str(logs / "minified.json")])
        assert p_uncap.returncode == 0 and len(p_uncap.stdout) > 24000
        p_stdin = subprocess.run(
            [SMART_RG, "NEEDLE"],
            input="line1\nNEEDLE_PIPE\nline3\n",
            env={**os.environ, "ASCEND_BETTER_GREP_RG_BIN": RG_BIN},
            text=True,
            capture_output=True,
            check=False,
        )
        assert p_stdin.returncode == 0 and p_stdin.stdout.strip() == "NEEDLE_PIPE"

        # 6. Respect toggles: SEARCH_ZIP=0, NUL_TEXT=0, BYPASS=1
        assert run([SMART_RG, "GZ_HIT", str(logs)], extra_env={"ASCEND_BETTER_GREP_SEARCH_ZIP": "0"}).returncode == 1
        assert run([SMART_RG, "NUL_RING_HIT", str(logs)], extra_env={"ASCEND_BETTER_GREP_NUL_TEXT": "0"}).returncode == 1
        assert run([SMART_RG, "GZ_HIT", str(logs)], extra_env={"ASCEND_BETTER_GREP_BYPASS": "1"}).returncode == 1

        return 12


def test_redteam_regressions() -> int:
    """Regressions for all CRITICAL/HIGH findings from the 4-agent red-team audit."""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)

        # R1. Random binary (.bin/.npy/PE) MUST NOT be misclassified as NUL-padded text
        bin_dir = root / "bins"
        bin_dir.mkdir()
        (bin_dir / "rand.bin").write_bytes(os.urandom(32768) + b"\x00ERROR_IN_RAND\x00" + os.urandom(32768))
        (bin_dir / "weights.npy").write_bytes(b"\x93NUMPY\x01\x00ERROR_IN_NPY\x00" + b"A" * 200)
        assert run([SMART_GREP, "-rn", "ERROR_IN_", str(bin_dir)]).returncode == 1
        assert run([SMART_RG, "-n", "ERROR_IN_", str(bin_dir)]).returncode == 1

        # R2. NUL glob metacharacters (`log[1.txt`, `log[1].txt`) & sibling basename (`app.log` vs `sub/app.log`)
        # MUST NOT crash or drop normal ASCII files or duplicate hits!
        col_dir = root / "collide"
        (col_dir / "sub").mkdir(parents=True)
        (col_dir / "app.log").write_bytes(b"ok\n\x00\x00COLLIDE_ROOT_NUL\n")
        (col_dir / "sub" / "app.log").write_text("COLLIDE_SUB_ASCII\n")
        (col_dir / "log[1.txt").write_bytes(b"ok\n\x00\x00COLLIDE_UNCLOSED_BRACKET\n")
        (col_dir / "log[1].txt").write_bytes(b"ok\n\x00\x00COLLIDE_BRACKET_NUL\n")
        (col_dir / "log1.txt").write_text("COLLIDE_LOG1_ASCII\n")
        for tool, args in [(SMART_GREP, ["-rn", "COLLIDE_", str(col_dir)]), (SMART_RG, ["-n", "COLLIDE_", str(col_dir)])]:
            p = run([tool, *args])
            assert p.returncode == 0, f"{tool} crashed: {p.stderr}"
            for tok in ("COLLIDE_ROOT_NUL", "COLLIDE_SUB_ASCII", "COLLIDE_UNCLOSED_BRACKET", "COLLIDE_BRACKET_NUL", "COLLIDE_LOG1_ASCII"):
                assert p.stdout.count(tok) == 1, f"{tool} expected 1 hit for {tok}, got:\n{p.stdout}"

        # R3. Mixed explicit non-recursive targets (ELF + SQLite + NUL log) MUST NOT force `--text` onto ELF/SQLite
        mix_dir = root / "mix"
        mix_dir.mkdir()
        (mix_dir / "fake.so").write_bytes(b"\x7fELF\x02\x01\x01\x00MIX_ELF_HIT\n")
        (mix_dir / "app.db").write_bytes(b"SQLite format 3\x00MIX_DB_HIT\n")
        (mix_dir / "kern.log").write_bytes(b"boot\n\x00\x00MIX_KERN_HIT\n")
        for tool in (SMART_GREP, SMART_RG):
            p = run([tool, "-n", "MIX_", str(mix_dir / "fake.so"), str(mix_dir / "app.db"), str(mix_dir / "kern.log")])
            assert p.returncode == 0 and "MIX_KERN_HIT" in p.stdout
            assert "MIX_ELF_HIT" not in p.stdout and "MIX_DB_HIT" not in p.stdout

        # R4. Pass-1 `rc=2` (unreadable sibling) MUST NOT drop NUL logs, AND `grep -rq` returns 0 on NUL-only match
        err_dir = root / "errdir"
        err_dir.mkdir()
        (err_dir / "kern.log").write_bytes(b"boot\n\x00\x00ERRDIR_NUL_HIT\n")
        unr = err_dir / "secret.txt"
        unr.write_text("x\n")
        unr.chmod(0)
        try:
            if os.geteuid() != 0:
                p_g = run([SMART_GREP, "-rn", "ERRDIR_NUL_HIT", str(err_dir)])
                assert "ERRDIR_NUL_HIT" in p_g.stdout, f"grep dropped NUL log on rc=2: {p_g.stdout!r}"
                p_r = run([SMART_RG, "-n", "ERRDIR_NUL_HIT", str(err_dir)])
                assert "ERRDIR_NUL_HIT" in p_r.stdout, f"rg dropped NUL log on rc=2: {p_r.stdout!r}"
        finally:
            unr.chmod(0o644)
        assert run([SMART_GREP, "-rq", "ERRDIR_NUL_HIT", str(err_dir)]).returncode == 0

        # R5. Ring-buffer log with >=900 leading NULs & leading >64KB NULs & middle-only NULs
        ring_dir = root / "rings"
        ring_dir.mkdir()
        (ring_dir / "lead900.log").write_bytes(b"hdr ok\n" + b"\x00" * 950 + b"ERROR: payload_after_950_nuls\n")
        (ring_dir / "lead70k.log").write_bytes(b"\x00" * 70000 + b"ERROR: payload_after_70k_nuls\n")
        (ring_dir / "mid_nul.log").write_bytes((b"A" * 70000 + b"\n") + b"\x00" * 2000 + b"ERROR: payload_after_mid_nul\n" + (b"B" * 70000 + b"\n"))
        for fname, tok in [
            ("lead900.log", "payload_after_950_nuls"),
            ("lead70k.log", "payload_after_70k_nuls"),
            ("mid_nul.log", "payload_after_mid_nul"),
        ]:
            p1 = run([SMART_GREP, "-n", tok, str(ring_dir / fname)])
            assert p1.returncode == 0 and tok in p1.stdout, f"single grep missed {fname}: {p1.stdout!r} {p1.stderr!r}"
            p2 = run([SMART_RG, "-n", tok, str(ring_dir / fname)])
            assert p2.returncode == 0 and tok in p2.stdout, f"single rg missed {fname}: {p2.stdout!r}"

        # R6. Single-file 50KB minified JSON cap + `grep -rn single.gz` + uppercase `.GZ`
        sf_dir = root / "sf"
        sf_dir.mkdir()
        minf = sf_dir / "min.json"
        minf.write_text('{"a":"' + ("x" * 25000) + '","NEEDLE":1,"b":"' + ("y" * 25000) + '"}\n')
        assert len(run([SMART_GREP, "-n", "NEEDLE", str(minf)]).stdout) < 1200
        assert len(run([SMART_GREP, "-rn", "NEEDLE", str(minf)]).stdout) < 1200
        gz_up = sf_dir / "UPPER.LOG.GZ"
        with gzip.open(gz_up, "wb") as fp:
            fp.write(b"UPPER_GZ_HIT\n")
        assert "UPPER_GZ_HIT" in run([SMART_GREP, "-rn", "UPPER_GZ_HIT", str(gz_up)]).stdout
        assert "UPPER_GZ_HIT" in run([SMART_RG, "-n", "UPPER_GZ_HIT", str(gz_up)]).stdout

        # R7. `rg -n -C 2 -c`, `--color=ansi -n -C 1`, `-C=2`, `-n -C 2 -l`, `.gitignore` + NUL, symlink self-recursion, custom ~/.rgrc
        rg_dir = root / "rg_edge"
        rg_dir.mkdir()
        (rg_dir / ".git").mkdir()
        (rg_dir / ".gitignore").write_text("ignored_nul.log\n")
        (rg_dir / "ignored_nul.log").write_bytes(b"ok\n\x00\x00GITIGNORED_SECRET\n")
        (rg_dir / "a.txt").write_text("L1\nL2\nRG_EDGE_HIT\nL4\nL5\n")
        (rg_dir / "b.txt").write_text("B1\nRG_EDGE_HIT\nB3\n")
        p_cc = run([SMART_RG, "-n", "-C", "2", "-c", "RG_EDGE_HIT", str(rg_dir)])
        assert p_cc.returncode == 0 and "a.txt:1" in p_cc.stdout and "b.txt:1" in p_cc.stdout
        p_ansi = run([SMART_RG, "--color=ansi", "-n", "-C", "1", "RG_EDGE_HIT", str(rg_dir)])
        assert p_ansi.returncode == 0 and "RG_EDGE_HIT" in p_ansi.stdout
        p_cl = run([SMART_RG, "-n", "-C", "2", "-l", "RG_EDGE_HIT", str(rg_dir)])
        assert p_cl.returncode == 0 and "--" not in p_cl.stdout.splitlines()
        p_ceq = run([SMART_RG, "-n", "-C=1", "RG_EDGE_HIT", str(rg_dir)])
        assert p_ceq.returncode == 0 and "a.txt-2-L2" in p_ceq.stdout
        assert run([SMART_RG, "GITIGNORED_SECRET", str(rg_dir)]).returncode == 1

        # Symlinked `bin/rg` self-recursion guard (must reject symlinked self and fall through to real `rg` on PATH, or exit 127 cleanly!)
        sym_dir = root / "symbin"
        sym_dir.mkdir()
        os.symlink(SMART_RG, sym_dir / "rg")
        p_sym = run(
            [str(sym_dir / "rg"), "--version"],
            extra_env={
                "ASCEND_BETTER_GREP_RG_BIN": str(sym_dir / "rg"),
                "PATH": f"{sym_dir}{os.pathsep}{os.path.dirname(RG_BIN)}{os.pathsep}{os.environ.get('PATH', '')}",
            },
        )
        assert p_sym.returncode == 0 and "ripgrep" in p_sym.stdout, f"symlink rg failed: {p_sym.returncode} {p_sym.stdout!r} {p_sym.stderr!r}"
        p_sym_missing = run(
            [str(sym_dir / "rg"), "--version"],
            extra_env={"ASCEND_BETTER_GREP_RG_BIN": str(sym_dir / "rg"), "PATH": f"{sym_dir}{os.pathsep}/usr/bin:/bin"},
        )
        assert p_sym_missing.returncode in (0, 127), f"symlink rg recursed: {p_sym_missing.returncode}"

        # Custom user ~/.rgrc passthrough (must not wipe out `--json` in user config!)
        user_rgrc = root / "my.rgrc"
        user_rgrc.write_text("--json\n")
        p_urc = run([SMART_RG, "RG_EDGE_HIT", str(rg_dir)], extra_env={"RIPGREP_CONFIG_PATH": str(user_rgrc)})
        assert p_urc.returncode == 0 and '"type":"match"' in p_urc.stdout

        # Managed `bin/ripgreprc` must NOT hide `.tar.gz` from `rg --files`
        rgrc = str(Path(SMART_GREP).parent / "ripgreprc")
        with tarfile.open(rg_dir / "keep.tar.gz", "w:gz") as tf:
            ti = tarfile.TarInfo("x.txt")
            ti.size = 1
            tf.addfile(ti, io.BytesIO(b"x"))
        p_files = run([SMART_RG, "--files", str(rg_dir)], extra_env={"RIPGREP_CONFIG_PATH": rgrc})
        assert "keep.tar.gz" in p_files.stdout

        # R8. GNU grep differential fixes: BRE `^\?`, `[a&&b]`, `foo\`, `-I` on NUL file, `--exclude` on NUL file
        gnu_dir = root / "gnu_edge"
        gnu_dir.mkdir()
        (gnu_dir / "t.txt").write_text("?start\nhello start\na\nb\n&\nfoo\\\n")
        (gnu_dir / "skip.log").write_bytes(b"ok\n\x00\x00SKIP_ME_NUL\n")
        assert run([SMART_GREP, "-rn", r"^\?start", str(gnu_dir)]).stdout == run([GNU_GREP, "-rn", r"^\?start", str(gnu_dir)]).stdout
        assert run([SMART_GREP, "-rn", "[a&&b]", str(gnu_dir)]).returncode == 0
        assert run([SMART_GREP, "-rn", "foo\\", str(gnu_dir)]).returncode == 2
        assert run([SMART_GREP, "-rnI", "SKIP_ME_NUL", str(gnu_dir)]).returncode == 1
        assert run([SMART_GREP, "-rn", "--exclude=*.log", "SKIP_ME_NUL", str(gnu_dir)]).returncode == 1

        # R9. UTF-8 byte-boundary truncation on NUL Chinese log, relative-to-search-root bucketing, and `--dsh-tool-grep-json`
        import json

        r9_dir = root / "case1218"
        (r9_dir / "rank0").mkdir(parents=True)
        (r9_dir / "rank1").mkdir(parents=True)
        # Multi-byte Chinese line after NULs (>800 UTF-8 bytes) must truncate cleanly at UTF-8 char boundary with zero U+FFFD!
        zh_line = ("日志错误" * 120) + "ZH_NUL_TAIL"
        (r9_dir / "zh_nul.log").write_bytes(b"hdr\n" + b"\x00" * 50 + zh_line.encode("utf-8") + b"\n")
        p_zh = run([SMART_GREP, "-n", "日志错误", str(r9_dir / "zh_nul.log")])
        assert p_zh.returncode == 0 and "\ufffd" not in p_zh.stdout and "omitted end of long line" in p_zh.stdout
        prefix_part = p_zh.stdout.split(" [... omitted", 1)[0]
        assert len(prefix_part.encode("utf-8")) <= 810, f"UTF-8 byte cap exceeded: {len(prefix_part.encode('utf-8'))}"

        # Arbitrary absolute directory stratification (`case1218/rank0` vs `case1218/rank1` vs `case1218/summary.log`)
        (r9_dir / "rank0" / "a.log").write_text("\n".join(f"R9_STRAT_TOK line {i}" for i in range(40)) + "\n")
        (r9_dir / "rank1" / "b.log").write_text("R9_STRAT_TOK rank1 hit\n")
        (r9_dir / "summary.log").write_text("R9_STRAT_TOK summary hit\n")
        p_r9s = run([SMART_GREP, "-rn", "R9_STRAT_TOK", str(r9_dir)])
        assert p_r9s.returncode == 0
        top6 = p_r9s.stdout.splitlines()[:6]
        assert any("rank0/a.log" in l for l in top6) and any("rank1/b.log" in l for l in top6) and any("summary.log" in l for l in top6), top6

        # `--dsh-tool-grep-json` backend: respects `.gitignore`, searches `.gz`/`.bz2`/`.xz`/`.GZ` + NUL, excludes `.tar.gz`/ELF
        tg_dir = root / "tool_grep_dir"
        tg_dir.mkdir()
        (tg_dir / ".git").mkdir()
        (tg_dir / ".gitignore").write_text("ignored.log\n")
        (tg_dir / "ignored.log").write_bytes(b"ok\n\x00\x00TG_IGNORED_NUL\n")
        (tg_dir / "plain.txt").write_text("TG_HIT plain line\n")
        (tg_dir / "ring.log").write_bytes(b"boot\n" + b"\x00" * 900 + b"TG_HIT nul line\n")
        with gzip.open(tg_dir / "rot.log.1.gz", "wb") as fp:
            fp.write(b"TG_HIT gz line\n")
        with gzip.open(tg_dir / "UPPER.LOG.GZ", "wb") as fp:
            fp.write(b"TG_HIT upper gz line\n")
        with bz2.open(tg_dir / "rot.log.2.bz2", "wb") as fp:
            fp.write(b"TG_HIT bz2 line\n")
        with lzma.open(tg_dir / "rot.log.3.xz", "wb") as fp:
            fp.write(b"TG_HIT xz line\n")
        with tarfile.open(tg_dir / "bundle.tar.gz", "w:gz") as tf:
            ti = tarfile.TarInfo("inner.log")
            ti.size = 16
            tf.addfile(ti, io.BytesIO(b"TG_HIT tar skip\n"))
        (tg_dir / "bin.dat").write_bytes(b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 32 + b"TG_HIT elf skip\n")
        p_tg = run([SMART_GREP, "--dsh-tool-grep-json", "--pattern=TG_HIT|TG_IGNORED_NUL", f"--path={tg_dir}"])
        assert p_tg.returncode == 0, p_tg.stderr
        tg_payload = json.loads(p_tg.stdout)
        assert tg_payload["exitCode"] == 0, tg_payload
        lines_joined = "\n".join(m["line"] for m in tg_payload["matches"])
        for want in ("plain line", "nul line", "gz line", "upper gz line", "bz2 line", "xz line"):
            assert want in lines_joined, f"--dsh-tool-grep-json missed {want}: {tg_payload}"
        for forbid in ("TG_IGNORED_NUL", "tar skip", "elf skip"):
            assert forbid not in lines_joined, f"--dsh-tool-grep-json leaked {forbid}: {tg_payload}"

        return 35


def main() -> int:
    c1 = test_gnu_bre_ere_fixed_differential()
    c2 = test_compressed_and_nul_logs_and_toggles()
    c3 = test_stratification_and_max_columns_toggles()
    c4 = test_stealth_better_rg_parity_and_enhancements()
    c5 = test_redteam_regressions()
    print(f"PASS test_grep_cli.py: {c1 + c2 + c3 + c4 + c5} assertions/cases passed (rg={RG_BIN})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
