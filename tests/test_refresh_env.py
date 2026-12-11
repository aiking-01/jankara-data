"""refresh.yml の「Test parsers」と同じ環境で、同じ試験の組が通ること。

refresh.yml は、巡回の締め切り（CRAWL_DEADLINE＝始まってから 80 分後の本物の時刻）を置いてから試験を流す。
data-safety.yml と手元の試験にはこの変数が無いので、変数に左右される試験は、定期実行でだけ落ちて巡回と公開を止める
（2026-12-11: 時計を何日も進める 403 の待ちの試験 4 件が「締め切りを過ぎた」になって落ち、その日の更新が止まった）。
ここで同じ環境を作って流し、push の前と data-safety.yml で先に見つける。流す中身は refresh.yml の段からそのまま取る。
"""
import os
import subprocess
import sys
import textwrap
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INNER = "JANKARA_REFRESH_ENV_INNER"
HEAD = "python - <<'EOF'"


def refresh_test_script() -> str:
    """refresh.yml の「Test parsers」の段が python に渡している中身（CI には PyYAML が無いので、文字として取り出す）。"""
    lines = (ROOT / ".github" / "workflows" / "refresh.yml").read_text(encoding="utf-8").splitlines()
    starts = [i for i, line in enumerate(lines) if line.strip() == "- name: Test parsers"]
    assert len(starts) == 1, "refresh.yml に「Test parsers」の段が 1 つだけあること"
    rest = lines[starts[0] + 1:]
    ends = [i for i, line in enumerate(rest) if line.lstrip().startswith("- name:")]
    step = rest[:ends[0]] if ends else rest
    heads = [i for i, line in enumerate(step) if line.strip() == HEAD]
    assert len(heads) == 1, "Test parsers の段の形が変わりました（この試験を合わせる）"
    body = step[heads[0] + 1:]
    tails = [i for i, line in enumerate(body) if line.strip() == "EOF"]
    assert tails, "Test parsers の段の形が変わりました（この試験を合わせる）"
    return textwrap.dedent(chr(10).join(body[:tails[0]])) + chr(10)


class RefreshEnvironmentTests(unittest.TestCase):
    def test_the_script_is_the_one_that_selects_the_parser_tests(self):
        script = refresh_test_script()
        self.assertIn('glob("test_*.py")', script)
        self.assertIn("sys.exit(0 if result.wasSuccessful() else 1)", script)

    # 定期実行の中（もう CRAWL_DEADLINE がある）と、この試験が起こした内側の実行では流さない（そこでは外側がその確かめになる）
    @unittest.skipIf(os.environ.get("CRAWL_DEADLINE") or os.environ.get(INNER), "refresh の環境の中、または内側の実行")
    def test_parser_tests_pass_with_a_crawl_deadline(self):
        script = refresh_test_script()
        for crawl_all in ("", "1"):  # 定期実行（空）と、手で「全店」を選んだ実行（1）
            with self.subTest(CRAWL_ALL=crawl_all):
                env = dict(os.environ, CRAWL_DEADLINE=str(int(time.time()) + 80 * 60), CRAWL_ALL=crawl_all,
                           JANKARA_TESTING="1", PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
                env[INNER] = "1"
                done = subprocess.run([sys.executable, "-"], input=script, cwd=ROOT, env=env, capture_output=True,
                                      text=True, encoding="utf-8", errors="replace", timeout=900)
                tail = "\n".join((done.stderr or "").splitlines()[-40:])
                self.assertEqual(done.returncode, 0, f"refresh.yml と同じ環境で試験が落ちました:\n{tail}")


if __name__ == "__main__":
    unittest.main()
