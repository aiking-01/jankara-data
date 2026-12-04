"""GitHub Actions のワークフロー（.github/workflows）の安全と通知の決まりを確かめる。通信はしない。

- SEC-01: push しないジョブは読むだけの権限で、checkout に token を残さない。llama.cpp は照合してから展開する
- SEC-02: pip の部品は requirements*.txt から入れ、版を == で固定する
- SEC-04: 通知の段は、手順の出力を run: の中に ${{ }} で展開せず、env で渡す
- AUTO-03: v3 の知らせ（partial・failed・skipped）は v2 とは別の issue に書き、実行を失敗にしない
- AUTO-04: 試験の出力の ::error:: を本物の注記にしない
"""
from __future__ import annotations

import hashlib
import io
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

try:
    import yaml
except ImportError:  # refresh.yml の Test parsers には PyYAML が無い。形の試験はそこでは飛ばす
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
BASH = shutil.which("bash")
# main に push するジョブ（scripts/push_data.sh が checkout の残した GITHUB_TOKEN で push する）
PUSH_JOBS = {("ocr.yml", "publish"), ("refresh.yml", "update"), ("round1-b30.yml", "update"),
             ("banban-ocr.yml", "extract-and-publish")}
# push しないが checkout の token を残すジョブ（読むだけの token。git fetch origin main を使う）
KEEPS_READ_TOKEN = {("data-safety.yml", "validate")}


def workflow_text(name: str) -> str:
    return (WORKFLOWS / name).read_text(encoding="utf-8")


def step_script(workflow: str, step: str) -> str:
    """ワークフローの手順の run: | の中身（字下げを外したもの）。"""
    block = workflow_text(workflow).split(f"name: {step}\n", 1)[1].split("        run: |\n", 1)[1]
    lines = []
    for line in block.splitlines():
        if line.strip() and not line.startswith("          "):
            break
        lines.append(line[10:])
    return "\n".join(lines) + "\n"


def step_block(workflow: str, step: str) -> str:
    """手順の定義の全体（次の手順の前まで）。"""
    return workflow_text(workflow).split(f"- name: {step}\n", 1)[1].split("\n      - ", 1)[0]


def effective_permissions(document: dict, job: dict) -> dict:
    permissions = job.get("permissions", document.get("permissions"))
    if permissions is None:
        return {"contents": "write"}  # 書かなければ既定の権限（リポジトリの設定による）。ここでは書き込めるとみなす
    if isinstance(permissions, str):
        return {"contents": permissions}
    return permissions


