"""人の手なしで続くための守りの試験: 巡回の錠の、遅れて始まった実行と main 以外の実行（scripts/crawl_lock.py）。通信はしない。

錠そのもの（同時・壊れた錠・6 時間）は tests/test_workflow_ci.py の CrawlLockTests が確かめる。
"""
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import crawl_lock  # noqa: E402

HOUR = 3600


class LockCase(unittest.TestCase):
    NOW = 1_800_000_000
    ME = {"run_id": "111", "run_attempt": "1", "event": "schedule", "workflow": "Refresh shop data"}
    NEXT = {**ME, "run_id": "222"}

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.origin = self.tmp / "origin.git"
        self.work = self.tmp / "work"
        self.git(self.tmp, "init", "--quiet", "--bare", str(self.origin))
        self.git(self.tmp, "init", "--quiet", str(self.work))
        self.git(self.work, "remote", "add", "origin", str(self.origin))

    def git(self, cwd, *args):
        return subprocess.run(["git", *args], cwd=cwd, check=True,
                              capture_output=True, text=True, encoding="utf-8").stdout

    def locks(self):
        return self.git(self.origin, "for-each-ref", "refs/heads/crawl-lock")

    def acquire(self, now, identity=None):
        return crawl_lock.acquire(self.work, "origin", "refresh", now, identity or self.ME)[0]

    def confirm(self, now, identity=None):
        return crawl_lock.confirm(self.work, "origin", "refresh", now, identity or self.ME)

    def command(self, *args, **environ):
        output = self.tmp / "output"
        env = {**os.environ, "GITHUB_OUTPUT": str(output), "GITHUB_RUN_ID": "9", "GITHUB_RUN_ATTEMPT": "1",
               "PYTHONIOENCODING": "utf-8"}
        env.pop("GITHUB_REF", None)
        env.update(environ)
        done = subprocess.run([sys.executable, "-I", str(ROOT / "scripts" / "crawl_lock.py"), *args], cwd=self.work,
                              env=env, capture_output=True, text=True, encoding="utf-8")
        written = output.read_text(encoding="utf-8") if output.exists() else ""
        output.unlink(missing_ok=True)
        return done, written


class LateStartTests(LockCase):
    """錠を取ってから長く待たされた巡回は、次の巡回と続いてしまうので始めない"""

    def test_a_job_that_waited_for_hours_does_not_crawl(self):
        self.assertTrue(self.acquire(self.NOW))
        for late in (crawl_lock.START_LIMIT + 1, HOUR, 6 * HOUR - 1):
            with self.subTest(late=late), self.assertRaisesRegex(crawl_lock.LockError, "分たって始まりました"):
                self.confirm(self.NOW + late)

    def test_a_late_job_and_the_next_run_do_not_crawl_one_after_the_other(self):
        self.assertTrue(self.acquire(self.NOW))
        with self.assertRaises(crawl_lock.LockError):
            self.confirm(self.NOW + 6 * HOUR - 60)
        later = 6 * HOUR + crawl_lock.START_MARGIN
        self.assertTrue(self.acquire(self.NOW + later, self.NEXT))
        self.confirm(self.NOW + later + 30, self.NEXT)

    def test_the_crawls_stay_six_hours_apart_even_after_the_latest_allowed_start(self):
        # 前の回が上限いっぱい（15 分）遅れて始まり、次の回が、錠を取れるいちばん早い時刻に始まる。機械の時計は 5 分ずれている
        self.assertTrue(self.acquire(self.NOW))
        latest = self.NOW + crawl_lock.START_LIMIT
        self.confirm(latest)
        for early in (6 * HOUR, 6 * HOUR + crawl_lock.START_LIMIT, 6 * HOUR + crawl_lock.START_MARGIN - 1):
            with self.subTest(early=early):
                self.assertFalse(self.acquire(self.NOW + early, self.NEXT))
        first = self.NOW + 6 * HOUR + crawl_lock.START_MARGIN
        self.assertTrue(self.acquire(first, self.NEXT))
        self.confirm(first, self.NEXT)
        self.assertGreaterEqual(first - latest - crawl_lock.CLOCK_SKEW, 6 * HOUR + 30 * 60)

    def test_a_daily_run_is_never_refused_by_the_margin(self):
        # 毎日の定期実行（24 時間ごと）は、始まりが何時間かずれても断られない
        self.assertLessEqual(6 * HOUR + crawl_lock.START_MARGIN, 8 * HOUR)

    def test_a_job_within_the_limit_still_crawls(self):
        self.assertTrue(self.acquire(self.NOW))
        for late in (-crawl_lock.CLOCK_SKEW, 0, 30, crawl_lock.START_LIMIT):  # 機械どうしの時計の小さなずれは許す
            with self.subTest(late=late):
                self.assertIn("この実行", self.confirm(self.NOW + late))

    def test_the_limit_is_short_and_cannot_be_changed_from_outside(self):
        self.assertLessEqual(crawl_lock.START_LIMIT, 15 * 60)
        self.assertEqual(crawl_lock.MIN_INTERVAL, 6 * HOUR)
        source = (ROOT / "scripts" / "crawl_lock.py").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"^START_LIMIT\s*=", source, re.M)), 1)
        self.assertNotRegex(source, r"environ[^\n]*(LIMIT|INTERVAL|MARGIN|SPREAD)")

    def test_the_command_fails_for_a_late_job(self):
        self.assertTrue(self.acquire(int(time.time()) - 2 * HOUR, {**self.ME, "run_id": "9"}))
        done, written = self.command("confirm", "refresh", GITHUB_REF="refs/heads/main")
        self.assertEqual((done.returncode, written), (1, ""), done.stdout + done.stderr)
        self.assertIn("::error::", done.stdout)
        self.assertNotIn("Traceback", done.stderr)


