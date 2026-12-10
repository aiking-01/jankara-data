"""stopped（公式サイトに止められたあとの待ちの記録。scripts/site_stop.py）が元データにあっても無くても、配信の出力が変わらないこと。

実データ（source・chains.json）の写しで v2 の build（convert.mjs）・公開（publish.py）・v3 の変換を 2 回流す重い試験なので、
巡回の関門（refresh.yml の Test parsers。test_v3_ で始まらない tests/test_*.py）には入れず、v3 の試験として別に置く。
publish.py は時刻を固定して流す（14 日の決まりが、2 回のあいだに日をまたいで変わらないように）。
実データの無い写し（毎日の v3 の関門 push_data.sh・data-safety.yml の「without real data」・future_tests.sh）では飛ばす。
実データのある所（data-safety.yml の全部の試験・手元）で流れる。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import site_stop  # noqa: E402

DAY = 86400
CHAIN_FILES = ("chain_prices.json", "maneki_prices.json", "megabig_prices.json", "joysound_prices.json", "joyjoy_prices.json",
               "cotedazur_prices.json", "utahiro_prices.json")
# publish.py を、時刻を固定して動かす（time.time だけを差し替えて、そのまま実行する）
RUN_PUBLISH = ("import runpy, sys, time; fixed = float(sys.argv[1]); time.time = lambda: fixed; sys.argv = ['scripts/publish.py']; "
               "runpy.run_path('scripts/publish.py', run_name='__main__')")


@unittest.skipUnless(shutil.which("node"), "node が無い")
@unittest.skipUnless((ROOT / "source").is_dir() and (ROOT / "chains.json").is_file(),
                     "実データ（source・chains.json）が要ります（毎日の関門の写しには無い）")
class OutputUnchangedTests(unittest.TestCase):
    """stopped があっても無くても、配信（v2 の build・publish、v3 の変換）の出力は 1 バイトも変わらない。"""

    def build(self, directory: Path, with_stop: bool, now: int) -> dict:
        shutil.copytree(ROOT / "scripts", directory / "scripts", ignore=shutil.ignore_patterns("__pycache__", "node_modules"))
        shutil.copytree(ROOT / "schema", directory / "schema")
        shutil.copytree(ROOT / "source", directory / "source")
        shutil.copy(ROOT / "chains.json", directory / "chains.json")
        if with_stop:
            record = {"at": now, "until": now + 2 * DAY, "count": 1, "status": "HTTP 403"}
            for file in CHAIN_FILES:
                path = directory / "source" / file
                if path.exists():
                    doc = json.loads(path.read_text(encoding="utf-8"))
                    text = json.dumps(site_stop.place(doc, record), ensure_ascii=False, separators=(",", ":"))
                    path.write_text(text + chr(10), encoding="utf-8", newline="")
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONPATH": str(directory / "scripts")}
        env.pop("GITHUB_ACTIONS", None)
        subprocess.run(["node", "scripts/convert.mjs"], cwd=directory, env=env, check=True, capture_output=True)
        subprocess.run([sys.executable, "-c", RUN_PUBLISH, str(now)], cwd=directory, env=env, check=True, capture_output=True)
        # v3 は、いまの元データでは必須のジャンカラが金額なしのことがあり、終了コード 2（一部だけ作った）になる。
        # 0 か 2 で、出力と知らせが同じことを見る
        v3 = subprocess.run(["node", "scripts/v3/convert_v3.mjs", "--today", "2026-12-10"], cwd=directory, env=env,
                            capture_output=True)
        self.assertIn(v3.returncode, (0, 2), v3.stderr.decode("utf-8", "replace")[-500:])
        notice = (v3.stdout + v3.stderr).replace(directory.name.encode(), b"<tmp>")  # 知らせの中の作業フォルダの名前は回ごとに違う
        out = {"v3 の終了コードと知らせ": bytes([v3.returncode]) + notice}
        for folder, pattern in (("build", "*.json"), ("build/v3", "*.jsonl"), ("dist", "*.xz"), ("dist", "manifest.json")):
            for path in sorted((directory / folder).glob(pattern)):
                out[f"{folder}/{path.name}"] = path.read_bytes()
        return out

    def test_build_and_convert_output_do_not_depend_on_stopped(self):
        now = int(time.time())
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            plain = self.build(Path(first), False, now)
            stopped = self.build(Path(second), True, now)
        self.assertTrue(any(name.startswith("build/v3/") for name in plain), sorted(plain))
        self.assertTrue(any(name.startswith("dist/") for name in plain), sorted(plain))
        self.assertEqual(sorted(plain), sorted(stopped))
        for name in plain:
            self.assertEqual(plain[name], stopped[name], name)


if __name__ == "__main__":
    unittest.main()