@unittest.skipUnless(yaml, "PyYAML が要ります")
class PermissionTests(unittest.TestCase):
    def documents(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            yield path.name, yaml.safe_load(path.read_text(encoding="utf-8"))

    def test_only_push_jobs_can_write_contents(self):
        for name, document in self.documents():
            for job_name, job in document["jobs"].items():
                with self.subTest(workflow=name, job=job_name):
                    writes = effective_permissions(document, job).get("contents") == "write"
                    self.assertEqual(writes, (name, job_name) in PUSH_JOBS)

    def test_jobs_that_do_not_push_leave_no_token_in_git_config(self):
        for name, document in self.documents():
            for job_name, job in document["jobs"].items():
                if (name, job_name) in PUSH_JOBS | KEEPS_READ_TOKEN:
                    continue
                for step in job["steps"]:
                    if str(step.get("uses", "")).startswith("actions/checkout@"):
                        with self.subTest(workflow=name, job=job_name):
                            self.assertIs((step.get("with") or {}).get("persist-credentials"), False)

    def test_ocr_jobs_get_only_what_they_need(self):
        document = yaml.safe_load(workflow_text("ocr.yml"))
        self.assertEqual(document["permissions"], {"contents": "read"})
        jobs = document["jobs"]
        self.assertEqual(jobs["plan"]["permissions"], {"contents": "read"})
        self.assertEqual(jobs["read"]["permissions"], {"contents": "read"})
        self.assertEqual(jobs["publish"]["permissions"], {"contents": "write"})
        self.assertEqual(jobs["monitor"]["permissions"], {"contents": "read", "issues": "write"})
        # publish の checkout は push に token を使うので残す
        checkout = next(step for step in jobs["publish"]["steps"] if str(step.get("uses", "")).startswith("actions/checkout@"))
        self.assertNotIn("persist-credentials", checkout.get("with") or {})

    def test_secrets_are_only_read_through_the_secrets_context(self):
        for name in ("refresh.yml", "ocr.yml", "round1-b30.yml", "proxy-probe.yml"):
            text = workflow_text(name)
            for secret in ("PROXY_ENDPOINT", "PROXY_TOKEN", "PROXY_USERNAME"):
                with self.subTest(workflow=name, secret=secret):
                    self.assertIn(f"{secret}: ${{{{ secrets.{secret} }}}}", text)


@unittest.skipUnless(yaml, "PyYAML が要ります")
class LlamaTests(unittest.TestCase):
    def setUp(self):
        self.document = yaml.safe_load(workflow_text("ocr.yml"))
        self.steps = self.document["jobs"]["read"]["steps"]
        self.names = [step.get("name", step.get("uses")) for step in self.steps]

    def test_hash_file_names_the_archive_of_the_current_tag(self):
        tag = self.document["env"]["LLAMA_TAG"]
        lines = [line.split() for line in (ROOT / "ocr" / "llama.sha256").read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual(len(lines), 1)
        digest, path = lines[0]
        self.assertRegex(digest, r"^[0-9a-f]{64}$")
        self.assertEqual(path, f"llama-dist/llama-{tag}-bin-ubuntu-x64.tar.gz")

    def test_archive_is_cached_unpacked_and_checked_every_run(self):
        cache = next(step for step in self.steps if step.get("id") == "llama-cache")
        self.assertEqual(cache["with"]["path"], "llama-dist")
        self.assertIn("hashFiles('ocr/llama.sha256')", cache["with"]["key"])
        self.assertIn("${{ env.LLAMA_TAG }}", cache["with"]["key"])
        check = next(step for step in self.steps if "sha256sum -c ocr/llama.sha256" in step.get("run", ""))
        self.assertNotIn("if", check, "キャッシュから戻した回も照合する")
        run = check["run"]
        self.assertLess(run.index("sha256sum -c ocr/llama.sha256"), run.index("tar -xzf"))
        self.assertIn("sha256sum -c ocr/models.sha256", run)
        # 前の版のキャッシュにある、照合していない実行ファイル（models/llama）は消して使わない
        self.assertIn("rm -rf models/llama", run)
        start = next(step for step in self.steps if step.get("name") == "Start OCR server")
        self.assertIn("find llama -name llama-server", start["run"])
        self.assertNotIn("models/llama", start["run"])
        self.assertLess(self.steps.index(check), self.steps.index(start))
        # 展開した実行ファイルは models（モデルのキャッシュ）に入れない。モデルのキャッシュには tar.gz も入れない
        model_cache = next(step for step in self.steps if step.get("id") == "cache")
        self.assertEqual(model_cache["with"]["path"], "models")
        download = next(step for step in self.steps if step.get("name") == "Download model")
        self.assertNotIn("llama", download["run"])


@unittest.skipUnless(BASH, "bash が要ります")
class LlamaCheckRunTests(unittest.TestCase):
    """照合して展開する段を、偽の tar.gz と偽の照合ファイルで動かす"""

    def run_step(self, tamper: bool):
        script = step_script("ocr.yml", "Check model and llama.cpp hashes, then unpack llama.cpp")
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp)
            (work / "ocr").mkdir()
            (work / "models").mkdir()
            (work / "llama-dist").mkdir()
            models = []
            for name in ("model.gguf", "mmproj.gguf"):
                data = f"fake {name}".encode()
                (work / "models" / name).write_bytes(data)
                models.append(f"{hashlib.sha256(data).hexdigest()}  models/{name}\n")
            (work / "ocr" / "models.sha256").write_text("".join(models), encoding="utf-8", newline="\n")
            # 前の版のキャッシュの形（models/llama に展開済み）
            (work / "models" / "llama").mkdir()
            (work / "models" / "llama" / "llama-server").write_text("old", encoding="utf-8")
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
                payload = b"#!/bin/sh\necho fake\n"
                info = tarfile.TarInfo("build/bin/llama-server")
                info.size = len(payload)
                archive.addfile(info, io.BytesIO(payload))
            archive_bytes = buffer.getvalue()
            path = "llama-dist/llama-b0-bin-ubuntu-x64.tar.gz"
            (work / path).write_bytes(archive_bytes + (b"x" if tamper else b""))
            (work / "ocr" / "llama.sha256").write_text(f"{hashlib.sha256(archive_bytes).hexdigest()}  {path}\n",
                                                       encoding="utf-8", newline="\n")
            proc = subprocess.run([BASH, "-e", "-c", script], cwd=work, env={**os.environ, "LLAMA_TAG": "b0"},
                                  capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
            unpacked = sorted(str(p.relative_to(work).as_posix()) for p in (work / "llama").rglob("*")) \
                if (work / "llama").exists() else None
            return proc, unpacked, (work / "models" / "llama").exists()

    def test_matching_archive_is_unpacked(self):
        proc, unpacked, old_left = self.run_step(tamper=False)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("llama/bin/llama-server", unpacked)
        self.assertFalse(old_left)

    def test_archive_that_does_not_match_stops_before_unpacking(self):
        proc, unpacked, _ = self.run_step(tamper=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("FAILED", proc.stdout + proc.stderr)
        self.assertIsNone(unpacked)


class PinnedPackagesTests(unittest.TestCase):
    def test_workflows_install_python_packages_only_from_requirement_files(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for line in path.read_text(encoding="utf-8").splitlines():
                if "pip install" not in line:
                    continue
                with self.subTest(workflow=path.name, line=line.strip()):
                    words = line.split("pip install", 1)[1].split()
                    files = [words[i + 1] for i, word in enumerate(words) if word == "-r"]
                    self.assertTrue(files)
                    self.assertTrue(all(re.fullmatch(r"requirements[\w-]*\.txt", name) for name in files))
                    self.assertEqual([word for word in words if word not in files and word not in ("-r", "-q")], [])

    def test_requirement_files_pin_exact_versions(self):
        for name in ("requirements.txt", "requirements-ocr.txt", "requirements-tesseract.txt"):
            for line in (ROOT / name).read_text(encoding="utf-8").splitlines():
                line = line.split("#", 1)[0].strip()
                if line:
                    with self.subTest(file=name, line=line):
                        self.assertRegex(line, r"^[A-Za-z0-9_.-]+==[0-9][0-9A-Za-z.]*$")


class NoExpressionInNotifyScriptsTests(unittest.TestCase):
    def test_notify_steps_pass_values_through_env(self):
        steps = {
            "refresh.yml": ("Notify maintainers about refresh failure or recovery", "Report v3 notices",
                            "Fail run when a step failed"),
            "ocr.yml": ("Notify maintainers about OCR failure or recovery", "Report v3 notices",
                        "Fail when OCR or delivery is unhealthy"),
        }
        for workflow, names in steps.items():
            for name in names:
                with self.subTest(workflow=workflow, step=name):
                    block = step_block(workflow, name)
                    run = block.split("run: |\n", 1)[1]
                    self.assertNotIn("${{", run)

    def test_runs_fail_only_for_v2_problems(self):
        for workflow, name in (("refresh.yml", "Fail run when a step failed"), ("ocr.yml", "Fail when OCR or delivery is unhealthy")):
            condition = next(line for line in step_block(workflow, name).splitlines() if line.strip().startswith("if:"))
            with self.subTest(workflow=workflow):
                self.assertNotIn("outputs.v3", condition)
                self.assertIn("steps.notification.outcome == 'failure'", condition)
                self.assertIn("steps.v3notice.outcome == 'failure'", condition)

    def test_test_output_cannot_make_annotations(self):
        script = step_script("refresh.yml", "Test parsers")
        self.assertIn('echo "::stop-commands::${stop_token}"', script)
        self.assertIn("trap 'echo \"::${stop_token}::\"' EXIT", script)
        self.assertLess(script.index("stop-commands"), script.index("python - <<'EOF'"))
        for name in ("Python regression tests", "Check converter amounts and OCR", "v3 fixed-data tests (without real data)"):
            with self.subTest(step=name):
                self.assertIn("::stop-commands::", step_block("data-safety.yml", name))


@unittest.skipUnless(BASH, "bash が要ります")
class V3NoticeRunTests(unittest.TestCase):
    """v3 の知らせの段と v2 の通知の段を、偽の gh で動かす"""

    TITLES = {"refresh.yml": "[Data CI] v3 notice", "ocr.yml": "[Data CI] v3 notice (OCR)"}

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        fake = self.temp / "bin"
        fake.mkdir()
        self.log = self.temp / "gh.log"
        self.list_file = self.temp / "list.txt"
        self.view_file = self.temp / "view.txt"
        # issue list と issue view は、試験が置いたファイルの中身を返す（--jq を通した後の形）
        (fake / "gh").write_text(
            "#!/usr/bin/env bash\n"
            f'printf "%s\\n" "$*" >> "{self.log.as_posix()}"\n'
            f'if [[ "$1 $2" == "issue list" && -f "{self.list_file.as_posix()}" ]]; then cat "{self.list_file.as_posix()}"; fi\n'
            f'if [[ "$1 $2" == "issue view" && -f "{self.view_file.as_posix()}" ]]; then cat "{self.view_file.as_posix()}"; fi\n',
            encoding="utf-8", newline="\n")
        (fake / "gh").chmod(0o755)
        self.path = f"{fake}{os.pathsep}{os.environ['PATH']}"

    def run_script(self, script: str, **env) -> tuple[subprocess.CompletedProcess, str]:
        self.log.unlink(missing_ok=True)
        proc = subprocess.run([BASH, "-c", script], capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=60, env={**os.environ, "PATH": self.path, "GITHUB_RUN_ID": "1",
                                               "GITHUB_REPOSITORY": "o/r", **env})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return proc, self.log.read_text(encoding="utf-8") if self.log.exists() else ""

    def v3(self, workflow: str, result: str, reasons: str = "", *, open_issue: str = "", last: str | None = None):
        self.list_file.write_text(open_issue + ("\n" if open_issue else ""), encoding="utf-8", newline="\n")
        if last is None:
            self.view_file.unlink(missing_ok=True)
        else:
            self.view_file.write_text(last, encoding="utf-8", newline="\n")
        return self.run_script(step_script(workflow, "Report v3 notices"), V3_RESULT=result, V3_REASONS=reasons)

    def test_partial_goes_to_the_v3_issue_not_the_v2_issue(self):
        _, sent = self.run_script(step_script("refresh.yml", "Notify maintainers about refresh failure or recovery"),
                                  PUBLISH_OUTCOME="success", FRESHNESS_OUTCOME="success", V3_RESULT="partial",
                                  V3_REASONS="実データの試験")
        self.assertNotIn("issue create", sent)
        self.assertNotIn("issue comment", sent)
        for workflow, title in self.TITLES.items():
            with self.subTest(workflow=workflow):
                proc, sent = self.v3(workflow, "partial", "実データの試験")
                self.assertIn(f"issue create --title {title} --body", sent)
                self.assertIn("v3 の理由: 実データの試験", sent)
                self.assertIn("v3 は公開しましたが", sent)
                self.assertIn("<!-- v3-notice: partial / 実データの試験 -->", sent)
                self.assertIn("::warning::v3=partial", proc.stdout)

    def test_same_result_and_reasons_are_not_written_again(self):
        for workflow in self.TITLES:
            with self.subTest(workflow=workflow):
                previous = "v3 の公開の知らせです\r\n\r\n<!-- v3-notice: partial / 実データの試験 -->\r\n"
                proc, sent = self.v3(workflow, "partial", "実データの試験", open_issue="7", last=previous)
                self.assertIn("issue view 7", sent)
                self.assertNotIn("issue comment", sent)
                self.assertNotIn("issue create", sent)
                self.assertIn("::warning::", proc.stdout, "注記は毎回出す")
                # 理由が変わった・結果が変わったら書く
                _, sent = self.v3(workflow, "partial", "実データの試験、検査の知らせ", open_issue="7", last=previous)
                self.assertIn("issue comment 7", sent)
                proc, sent = self.v3(workflow, "failed", "実データの試験", open_issue="7", last=previous)
                self.assertIn("issue comment 7", sent)
                self.assertIn("v3 の公開に失敗", sent)
                self.assertIn("::error::v3=failed", proc.stdout)

    def test_skipped_is_written_to_the_v3_issue(self):
        _, sent = self.v3("refresh.yml", "skipped")
        self.assertIn("issue create --title [Data CI] v3 notice", sent)
        self.assertIn("v3 の段に進んでいません", sent)

    def test_ok_closes_the_v3_issue_and_empty_result_leaves_it(self):
        _, sent = self.v3("ocr.yml", "ok", open_issue="9")
        self.assertIn("issue comment 9", sent)
        self.assertIn("issue close 9 --reason completed", sent)
        _, sent = self.v3("ocr.yml", "ok")
        self.assertNotIn("issue c", sent)
        _, sent = self.v3("refresh.yml", "", open_issue="9")
        self.assertEqual(sent, "", "publish が途中で止まった回は v3 の issue に触れない")

    def test_v2_failure_still_goes_to_the_v2_issue(self):
        _, sent = self.run_script(step_script("refresh.yml", "Notify maintainers about refresh failure or recovery"),
                                  PUBLISH_OUTCOME="failure", FRESHNESS_OUTCOME="skipped", V3_RESULT="skipped")
        self.assertIn("issue create --title [Data CI] Refresh requires attention", sent)
        self.list_file.write_text("", encoding="utf-8")
        _, sent = self.run_script(step_script("ocr.yml", "Notify maintainers about OCR failure or recovery"),
                                  PLAN_RESULT="success", READ_RESULT="failure", PUBLISH_RESULT="success", SHARDS="[0]",
                                  FRESHNESS_RESULT="success", V3_RESULT="partial")
        self.assertIn("issue create --title [Data CI] OCR or delivery freshness requires attention", sent)


if __name__ == "__main__":
    unittest.main()