class OtherBranchTests(LockCase):
    """main 以外から動かした実行は巡回しない（push_data.sh がそのブランチのコミットごと main に push するため）"""

    def test_a_run_from_another_branch_takes_no_lock(self):
        for ref in ("refs/heads/feature", "refs/tags/v1", "refs/pull/5/merge", "main", "refs/heads/main2", "refs/heads/x/main"):
            for name in crawl_lock.NAMES:
                with self.subTest(ref=ref, name=name):
                    done, written = self.command("acquire", name, GITHUB_REF=ref)
                    self.assertEqual((done.returncode, written), (0, "crawl=no\n"), done.stdout + done.stderr)
                    self.assertIn("::warning::", done.stdout)
        self.assertEqual(self.locks(), "", "断った実行は、main の巡回を待たせない")

    def test_main_still_crawls(self):
        done, written = self.command("acquire", "refresh", GITHUB_REF="refs/heads/main")
        self.assertEqual((done.returncode, written), (0, "crawl=yes\n"), done.stdout + done.stderr)
        self.assertEqual(self.command("confirm", "refresh", GITHUB_REF="refs/heads/main")[0].returncode, 0)

    def test_another_branch_does_not_hide_a_broken_lock(self):
        # 錠を読まずに成功すると、round1-b30.yml が「錠が読めるようになりました」と書いて issue を閉じてしまう
        for body in ("broken", "{}", '{"started_at": 99999999999}'):
            blob = crawl_lock.git(self.origin, "hash-object", "-w", "--stdin", stdin=body).stdout.strip()
            tree = crawl_lock.git(self.origin, "mktree", stdin=f"100644 blob {blob}\tlock.json\n").stdout.strip()
            commit = self.git(self.origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-m", "x").strip()
            self.git(self.origin, "update-ref", "refs/heads/crawl-lock/round1", commit)
            for ref in ("refs/heads/feature", "refs/heads/main"):
                with self.subTest(body=body, ref=ref):
                    done, written = self.command("acquire", "round1", GITHUB_REF=ref)
                    self.assertEqual((done.returncode, written), (1, ""), done.stdout + done.stderr)
                    self.assertIn("::error::", done.stdout)
        self.assertEqual(self.command("acquire", "refresh", GITHUB_REF="refs/heads/feature")[1], "crawl=no\n")


if __name__ == "__main__":
    unittest.main()
