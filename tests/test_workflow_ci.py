"""GitHub Actions のワークフロー（.github/workflows）の安全と通知の決まりを確かめる。通信はしない。

- SEC-01: push しないジョブは読むだけの権限で、checkout に token を残さない。llama.cpp は照合してから展開する
- SEC-02: pip の部品は requirements*.txt から入れ、版を == で固定する
- SEC-04: 通知の段は、手順の出力を run: の中に ${{ }} で展開せず、env で渡す
- AUTO-03: v3 の知らせ（partial・failed・skipped）は v2 とは別の issue に書き、実行を失敗にしない
- AUTO-04: 試験の出力の ::error:: を本物の注記にしない
- FIXWF-01: v3 の知らせは、前回の印に無い知らせが出たとき（か 7 日ごと）だけ書き足す
- FIXWF-03: 形の試験は PyYAML の無い CI でも流す（load_workflow。PyYAML がある所では結果を突き合わせる）
- FIXWF-05: この試験は refresh.yml の関門（Test parsers）には入れない（data-safety.yml が流す）
- FIXOPS-06: 隔離した店の知らせは、v2 の失敗とは別の issue に書き、実行を失敗にしない
- CRAWL-01: 公式サイトを巡回するワークフローは、錠（scripts/crawl_lock.py）で 6 時間に 1 回しか始められない
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

try:
    import yaml
except ImportError:  # CI（data-safety.yml）には PyYAML が無い。形の試験は下の load_workflow で読む（FIXWF-03）
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
sys.path.insert(0, str(ROOT / "scripts"))
import crawl_lock  # noqa: E402
BASH = shutil.which("bash")
# main に push するジョブ（scripts/push_data.sh が checkout の残した GITHUB_TOKEN で push する）と、
# 巡回の錠のブランチ（crawl-lock/<名前>）に push する gate ジョブ（scripts/crawl_lock.py。CRAWL-01）
PUSH_JOBS = {("ocr.yml", "publish"), ("refresh.yml", "update"), ("round1-b30.yml", "update"),
             ("banban-ocr.yml", "extract-and-publish"),
             ("ocr.yml", "gate"), ("refresh.yml", "gate"), ("round1-b30.yml", "gate")}
# push しないが checkout の token を残すジョブ（読むだけの token。git fetch origin main を使う）
KEEPS_READ_TOKEN = {("data-safety.yml", "validate")}


def workflow_text(name: str) -> str:
    return (WORKFLOWS / name).read_text(encoding="utf-8")


class _WorkflowYaml:
    """ワークフローの書き方に使う YAML の一部（字下げのマップと列、| と |- の文字列、引用符、[a, b]、真偽・数・null、
    注釈）だけを読む。PyYAML の無い CI でも形の試験を流すため（FIXWF-03）。PyYAML がある所では結果を突き合わせる
    （WorkflowYamlTests）。読めない書き方は ValueError にする（黙って違う形にしない）。"""

    KEY = re.compile(r"^([A-Za-z_][\w./-]*):(?:\s+(.*))?$")

    def __init__(self, text: str):
        self.lines = text.replace("\r\n", "\n").split("\n")
        self.i = 0

    @staticmethod
    def indent(line: str) -> int:
        if line.startswith("\t"):
            raise ValueError("タブの字下げは読みません")
        return len(line) - len(line.lstrip(" "))

    def skip(self) -> None:
        while self.i < len(self.lines):
            stripped = self.lines[self.i].strip()
            if stripped and not stripped.startswith("#"):
                return
            self.i += 1

    def peek(self):
        self.skip()
        return self.lines[self.i] if self.i < len(self.lines) else None

    @staticmethod
    def is_item(stripped: str) -> bool:
        return stripped == "-" or stripped.startswith("- ")

    def node(self, indent: int):
        line = self.peek()
        if line is None or self.indent(line) < indent:
            return None
        if self.is_item(line.strip()):
            return self.sequence(self.indent(line))
        return self.mapping(self.indent(line))

    def sequence(self, indent: int) -> list:
        out = []
        while (line := self.peek()) is not None and self.indent(line) == indent and self.is_item(line.strip()):
            rest = line.strip()[2:].strip() if line.strip() != "-" else ""
            if not rest:
                self.i += 1
                out.append(self.node(indent + 1))
            elif self.KEY.match(rest):
                # 「- name: x」は、字下げ indent + 2 のマップの最初の行として読む
                self.lines[self.i] = " " * (indent + 2) + rest
                out.append(self.mapping(indent + 2))
            else:
                self.i += 1
                out.append(self.scalar(rest))
        return out

    def mapping(self, indent: int) -> dict:
        out = {}
        while (line := self.peek()) is not None:
            here = self.indent(line)
            if here < indent or (here == indent and self.is_item(line.strip())):
                break
            if here > indent:
                raise ValueError(f"{self.i + 1} 行目の字下げが合いません")
            match = self.KEY.match(line.strip())
            if not match:
                raise ValueError(f"{self.i + 1} 行目を読めません: {line.strip()}")
            key, rest = match.group(1), self.strip_comment(match.group(2) or "")
            if key in out:
                raise ValueError(f"{self.i + 1} 行目の {key} が重なっています")
            self.i += 1
            if rest in ("|", "|-"):
                out[key] = self.block(indent, keep_last=rest == "|")
            elif rest.startswith(("|", ">", "&", "*", "!", "{")):
                raise ValueError(f"{self.i} 行目の書き方（{rest[:1]}）は読みません")
            elif rest:
                out[key] = self.scalar(rest)
                if (nxt := self.peek()) is not None and self.indent(nxt) > indent and not rest.startswith(("'", '"', "[")):
                    # 次の行に続く文字列（空白 1 つでつなぐ）
                    while (nxt := self.peek()) is not None and self.indent(nxt) > indent:
                        if self.KEY.match(nxt.strip()) or self.is_item(nxt.strip()):
                            raise ValueError(f"{self.i + 1} 行目の字下げが合いません")
                        out[key] = f"{out[key]} {self.strip_comment(nxt.strip())}"
                        self.i += 1
            else:
                nxt = self.peek()
                if nxt is not None and (self.indent(nxt) > indent or
                                        (self.indent(nxt) == indent and self.is_item(nxt.strip()))):
                    out[key] = self.node(self.indent(nxt))
                else:
                    out[key] = None
        return out

    def block(self, indent: int, keep_last: bool) -> str:
        lines = []
        while self.i < len(self.lines):
            line = self.lines[self.i]
            if line.strip() and self.indent(line) <= indent:
                break
            lines.append(line)
            self.i += 1
        while lines and not lines[-1].strip():
            lines.pop()
        if not lines:
            return ""
        width = min(self.indent(line) for line in lines if line.strip())
        text = "\n".join(line[width:] for line in lines)
        return text + "\n" if keep_last else text

    @staticmethod
    def strip_comment(text: str) -> str:
        if text.startswith(("'", '"')):
            return text  # 引用符の後の注釈は scalar が外す
        return re.split(r"\s+#", text, maxsplit=1)[0].strip()

    def scalar(self, text: str):
        text = text.strip()
        if text.startswith("'"):
            end = re.match(r"'((?:[^']|'')*)'\s*(?:#.*)?$", text)
            if not end:
                raise ValueError(f"引用符を読めません: {text}")
            return end.group(1).replace("''", "'")
        if text.startswith('"'):
            end = re.match(r'"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$', text)
            if not end:
                raise ValueError(f"引用符を読めません: {text}")
            return re.sub(r'\\(["\\/])', r"\1", end.group(1))
        text = self.strip_comment(text)
        if text.startswith("["):
            if not text.endswith("]"):
                raise ValueError(f"列を読めません: {text}")
            inner = text[1:-1].strip()
            return [self.scalar(part) for part in inner.split(",")] if inner else []
        if text in ("true", "True"):
            return True
        if text in ("false", "False"):
            return False
        if text in ("null", "~", ""):
            return None
        if re.fullmatch(r"-?[0-9]+", text):
            return int(text)
        return text

    def load(self) -> dict:
        document = self.node(0)
        if self.peek() is not None:
            raise ValueError(f"{self.i + 1} 行目から先を読めません")
        return document


def load_workflow(name: str) -> dict:
    return _WorkflowYaml(workflow_text(name)).load()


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


class WorkflowYamlTests(unittest.TestCase):
    @unittest.skipUnless(yaml, "突き合わせには PyYAML が要ります")
    def test_reader_matches_pyyaml_for_every_workflow(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            with self.subTest(workflow=path.name):
                expected = yaml.safe_load(path.read_text(encoding="utf-8"))
                # YAML 1.1 では on: が真偽の True になる（GitHub は "on" として読む）
                expected = {("on" if key is True else key): value for key, value in expected.items()}
                self.assertEqual(load_workflow(path.name), expected)

    def test_reader_reads_the_forms_used_in_workflows(self):
        text = ("a: 1  # 注釈\n"
                "b:\n  - x\n  - name: n\n    run: |\n      echo 1\n\n      # 中の注釈は文字\n    if: always()\n"
                "c: [p, 'q r']\n"
                "d: 'it''s'\n"
                "e: \"x # y\"\n"
                "f: |-\n  z\n"
                "g:\n- s\n"
                "h: false\n")
        self.assertEqual(_WorkflowYaml(text).load(), {
            "a": 1, "b": ["x", {"name": "n", "run": "echo 1\n\n# 中の注釈は文字\n", "if": "always()"}],
            "c": ["p", "q r"], "d": "it's", "e": "x # y", "f": "z", "g": ["s"], "h": False})

    def test_reader_refuses_forms_it_does_not_know(self):
        for text in ("a: >\n  x\n", "a: &x 1\n", "a: {b: 1}\n", "a: 1\n   b: 2\n", "a: 1\na: 2\n", "- a\nb: 1\n"):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    _WorkflowYaml(text).load()


class PermissionTests(unittest.TestCase):
    def documents(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            yield path.name, load_workflow(path.name)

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
        document = load_workflow("ocr.yml")
        self.assertEqual(document["permissions"], {"contents": "read"})
        jobs = document["jobs"]
        self.assertEqual(jobs["gate"]["permissions"], {"contents": "write"})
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


class LlamaTests(unittest.TestCase):
    def setUp(self):
        self.document = load_workflow("ocr.yml")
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
                            "Report quarantined shops", "Fail run when a step failed"),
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
                # 本当の失敗（v2 の公開・manifest の検査・v2 の失敗の通知）は実行を失敗にする
                self.assertIn("steps.notification.outcome == 'failure'", condition)
                self.assertIn("steps.freshness.outcome == 'failure'", condition)
                self.assertTrue("steps.publish.outcome == 'failure'" in condition
                                or "needs.publish.result != 'success'" in condition, condition)
                # G2-ops-05: v3 の知らせの段（gh の一時的な失敗）では失敗にしない。段は gh の失敗を ::warning:: にして成功で終える
                self.assertNotIn("v3notice", condition)
                block = step_block(workflow, "Report v3 notices")
                self.assertIn("if: always()", block)
                self.assertNotIn("continue-on-error", block)
                script = step_script(workflow, "Report v3 notices")
                self.assertIn("set -uo pipefail", script)
                self.assertNotIn("set -e", script)
                gh_lines = [line for line in script.splitlines() if line.strip().startswith("gh ")]
                self.assertEqual(len(gh_lines), 4, gh_lines)  # コメント・閉じる・作成・コメント
                self.assertTrue(all("|| give_up" in line for line in gh_lines), gh_lines)
                self.assertIn("|| give_up 'issue の一覧'", script)
                self.assertIn("|| give_up 'issue の読み込み'", script)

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
    DROP = "v3/jankara: 金額のある店が 12 店減りました（2026-12-04）"
    KEPT = "v3 kan: 前回の項目を残します（3 店）"
    STALE = "v3/rules: 規則の期限まで 5 日です"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        fake = self.temp / "bin"
        fake.mkdir()
        self.log = self.temp / "gh.log"
        self.list_file = self.temp / "list.txt"
        self.view_file = self.temp / "view.txt"
        # issue list と issue view は、試験が置いたファイルの中身を返す（--jq を通した後の形）。
        # FAKE_GH_FAIL を付けると、記録だけして失敗する
        (fake / "gh").write_text(
            "#!/usr/bin/env bash\n"
            f'printf "%s\\n" "$*" >> "{self.log.as_posix()}"\n'
            'if [[ -n "${FAKE_GH_FAIL:-}" ]]; then echo "gh: HTTP 502" >&2; exit 1; fi\n'
            f'if [[ "$1 $2" == "issue list" && -f "{self.list_file.as_posix()}" ]]; then cat "{self.list_file.as_posix()}"; fi\n'
            f'if [[ "$1 $2" == "issue view" && -f "{self.view_file.as_posix()}" ]]; then cat "{self.view_file.as_posix()}"; fi\n',
            encoding="utf-8", newline="\n")
        (fake / "gh").chmod(0o755)
        self.path = f"{fake}{os.pathsep}{os.environ['PATH']}"
        self.today = datetime.now(timezone.utc).date()

    def run_script(self, script: str, **env) -> tuple[subprocess.CompletedProcess, str]:
        self.log.unlink(missing_ok=True)
        proc = subprocess.run([BASH, "-c", script], capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=60, env={**os.environ, "PATH": self.path, "GITHUB_RUN_ID": "1",
                                               "GITHUB_REPOSITORY": "o/r", **env})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return proc, self.log.read_text(encoding="utf-8") if self.log.exists() else ""

    def issue(self, open_issue: str, last: str | None):
        self.list_file.write_text(open_issue + ("\n" if open_issue else ""), encoding="utf-8", newline="\n")
        if last is None:
            self.view_file.unlink(missing_ok=True)
        else:
            self.view_file.write_text(last, encoding="utf-8", newline="\n")

    @staticmethod
    def key(text: str) -> str:
        # 試験の中の鍵は何でもよい（push_data.sh の作り方は test_v3_integrate が確かめる）
        return hashlib.sha256(text.encode("utf-8")).hexdigest()[:8]

    def marker(self, result: str, reasons: str = "", alerts: tuple[str, ...] = (), days_ago: int = 0) -> str:
        at = (self.today - timedelta(days=days_ago)).isoformat()
        keys = " ".join(self.key(text) for text in alerts)
        return f"v3 の公開の知らせです\r\n\r\n<!-- v3-notice: result={result}; reasons={reasons}; alerts={keys}; at={at}; -->\r\n"

    def v3(self, workflow: str, result: str, reasons: str = "", alerts: tuple[str, ...] = (), *, open_issue: str = "",
           last: str | None = None, alerts_value: str | None = None):
        self.issue(open_issue, last)
        table = "\n".join(f"{self.key(text)}\t{text}" for text in alerts)
        return self.run_script(step_script(workflow, "Report v3 notices"), V3_RESULT=result, V3_REASONS=reasons,
                               V3_ALERTS=alerts_value if alerts_value is not None else " ".join(self.key(t) for t in alerts),
                               V3_ALERT_LINES=base64.b64encode(table.encode("utf-8")).decode("ascii") if alerts else "")

    def test_partial_goes_to_the_v3_issue_not_the_v2_issue(self):
        _, sent = self.run_script(step_script("refresh.yml", "Notify maintainers about refresh failure or recovery"),
                                  PUBLISH_OUTCOME="success", FRESHNESS_OUTCOME="success", V3_RESULT="partial",
                                  V3_REASONS="実データの試験")
        self.assertNotIn("issue create", sent)
        self.assertNotIn("issue comment", sent)
        for workflow, title in self.TITLES.items():
            with self.subTest(workflow=workflow):
                proc, sent = self.v3(workflow, "partial", "検査の知らせ", (self.DROP,))
                self.assertIn(f"issue create --title {title} --body", sent)
                self.assertIn("v3 の理由: 検査の知らせ", sent)
                self.assertIn("v3 は公開しましたが", sent)
                self.assertIn("新しく出た知らせ", sent)
                self.assertIn(self.DROP, sent, "数字つきの元の文を載せる")
                self.assertIn(f"<!-- v3-notice: result=partial; reasons=検査の知らせ; alerts={self.key(self.DROP)}; "
                              f"at={self.today.isoformat()}; -->", sent)
                self.assertIn("::warning::v3=partial", proc.stdout)

    def test_same_notices_are_not_written_again(self):
        for workflow in self.TITLES:
            with self.subTest(workflow=workflow):
                previous = self.marker("partial", "検査の知らせ", (self.DROP, self.KEPT))
                proc, sent = self.v3(workflow, "partial", "検査の知らせ", (self.DROP, self.KEPT), open_issue="7",
                                     last=previous)
                self.assertIn("issue view 7", sent)
                self.assertNotIn("issue comment", sent)
                self.assertNotIn("issue create", sent)
                self.assertIn("::warning::", proc.stdout, "注記は毎回出す")

    def test_a_notice_that_only_went_away_is_not_written(self):
        for workflow in self.TITLES:
            with self.subTest(workflow=workflow):
                previous = self.marker("partial", "検査の知らせ、公開の知らせ", (self.DROP, self.KEPT), days_ago=3)
                _, sent = self.v3(workflow, "partial", "検査の知らせ", (self.DROP,), open_issue="7", last=previous)
                self.assertNotIn("issue comment", sent, "消えただけ（知らせ・理由の分類）なら書かない")

    def test_a_new_notice_during_partial_is_written(self):
        # FIXWF-01: 結果と理由の分類が同じままでも、前回の印に無い知らせが出たら書く。本文はその新しい文
        for workflow in self.TITLES:
            with self.subTest(workflow=workflow):
                previous = self.marker("partial", "検査の知らせ", (self.DROP,), days_ago=1)
                _, sent = self.v3(workflow, "partial", "検査の知らせ", (self.DROP, self.STALE), open_issue="7",
                                  last=previous)
                self.assertIn("issue comment 7", sent)
                self.assertIn("前回に無い知らせが出ました", sent)
                self.assertIn(self.STALE, sent)
                self.assertNotIn(self.DROP, sent, "前からある知らせは載せない")
                self.assertIn(f"alerts={self.key(self.DROP)} {self.key(self.STALE)};", sent)

    def test_same_notices_are_written_again_after_seven_days(self):
        for workflow in self.TITLES:
            with self.subTest(workflow=workflow):
                _, sent = self.v3(workflow, "partial", "検査の知らせ", (self.DROP,), open_issue="7",
                                  last=self.marker("partial", "検査の知らせ", (self.DROP,), days_ago=6))
                self.assertNotIn("issue comment", sent)
                _, sent = self.v3(workflow, "partial", "検査の知らせ", (self.DROP,), open_issue="7",
                                  last=self.marker("partial", "検査の知らせ", (self.DROP,), days_ago=7))
                self.assertIn("issue comment 7", sent)
                self.assertIn("7 日たちました", sent)
                self.assertIn("今の知らせ", sent)
                self.assertIn(self.DROP, sent)
                self.assertIn(f"at={self.today.isoformat()};", sent, "書いた日を印に入れ直す（次はまた 7 日後）")

    def test_result_or_new_reason_is_written(self):
        for workflow in self.TITLES:
            with self.subTest(workflow=workflow):
                previous = self.marker("partial", "実データの試験")
                _, sent = self.v3(workflow, "partial", "実データの試験、検査の知らせ", open_issue="7", last=previous)
                self.assertIn("issue comment 7", sent)
                self.assertIn("理由が増えました（検査の知らせ）", sent)
                proc, sent = self.v3(workflow, "failed", "実データの試験", open_issue="7", last=previous)
                self.assertIn("issue comment 7", sent)
                self.assertIn("結果が変わりました（partial → failed）", sent)
                self.assertIn("v3 の公開に失敗", sent)
                self.assertIn("::error::v3=failed", proc.stdout)
                # 前の版の印（結果も鍵も無い）なら 1 回書いて、新しい印にする
                _, sent = self.v3(workflow, "partial", "実データの試験", open_issue="7",
                                  last="<!-- v3-notice: partial / 実データの試験 -->")
                self.assertIn("issue comment 7", sent)
                self.assertIn("<!-- v3-notice: result=partial;", sent)

    def test_body_shows_at_most_ten_new_notices_and_cannot_break_the_marker(self):
        notices = tuple(f"v3/x: 知らせ {chr(0x3042 + i)}" for i in range(12))
        hostile = "v3/y: 名前 --> <!-- v3-notice: result=ok; --> ```"
        _, sent = self.v3("refresh.yml", "partial", "検査の知らせ", (hostile,) + notices)
        shown = [text for text in notices if text in sent]
        self.assertEqual(len(shown), 9, shown)
        self.assertIn("v3/y: 名前 - -> <!- - v3-notice: result=ok; - -> '''", sent)
        self.assertIn("知らせの種類: 13", sent)
        self.assertEqual(sent.count("<!-- v3-notice:"), 1, "本文の文が印に見えない")
        self.assertEqual(sent.count("```"), 2, "コードの囲みを閉じさせない")
        # 鍵が全体の鍵（40 を超えた）のときは、今の知らせを載せる
        _, sent = self.v3("refresh.yml", "partial", "検査の知らせ", (self.DROP,), open_issue="7",
                          last=self.marker("partial", "検査の知らせ"), alerts_value="all:0123456789abcdef")
        self.assertIn("issue comment 7", sent)
        self.assertIn("alerts=all:0123456789abcdef;", sent)
        self.assertIn(self.DROP, sent)

    def test_skipped_is_written_to_the_v3_issue(self):
        _, sent = self.v3("refresh.yml", "skipped")
        self.assertIn("issue create --title [Data CI] v3 notice", sent)
        self.assertIn("v3 の段に進んでいません", sent)
        self.assertIn("（なし）", sent)

    def test_ok_closes_the_v3_issue_and_empty_result_leaves_it(self):
        _, sent = self.v3("ocr.yml", "ok", open_issue="9")
        self.assertIn("issue comment 9", sent)
        self.assertIn("issue close 9 --reason completed", sent)
        _, sent = self.v3("ocr.yml", "ok")
        self.assertNotIn("issue c", sent)
        _, sent = self.v3("refresh.yml", "", open_issue="9")
        self.assertEqual(sent, "", "publish が途中で止まった回は v3 の issue に触れない")

    def test_v3_notice_step_does_not_fail_the_run_when_gh_fails(self):
        # G2-ops-05: gh の一時的な失敗（一覧・読み込み・コメント・作成・閉じる）で段を失敗にしない（::warning:: にして終える）
        cases = (("partial", "", None, "issue list"),               # 一覧で失敗
                 ("partial", "7", None, "issue list"),
                 ("ok", "9", None, "issue list"))
        for workflow, title in self.TITLES.items():
            for result, open_issue, last, first in cases:
                with self.subTest(workflow=workflow, result=result, open_issue=open_issue):
                    self.issue(open_issue, last)
                    proc, sent = self.run_script(step_script(workflow, "Report v3 notices"), V3_RESULT=result,
                                                 V3_REASONS="検査の知らせ", V3_ALERTS=self.key(self.DROP),
                                                 V3_ALERT_LINES=base64.b64encode(
                                                     f"{self.key(self.DROP)}\t{self.DROP}".encode("utf-8")).decode("ascii"),
                                                 FAKE_GH_FAIL="1")
                    self.assertIn(first, sent)
                    self.assertIn(f"::warning::issue「{title}」を更新できませんでした（issue の一覧）", proc.stdout)
                    self.assertNotIn("issue create", sent)
                    self.assertNotIn("issue comment", sent)
        # 一覧は読めて、後の gh（読み込み・作成・コメント・閉じる）が失敗する場合
        fake = Path(self.path.split(os.pathsep)[0]) / "gh"
        script = fake.read_text(encoding="utf-8").replace(
            'if [[ -n "${FAKE_GH_FAIL:-}" ]]', 'if [[ -n "${FAKE_GH_FAIL:-}" && "$1 $2" != "issue list" ]]')
        fake.write_text(script, encoding="utf-8", newline="\n")
        steps = (("partial", "", "作成"), ("partial", "7", "issue の読み込み"), ("ok", "9", "コメント"))
        for workflow, title in self.TITLES.items():
            for result, open_issue, where in steps:
                with self.subTest(workflow=workflow, result=result, where=where):
                    self.issue(open_issue, None)
                    proc, _ = self.run_script(step_script(workflow, "Report v3 notices"), V3_RESULT=result,
                                              V3_REASONS="検査の知らせ", V3_ALERTS=self.key(self.DROP),
                                              V3_ALERT_LINES=base64.b64encode(
                                                  f"{self.key(self.DROP)}\t{self.DROP}".encode("utf-8")).decode("ascii"),
                                              FAKE_GH_FAIL="1")
                    self.assertIn(f"::warning::issue「{title}」を更新できませんでした（{where}）", proc.stdout)

    def test_v2_failure_still_goes_to_the_v2_issue(self):
        _, sent = self.run_script(step_script("refresh.yml", "Notify maintainers about refresh failure or recovery"),
                                  PUBLISH_OUTCOME="failure", FRESHNESS_OUTCOME="skipped", V3_RESULT="skipped")
        self.assertIn("issue create --title [Data CI] Refresh requires attention", sent)
        self.list_file.write_text("", encoding="utf-8")
        _, sent = self.run_script(step_script("ocr.yml", "Notify maintainers about OCR failure or recovery"),
                                  PLAN_RESULT="success", READ_RESULT="failure", PUBLISH_RESULT="success", SHARDS="[0]",
                                  FRESHNESS_RESULT="success", V3_RESULT="partial")
        self.assertIn("issue create --title [Data CI] OCR or delivery freshness requires attention", sent)

    def test_a_run_stopped_by_the_crawl_lock_says_so(self):
        # CRAWL-01: 錠で止まった回は、Refresh・OCR の失敗としか書かないと原因を取り違える
        refresh = step_script("refresh.yml", "Notify maintainers about refresh failure or recovery")
        _, sent = self.run_script(refresh, PUBLISH_OUTCOME="skipped", FRESHNESS_OUTCOME="skipped", LOCK_CONFIRM="failure")
        self.assertIn("issue create --title [Data CI] Refresh requires attention", sent)
        self.assertIn("lock=failure / publish=skipped", sent)
        self.assertIn("巡回の錠の確認（Confirm the crawl lock）で止まりました", sent)
        self.assertIn("15 分を過ぎて", sent)
        _, sent = self.run_script(refresh, PUBLISH_OUTCOME="failure", FRESHNESS_OUTCOME="skipped", LOCK_CONFIRM="success")
        self.assertIn("lock=success / publish=failure", sent)
        self.assertNotIn("巡回の錠", sent)
        ocr = step_script("ocr.yml", "Notify maintainers about OCR failure or recovery")
        _, sent = self.run_script(ocr, GATE_RESULT="failure", PLAN_RESULT="skipped", READ_RESULT="skipped",
                                  PUBLISH_RESULT="skipped", SHARDS="", FRESHNESS_RESULT="success")
        self.assertIn("issue create --title [Data CI] OCR or delivery freshness requires attention", sent)
        self.assertIn("gate=failure / plan=skipped", sent)
        self.assertIn("巡回の錠を取れませんでした（gate の失敗）", sent)
        _, sent = self.run_script(ocr, GATE_RESULT="success", PLAN_RESULT="failure", READ_RESULT="skipped",
                                  PUBLISH_RESULT="skipped", SHARDS="", FRESHNESS_RESULT="success")
        self.assertIn("Confirm the crawl lock", sent)
        self.assertIn("15 分を過ぎて", sent)
        _, sent = self.run_script(ocr, GATE_RESULT="success", PLAN_RESULT="success", READ_RESULT="failure",
                                  PUBLISH_RESULT="success", SHARDS="[0]", FRESHNESS_RESULT="success", V3_RESULT="ok")
        self.assertIn("gate=success / plan=success / read=failure", sent)
        self.assertNotIn("巡回の錠", sent)
        self.assertNotIn("Confirm the crawl lock", sent)
        # refresh.yml の gate が失敗した回の知らせ（lock-alert）。開いている issue があれば書き足す
        alert = load_workflow("refresh.yml")["jobs"]["lock-alert"]["steps"][0]["run"]
        _, sent = self.run_script(alert)
        self.assertIn("issue create --title [Data CI] Refresh requires attention", sent)
        self.assertIn("巡回の錠を取れませんでした（gate の失敗・時間切れ・取り消し）", sent)
        self.list_file.write_text("7\n", encoding="utf-8", newline="\n")
        _, sent = self.run_script(alert)
        self.assertIn("issue comment 7 --body", sent)
        self.assertNotIn("issue create", sent)
        # round1-b30.yml の lock-alert: 失敗で書く・通った回に閉じる・開いた issue が無ければ何もしない
        round1 = load_workflow("round1-b30.yml")["jobs"]["lock-alert"]["steps"][0]["run"]
        self.list_file.write_text("", encoding="utf-8")
        _, sent = self.run_script(round1, GATE_RESULT="failure")
        self.assertIn("issue create --title [Data CI] ROUND1 crawl lock requires attention", sent)
        self.assertIn("crawl-lock/round1", sent)
        _, sent = self.run_script(round1, GATE_RESULT="success")
        self.assertNotIn("issue create", sent)
        self.assertNotIn("issue close", sent)
        self.list_file.write_text("8\n", encoding="utf-8", newline="\n")
        _, sent = self.run_script(round1, GATE_RESULT="success")
        self.assertIn("issue close 8 --reason completed", sent)
        _, sent = self.run_script(round1, GATE_RESULT="failure")
        self.assertIn("issue comment 8 --body", sent)
        self.assertNotIn("issue close", sent)
        # 時間切れ（cancelled）も知らせる
        _, sent = self.run_script(round1, GATE_RESULT="cancelled")
        self.assertIn("issue comment 8 --body", sent)
        # gate は通ったが、update の錠の確認で止まった回（始まりが遅れた）は、閉じずに書く
        _, sent = self.run_script(round1, GATE_RESULT="success", LOCK_CONFIRM="failure")
        self.assertIn("issue comment 8 --body", sent)
        self.assertIn("15 分を過ぎて", sent)
        self.assertNotIn("issue close", sent)
        for confirm in ("success", "", "skipped"):  # 確認が通った回・6 時間たっていない回は閉じる
            _, sent = self.run_script(round1, GATE_RESULT="success", LOCK_CONFIRM=confirm)
            self.assertIn("issue close 8 --reason completed", sent)
        # gate が通った回は、gh が失敗しても実行を赤くしない（run_script は終了 0 を確かめる）
        proc, sent = self.run_script(round1, GATE_RESULT="success", FAKE_GH_FAIL="1")
        self.assertIn("::warning::", proc.stdout)
        self.assertNotIn("issue close", sent)

    # FIXOPS-06: 隔離した店の知らせ（refresh.yml の Report quarantined shops）

    def quarantine(self, overdue: str, key: str = "k1", *, open_issue: str = "", last: str | None = None, **env):
        self.issue(open_issue, last)
        return self.run_script(step_script("refresh.yml", "Report quarantined shops"), Q_COUNT="3", Q_OVERDUE=overdue,
                               Q_OLDEST="2026-11-20", Q_KEY=key, Q_NOTE="bigecho/b1 ほか 1 店が 7 日を超えて隔離中", **env)

    def test_overdue_quarantine_is_written_to_its_own_issue(self):
        proc, sent = self.quarantine("2")
        self.assertIn("issue create --title [Data CI] 隔離した店 --body", sent)
        for text in ("隔離中の店: 3", "隔離して 7 日を超えた店: 2", "いちばん古い隔離の日: 2026-11-20",
                     "bigecho/b1 ほか 1 店が 7 日を超えて隔離中", "README の「隔離した店（source/quarantine.json）」",
                     "<!-- quarantine-notice: key=k1; -->"):
            self.assertIn(text, sent)
        self.assertNotIn("Refresh requires attention", sent, "v2 の失敗の issue には書かない")
        self.assertIn("::warning::", proc.stdout)

    def test_same_quarantine_key_is_not_written_again(self):
        previous = "隔離の知らせ\r\n<!-- quarantine-notice: key=k1; -->\r\n"
        _, sent = self.quarantine("2", open_issue="5", last=previous)
        self.assertIn("issue view 5", sent)
        self.assertNotIn("issue comment", sent)
        _, sent = self.quarantine("3", key="k2", open_issue="5", last=previous)
        self.assertIn("issue comment 5", sent)
        self.assertIn("<!-- quarantine-notice: key=k2; -->", sent)

    def test_quarantine_issue_is_closed_when_nothing_is_overdue(self):
        _, sent = self.quarantine("0", key="", open_issue="5")
        self.assertIn("issue comment 5", sent)
        self.assertIn("issue close 5 --reason completed", sent)
        _, sent = self.quarantine("0", key="")
        self.assertNotIn("issue c", sent)

    def test_quarantine_step_leaves_the_issue_without_monitor_output(self):
        _, sent = self.quarantine("", key="", open_issue="5")
        self.assertEqual(sent, "", "monitor が動かなかった・古い版の回は触らない")
        proc, sent = self.quarantine("abc", open_issue="5")
        self.assertEqual(sent, "")
        self.assertIn("::warning::", proc.stdout)

    def test_quarantine_step_does_not_fail_the_run_when_gh_fails(self):
        for overdue in ("2", "0"):
            with self.subTest(overdue=overdue):
                proc, sent = self.quarantine(overdue, open_issue="5", FAKE_GH_FAIL="1")
                self.assertIn("issue list", sent)
                self.assertIn("::warning::issue「[Data CI] 隔離した店」を更新できませんでした", proc.stdout)
                self.assertNotIn("issue create", sent)

    def test_quarantine_note_cannot_break_the_marker(self):
        self.issue("", None)
        _, sent = self.run_script(step_script("refresh.yml", "Report quarantined shops"), Q_COUNT="1", Q_OVERDUE="1",
                                  Q_OLDEST="2026-11-20", Q_KEY="k1", Q_NOTE="a --> <!-- quarantine-notice: key=k1; -->")
        self.assertEqual(sent.count("<!-- quarantine-notice:"), 1)

    def test_quarantine_step_shape(self):
        block = step_block("refresh.yml", "Report quarantined shops")
        self.assertIn("if: always()", block)
        self.assertNotIn("continue-on-error", block, "gh の失敗は ::warning:: にして、段は成功で終える")
        for name in ("count", "overdue", "oldest", "key", "note"):
            self.assertIn(f"steps.freshness.outputs.quarantine_{name} }}}}", block)
        steps = load_workflow("refresh.yml")["jobs"]["update"]["steps"]
        names = [step.get("name") for step in steps]
        self.assertEqual(steps[names.index("Check published manifest freshness and file integrity")]["id"], "freshness")
        self.assertLess(names.index("Check published manifest freshness and file integrity"),
                        names.index("Report quarantined shops"))
        fail = steps[names.index("Fail run when a step failed")]
        self.assertNotIn("quarantine", fail["if"], "隔離の知らせでは実行を失敗にしない")


# 公式サイトを巡回するワークフロー: 錠の名前と、公式サイトに通信するジョブ（CRAWL-01）
GATED = {"refresh.yml": ("refresh", "update"), "ocr.yml": ("ocr", "plan"), "round1-b30.yml": ("round1", "update")}
# 公式サイトに通信する手順の印（プロキシの設定・取得のスクリプト）
# 公式サイトに通信するジョブの印。新しい取得のスクリプトを足したら、ここにも足す（足さないと、錠なしのジョブを見逃す）
CRAWL_MARKS = re.compile(r"CRAWL_PROXY|proxy_env\.py|python3? scripts/update|python3? ocr/plan\.py|python3? ocr/run_round1_b30\.py")
# 巡回ではないので錠を付けないワークフロー: proxy-probe.yml はプロキシがつながるかだけを見る（公式サイトは読まない）。
# banban-ocr.yml は承認した 4 枚の画像だけを読む（店の巡回ではない。scripts/run_banban_ocr.py）
NOT_A_CRAWL = {"proxy-probe.yml"}


class CrawlGateTests(unittest.TestCase):
    """CRAWL-01: 公式サイトの巡回は 6 時間に 1 回しか始められない（ワークフローの作り）。"""

    def test_interval_is_six_hours_and_cannot_be_changed_from_outside(self):
        self.assertEqual(crawl_lock.MIN_INTERVAL, 6 * 60 * 60)
        text = (ROOT / "scripts" / "crawl_lock.py").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^MIN_INTERVAL\s*=.*$", text, re.M), ["MIN_INTERVAL = 6 * 60 * 60"])
        self.assertEqual(text.count("MIN_INTERVAL ="), 1)
        self.assertEqual(set(crawl_lock.NAMES), {lock for lock, _ in GATED.values()})

    def test_gate_job_takes_the_lock_before_anything_else(self):
        for name, (lock, _) in GATED.items():
            with self.subTest(workflow=name):
                job = load_workflow(name)["jobs"]["gate"]
                self.assertNotIn("needs", job)
                self.assertNotIn("if", job)
                self.assertEqual(job["outputs"], {"crawl": "${{ steps.lock.outputs.crawl }}"})
                self.assertEqual(job["permissions"], {"contents": "write"})
                self.assertEqual(len(job["steps"]), 2)
                self.assertEqual(job["steps"][0], {"uses": "actions/checkout@v5"})
                self.assertEqual(job["steps"][1]["id"], "lock")
                self.assertEqual(job["steps"][1]["run"], f"python3 -I scripts/crawl_lock.py acquire {lock}")
                self.assertNotIn("continue-on-error", job["steps"][1])

    def test_crawling_job_waits_for_the_gate_and_confirms_the_lock(self):
        for name, (lock, crawler) in GATED.items():
            with self.subTest(workflow=name):
                job = load_workflow(name)["jobs"][crawler]
                self.assertEqual(job["needs"], "gate")
                # always() などの状態の関数を入れない: gate が失敗した・止められた回は動かない
                self.assertEqual(job["if"], "needs.gate.outputs.crawl == 'yes'")
                runs = [step.get("run") for step in job["steps"]]
                confirm = runs.index(f"python3 -I scripts/crawl_lock.py confirm {lock}")
                self.assertNotIn("continue-on-error", job["steps"][confirm])
                self.assertNotIn("if", job["steps"][confirm])
                for step in job["steps"][:confirm]:
                    self.assertTrue(str(step.get("uses", "")).startswith("actions/checkout@")
                                    or step.get("name") == "Set crawl deadline", step)

    def test_only_the_gated_jobs_reach_official_sites(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            if path.name in NOT_A_CRAWL:
                continue
            for job_name, job in load_workflow(path.name)["jobs"].items():
                marked = [step for step in job["steps"] if CRAWL_MARKS.search(repr(step))]
                with self.subTest(workflow=path.name, job=job_name):
                    self.assertEqual(bool(marked), GATED.get(path.name, (None, None))[1] == job_name)

    def test_other_jobs_do_not_run_when_the_gate_refuses(self):
        jobs = load_workflow("ocr.yml")["jobs"]
        # read と publish は plan の結果に従う（plan が動かなければ動かない）
        self.assertEqual(jobs["read"]["needs"], "plan")
        self.assertNotIn("always()", jobs["read"]["if"])
        self.assertEqual(jobs["publish"]["if"], "always() && needs.plan.result == 'success'")
        self.assertEqual(jobs["monitor"]["needs"], ["gate", "plan", "read", "publish"])
        self.assertEqual(jobs["monitor"]["if"], "always() && needs.gate.outputs.crawl != 'no'")
        # proxy-alert（U-10）は update の後でプロキシの知らせだけを書く。巡回の錠を取るのは gate だけ（ProxyNoticeShapeTests が形を確かめる）
        self.assertEqual(set(load_workflow("round1-b30.yml")["jobs"]), {"gate", "update", "lock-alert", "proxy-alert"})
        self.assertEqual(set(load_workflow("refresh.yml")["jobs"]), {"gate", "update", "lock-alert"})

    def test_failed_gate_is_reported_even_though_nothing_else_runs(self):
        # refresh.yml: gate が失敗すると update（と、その中の知らせ）は動かない。別のジョブが issue に書く
        job = load_workflow("refresh.yml")["jobs"]["lock-alert"]
        self.assertEqual(job["needs"], "gate")
        self.assertEqual(job["if"], "always() && (needs.gate.result == 'failure' || needs.gate.result == 'cancelled')")
        self.assertEqual(job["permissions"], {"issues": "write"})
        self.assertEqual(len(job["steps"]), 1)
        step = job["steps"][0]
        self.assertNotIn("uses", step)
        self.assertNotIn("${{", step["run"])
        self.assertIn("gh issue create", step["run"])
        self.assertIn('title==\"[Data CI] Refresh requires attention\"', step["run"])
        # update の知らせの段（直った回に同じ題の issue を閉じる）と同じ題
        notify = next(step for step in load_workflow("refresh.yml")["jobs"]["update"]["steps"]
                      if step.get("id") == "notification")
        self.assertIn("title='[Data CI] Refresh requires attention'", notify["run"])
        self.assertIn("title='[Data CI] Refresh requires attention'", step["run"])
        self.assertEqual(notify["env"]["LOCK_CONFIRM"], "${{ steps.lock_confirm.outcome }}")
        # round1-b30.yml: gate が失敗した回に書き、通った回に閉じる（止められた回は何もしない）
        job = load_workflow("round1-b30.yml")["jobs"]["lock-alert"]
        self.assertEqual(job["needs"], ["gate", "update"])
        self.assertEqual(job["if"], "always() && needs.gate.result != 'skipped'")
        self.assertEqual(job["permissions"], {"issues": "write"})
        self.assertEqual(len(job["steps"]), 1)
        self.assertNotIn("${{", job["steps"][0]["run"])
        self.assertEqual(job["steps"][0]["env"]["GATE_RESULT"], "${{ needs.gate.result }}")
        # update の最初の錠の確認で止まった回（始まりが遅れた・一部のやり直し）も書く
        self.assertEqual(job["steps"][0]["env"]["LOCK_CONFIRM"], "${{ needs.update.outputs.lock_confirm }}")
        update = load_workflow("round1-b30.yml")["jobs"]["update"]
        self.assertEqual(update["outputs"]["lock_confirm"], "${{ steps.lock_confirm.outcome }}")
        self.assertEqual([step.get("run") for step in update["steps"] if step.get("id") == "lock_confirm"],
                         ["python3 -I scripts/crawl_lock.py confirm round1"])
        # ocr.yml: monitor が gate の結果を本文に書く
        monitor = next(step for step in load_workflow("ocr.yml")["jobs"]["monitor"]["steps"]
                       if step.get("id") == "notification")
        self.assertEqual(monitor["env"]["GATE_RESULT"], "${{ needs.gate.result }}")
        self.assertIn('"${GATE_RESULT:-}" == "failure"', monitor["run"])


GIT = shutil.which("git")


@unittest.skipUnless(GIT, "git が要ります")
class CrawlLockTests(unittest.TestCase):
    """CRAWL-01: 錠そのもの（scripts/crawl_lock.py）。手元の origin（bare）で確かめる。通信はしない。"""

    NOW = 1_800_000_000
    ME = {"run_id": "111", "run_attempt": "1", "event": "schedule", "workflow": "Refresh shop data"}

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.origin = self.tmp / "origin.git"
        self.run_git(self.tmp, "init", "--quiet", "--bare", str(self.origin))
        seed = self.tmp / "seed"
        seed.mkdir()
        self.run_git(seed, "init", "--quiet")
        (seed / "a.txt").write_text("a\n", encoding="utf-8")
        self.run_git(seed, "add", "a.txt")
        self.run_git(seed, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "seed")
        self.run_git(seed, "push", "--quiet", str(self.origin), "HEAD:refs/heads/main")
        self.work = self.clone("work")

    def run_git(self, cwd, *args):
        return subprocess.run([GIT, *args], cwd=cwd, check=True, capture_output=True, text=True, encoding="utf-8").stdout

    def clone(self, name):
        # Actions の checkout と同じ浅い写し
        self.run_git(self.tmp, "clone", "--quiet", "--depth", "1", "--branch", "main", self.origin.as_uri(), name)
        return self.tmp / name

    def lock_on_origin(self, name="refresh"):
        return json.loads(self.run_git(self.origin, "show", f"refs/heads/crawl-lock/{name}:lock.json"))

    def put_lock(self, body: str, name="refresh"):
        """origin の錠を、決めた中身に置き換える（壊れた錠の再現）。"""
        blob = crawl_lock.git(self.origin, "hash-object", "-w", "--stdin", stdin=body).stdout.strip()
        tree = crawl_lock.git(self.origin, "mktree", stdin=f"100644 blob {blob}\tlock.json\n").stdout.strip()
        commit = self.run_git(self.origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                              "commit-tree", tree, "-m", "x").strip()
        self.run_git(self.origin, "update-ref", f"refs/heads/crawl-lock/{name}", commit)

    def test_first_run_takes_the_lock_and_the_next_must_wait_six_hours(self):
        taken, _ = crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)
        self.assertTrue(taken)
        lock = self.lock_on_origin()
        self.assertEqual((lock["started_at"], lock["run_id"], lock["run_attempt"], lock["name"]),
                         (self.NOW, "111", "1", "refresh"))
        other = {**self.ME, "run_id": "222"}
        start = 6 * 3600 + crawl_lock.START_MARGIN  # 6 時間に、始まりの遅れの余裕を足す
        for later in (0, 1, 60, 6 * 3600, start - 1):
            with self.subTest(later=later):
                taken, message = crawl_lock.acquire(self.clone(f"w{later}"), "origin", "refresh", self.NOW + later, other)
                self.assertFalse(taken)
                self.assertIn("6 時間", message)
                self.assertEqual(self.lock_on_origin()["run_id"], "111", "断られた実行は錠を書き換えない")
        taken, _ = crawl_lock.acquire(self.clone("w6h"), "origin", "refresh", self.NOW + start, other)
        self.assertTrue(taken)
        self.assertEqual(self.lock_on_origin()["run_id"], "222")
        self.assertEqual(len(self.run_git(self.origin, "rev-list", "refs/heads/crawl-lock/refresh").split()), 2)
        # 木の中のファイルの名前は lock.json だけ（改行の文字が付いていない）
        self.assertEqual(self.run_git(self.origin, "ls-tree", "--name-only", "refs/heads/crawl-lock/refresh").split("\n"),
                         ["lock.json", ""])

    def test_locks_of_different_names_are_separate(self):
        self.assertTrue(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)[0])
        self.assertTrue(crawl_lock.acquire(self.work, "origin", "ocr", self.NOW + 1, self.ME)[0])
        self.assertFalse(crawl_lock.acquire(self.work, "origin", "ocr", self.NOW + 2, self.ME)[0])
        with self.assertRaises(crawl_lock.LockError):
            crawl_lock.acquire(self.work, "origin", "main", self.NOW, self.ME)

    def test_two_runs_at_the_same_moment_take_it_only_once(self):
        # 2 つ目の実行は、1 つ目が取る前の状態（錠なし）を見たまま push する
        second = self.clone("second")
        self.assertTrue(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)[0])
        with mock.patch.object(crawl_lock, "read_lock", return_value=(None, None)):
            taken, message = crawl_lock.acquire(second, "origin", "refresh", self.NOW, {**self.ME, "run_id": "222"})
        self.assertFalse(taken)
        self.assertIn("先に", message)
        self.assertEqual(self.lock_on_origin()["run_id"], "111")
        # 錠が既にある場合の同時（どちらも前の錠を見て、6 時間たったと判断した）
        third, fourth = self.clone("third"), self.clone("fourth")
        stale = crawl_lock.read_lock(fourth, "origin", "refresh")
        late = self.NOW + 7 * 3600
        self.assertTrue(crawl_lock.acquire(third, "origin", "refresh", late, {**self.ME, "run_id": "333"})[0])
        with mock.patch.object(crawl_lock, "read_lock", return_value=stale):
            taken, _ = crawl_lock.acquire(fourth, "origin", "refresh", late, {**self.ME, "run_id": "444"})
        self.assertFalse(taken)
        self.assertEqual(self.lock_on_origin()["run_id"], "333")

    def test_broken_or_unreadable_lock_never_allows_a_crawl(self):
        broken = ("not json", "[]", "{}", '{"started_at": "1800000000"}', '{"started_at": true}', '{"started_at": 0}',
                  '{"started_at": -5}', '{"started_at": 1.5}', json.dumps({"started_at": self.NOW + 301}))
        for body in broken:
            with self.subTest(body=body):
                self.put_lock(body)
                with self.assertRaises(crawl_lock.LockError):
                    crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)
                with self.assertRaises(crawl_lock.LockError):
                    crawl_lock.confirm(self.work, "origin", "refresh", self.NOW, self.ME)
        # lock.json の無いコミット
        commit = self.run_git(self.origin, "rev-parse", "refs/heads/main").strip()
        self.run_git(self.origin, "update-ref", "refs/heads/crawl-lock/refresh", commit)
        with self.assertRaises(crawl_lock.LockError):
            crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)
        # origin に届かない
        with self.assertRaises(crawl_lock.LockError):
            crawl_lock.acquire(self.work, "nowhere", "refresh", self.NOW, self.ME)
        # 時計が少し（5 分以内）ずれているだけなら、壊れた錠ではなく「まだ 6 時間たっていない」
        self.put_lock(json.dumps({"started_at": self.NOW + 300}))
        self.assertFalse(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)[0])

    def test_push_failure_is_an_error_not_a_permission_to_crawl(self):
        real = crawl_lock.git

        def failing_push(repo, *args, **kwargs):
            if args[0] == "push":
                return subprocess.CompletedProcess(args, 1, "", "network down")
            return real(repo, *args, **kwargs)

        with mock.patch.object(crawl_lock, "git", side_effect=failing_push):
            with self.assertRaises(crawl_lock.LockError):
                crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)

    def test_unknown_result_after_a_push_is_an_error(self):
        # push は通ったが、その後の確かめ（ls-remote）が失敗した。錠は使われるが、この回は巡回しない（安全側）
        real = crawl_lock.git
        seen = []

        def flaky(repo, *args, **kwargs):
            if args[0] == "push":
                seen.append("push")
            elif args[0] == "ls-remote" and seen:
                return subprocess.CompletedProcess(args, 128, "", "network down")
            return real(repo, *args, **kwargs)

        with mock.patch.object(crawl_lock, "git", side_effect=flaky), mock.patch.object(crawl_lock, "CHECK_PAUSE", 0):
            with self.assertRaises(crawl_lock.LockError):
                crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)
        self.assertEqual(self.lock_on_origin()["started_at"], self.NOW)
        # 次の実行は 6 時間待つ
        self.assertFalse(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW + 60, self.ME)[0])

    def test_a_passing_failure_of_the_check_after_a_push_is_retried(self):
        real = crawl_lock.git
        seen = []

        def flaky(repo, *args, **kwargs):
            if args[0] == "push":
                seen.append("push")
            elif args[0] == "ls-remote" and seen == ["push"]:
                seen.append("failed once")
                return subprocess.CompletedProcess(args, 128, "", "network down")
            return real(repo, *args, **kwargs)

        with mock.patch.object(crawl_lock, "git", side_effect=flaky), mock.patch.object(crawl_lock, "CHECK_PAUSE", 0):
            self.assertTrue(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)[0])
        self.assertEqual(seen, ["push", "failed once"])

    def test_lock_is_taken_only_by_a_run_with_a_number(self):
        # 手元（GitHub Actions の外）で acquire を動かしても、だれのものでもない錠を取らない
        for identity in ({}, {**self.ME, "run_id": ""}, {**self.ME, "run_attempt": ""}):
            with self.subTest(identity=identity):
                with self.assertRaises(crawl_lock.LockError):
                    crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, identity)
        result, written = self.command("acquire", "refresh", GITHUB_RUN_ID="", GITHUB_RUN_ATTEMPT="")
        self.assertEqual((result.returncode, written), (1, ""), result.stdout + result.stderr)
        self.assertIn("::error::", result.stdout)
        self.assertEqual(self.run_git(self.origin, "for-each-ref", "refs/heads/crawl-lock"), "")

    def test_extreme_time_in_the_lock_is_a_plain_error(self):
        for value in (10 ** 30, 253402300800, self.NOW + 301):
            with self.subTest(value=value):
                self.put_lock(json.dumps({"started_at": value}))
                with self.assertRaises(crawl_lock.LockError):
                    crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)
                result, written = self.command("acquire", "refresh")
                self.assertEqual((result.returncode, written), (1, ""))
                self.assertIn("::error::crawl-lock/refresh", result.stdout)
                self.assertNotIn("Traceback", result.stderr)

    def test_reading_the_lock_does_not_make_a_full_clone_shallow(self):
        self.assertTrue(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)[0])
        self.run_git(self.tmp, "clone", "--quiet", "--branch", "main", self.origin.as_uri(), "full")
        full = self.tmp / "full"
        self.assertEqual(self.run_git(full, "rev-parse", "--is-shallow-repository").strip(), "false")
        self.assertIn("この実行", crawl_lock.confirm(full, "origin", "refresh", self.NOW + 30, self.ME))
        self.assertEqual(self.run_git(full, "rev-parse", "--is-shallow-repository").strip(), "false")
        # 浅い写し（Actions の checkout の既定）は浅いまま読める
        shallow = self.clone("shallow")
        self.assertIn("この実行", crawl_lock.confirm(shallow, "origin", "refresh", self.NOW + 30, self.ME))
        self.assertEqual(self.run_git(shallow, "rev-parse", "--is-shallow-repository").strip(), "true")

    def test_confirm_accepts_only_the_run_and_attempt_that_took_the_lock(self):
        with self.assertRaises(crawl_lock.LockError):
            crawl_lock.confirm(self.work, "origin", "refresh", self.NOW, self.ME)
        self.assertTrue(crawl_lock.acquire(self.work, "origin", "refresh", self.NOW, self.ME)[0])
        self.assertIn("この実行", crawl_lock.confirm(self.clone("job"), "origin", "refresh", self.NOW + 30, self.ME))
        for other in ({**self.ME, "run_attempt": "2"}, {**self.ME, "run_id": "112"}, {**self.ME, "run_id": ""},
                      {**self.ME, "run_attempt": ""}, {}):
            with self.subTest(other=other):
                with self.assertRaises(crawl_lock.LockError):
                    crawl_lock.confirm(self.work, "origin", "refresh", self.NOW + 30, other)

    def command(self, *args, **environ):
        output = self.tmp / "github_output"
        env = {**os.environ, "GITHUB_OUTPUT": str(output), "GITHUB_RUN_ID": "9", "GITHUB_RUN_ATTEMPT": "1",
               "GITHUB_REF": "refs/heads/main", "PYTHONIOENCODING": "utf-8", **environ}
        result = subprocess.run([sys.executable, "-I", str(ROOT / "scripts" / "crawl_lock.py"), *args], cwd=self.work,
                                env=env, capture_output=True, text=True, encoding="utf-8")
        written = output.read_text(encoding="utf-8") if output.exists() else ""
        output.unlink(missing_ok=True)
        return result, written

    def test_command_writes_yes_once_and_no_after_that(self):
        result, written = self.command("acquire", "refresh")
        self.assertEqual((result.returncode, written), (0, "crawl=yes\n"), result.stdout + result.stderr)
        result, written = self.command("confirm", "refresh")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        result, written = self.command("confirm", "refresh", GITHUB_RUN_ATTEMPT="2")
        self.assertEqual(result.returncode, 1)
        self.assertIn("::error::", result.stdout)
        # すぐ後の実行（手動・定期・やり直し）は断られる。失敗ではない
        result, written = self.command("acquire", "refresh", GITHUB_RUN_ID="10")
        self.assertEqual((result.returncode, written), (0, "crawl=no\n"), result.stdout + result.stderr)
        result, _ = self.command("status", "refresh")
        self.assertEqual(result.returncode, 0)
        self.assertIn("実行 9", result.stdout)

    def test_command_error_writes_no_output_and_fails(self):
        self.put_lock("broken")
        result, written = self.command("acquire", "refresh")
        self.assertEqual((result.returncode, written), (1, ""))
        self.assertIn("::error::", result.stdout)
        for args in (("acquire", "main"), ("acquire",), ("release", "refresh"), ("acquire", "refresh", "0")):
            with self.subTest(args=args):
                result, written = self.command(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(written, "")


@unittest.skipUnless(BASH, "bash が無い")
class FutureTestsWorkflowTests(unittest.TestCase):
    """future-tests.yml（U-15）: 時計を先にずらして、毎日の関門と同じ試験を週に 1 回流す。公式サイトには接続しない・巡回しない・書かない。
    scripts/future_tests.sh 自身を、小さな写し（偽の段）と偽の faketime で流して、終了コード・summary・段の記録を確かめる（FT-C09）。"""

    NAME = "future-tests.yml"
    TITLE = "[Data CI] 先の日付で落ちる試験"

    def document(self):
        return load_workflow(self.NAME)

    def test_does_not_crawl_and_does_not_write(self):
        document = self.document()
        # 巡回しない: 巡回の錠・プロキシ・取得のスクリプトを使わない（CRAWL_MARKS に当たらない。GATED にも入れない）
        self.assertNotIn(self.NAME, GATED)
        text = workflow_text(self.NAME) + (ROOT / "scripts" / "future_tests.sh").read_text(encoding="utf-8")
        for word in ("crawl_lock", "${{ secrets", "PROXY", "proxy_env", "scripts/push_data.sh", "scripts/publish.py", "scripts/update", "git push", "git commit"):
            with self.subTest(word=word):
                self.assertNotIn(word, text)
        for job_name, job in document["jobs"].items():
            with self.subTest(job=job_name):
                self.assertIsNone(CRAWL_MARKS.search(repr(job)))
                self.assertEqual(effective_permissions(document, job), {"contents": "read", "issues": "write"})
                self.assertNotIn(job_name, ("gate", "update"))
                checkout = next(step for step in job["steps"] if str(step.get("uses", "")).startswith("actions/checkout@"))
                self.assertIs(checkout["with"]["persist-credentials"], False)
        self.assertEqual(document["permissions"], {"contents": "read", "issues": "write"})
        self.assertEqual(document["env"] if "env" in document else {}, {})
        self.assertEqual(next(iter(document["jobs"].values()))["env"], {"JANKARA_TESTING": "1"})

    def test_runs_weekly_and_by_hand_at_a_minute_no_other_workflow_uses(self):
        document = self.document()
        self.assertEqual(set(document["on"]), {"schedule", "workflow_dispatch"})
        [entry] = document["on"]["schedule"]
        minute, hour, day, month, weekday = entry["cron"].split()
        self.assertTrue(minute.isdigit() and hour.isdigit(), entry["cron"])
        self.assertNotIn(int(minute), (0, 30))
        self.assertEqual((day, month), ("*", "*"))
        self.assertTrue(weekday.isdigit(), "週に 1 回")
        for path in sorted(WORKFLOWS.glob("*.yml")):
            if path.name == self.NAME:
                continue
            for other in re.findall(r"cron: '([^']+)'", path.read_text(encoding="utf-8")):
                with self.subTest(other=path.name):
                    self.assertNotEqual(other.split()[:2], [minute, hour])
        self.assertEqual(document["concurrency"], {"group": "jankara-future-tests", "cancel-in-progress": False})

    def test_dependencies_are_installed_with_the_real_clock_and_tests_run_through_the_script(self):
        job = next(iter(self.document()["jobs"].values()))
        steps = job["steps"]
        names = [step.get("name") for step in steps]
        install = steps[names.index("Install dependencies")]
        self.assertIn("sudo apt-get install -y faketime", install["run"])
        self.assertNotIn("faketime -f", install["run"])
        self.assertIn("pip install -r requirements.txt", install["run"])
        # apt-get update は 1 回やり直し、失敗しても install を試す（FUT-09）
        self.assertRegex(install["run"], r"sudo apt-get update \|\| \{ sleep \d+; sudo apt-get update; \} \|\| echo")
        run = steps[names.index("Run tests with the clock moved forward")]
        self.assertEqual(run["id"], "future")
        self.assertEqual(run["run"], 'bash scripts/future_tests.sh "${RUNNER_TEMP}/future"')
        self.assertLess(names.index("Install dependencies"), names.index("Run tests with the clock moved forward"))
        # 試験の段はジョブより短く打ち切り、報告の段の時間を残す（FUT-06）
        self.assertLess(run["timeout-minutes"] + 10, job["timeout-minutes"])
        # 依存の導入にも打ち切りを付け、合わせてもジョブに収める（報告の段の時間が残る）
        self.assertLess(install["timeout-minutes"] + run["timeout-minutes"], job["timeout-minutes"])
        # 段ごとの打ち切りの合計（3 日数）が、試験の段の打ち切りに収まる
        script = (ROOT / "scripts" / "future_tests.sh").read_text(encoding="utf-8")
        limits = [int(value) for value in re.findall(r"^\s*stage [\w-]+ \w+ (\d+) ", script, re.M)]
        self.assertEqual(len(limits), 6, limits)
        per_day = sum(limits) + 10 * len(limits) + 2 * 65
        self.assertLessEqual(3 * per_day, run["timeout-minutes"] * 60)
        # data-safety.yml と同じ版
        data_safety = load_workflow("data-safety.yml")["jobs"]["validate"]["steps"]
        for key in ("actions/setup-python@v6", "actions/setup-node@v5"):
            mine = next(step for step in steps if step.get("uses") == key)
            theirs = next(step for step in data_safety if step.get("uses") == key)
            with self.subTest(uses=key):
                self.assertEqual(mine["with"]["python-version" if "python" in key else "node-version"],
                                 theirs["with"]["python-version" if "python" in key else "node-version"])

    def test_script_runs_the_same_tests_as_the_daily_gate_with_a_shifted_clock(self):
        script = (ROOT / "scripts" / "future_tests.sh").read_text(encoding="utf-8")
        gate = step_script("refresh.yml", "Test parsers")
        # 毎日の関門と同じ集合（tests/test_*.py から test_v3_* と test_workflow_ci.py を除く）。片方だけ変えたら落ちる
        for line in gate.splitlines():
            if "startswith" in line or "glob(" in line or "loadTestsFromNames" in line or "sorted(path.stem" in line:
                with self.subTest(line=line.strip()):
                    self.assertIn(line.strip(), script)
        self.assertIn('"$faketime_cmd" -f "+${days}d"', script)
        self.assertIn('${FUTURE_DAYS:-7 35 100}', script)
        self.assertIn("node --test --test-timeout=600000 tests/*.test.mjs", script)
        self.assertIn("node scripts/convert.mjs", script)
        self.assertIn("V3_GATE=1", script)
        self.assertIn('-p "test_v3_*.py"', script)
        # v3 の関門は、実データの無い写しで python と node の両方（push_data.sh・data-safety.yml と同じ）
        self.assertIn("node --test --test-timeout=120000 tests/v3_*.test.mjs", script)
        self.assertIn("node scripts/v3/convert_v3.mjs", script)
        self.assertIn("::stop-commands::", script)
        self.assertIn("JANKARA_TESTING=1", script)
        # 時計の確かめも打ち切りで包む。ログの切り方は文字数（cut -c はバイトで切る）
        self.assertEqual(script.count("timeout -k 5 60 "), 2)
        self.assertNotIn("cut -c", script)
        self.assertIn('errors="replace"', script)

    def test_issue_is_written_updated_and_closed_like_the_other_workflows(self):
        script = step_script(self.NAME, "Report failures and recovery")
        block = step_block(self.NAME, "Report failures and recovery")
        self.assertNotIn("${{", script)
        self.assertIn("if: always()", block)
        self.assertIn("FUTURE_OUTCOME: ${{ steps.future.outcome }}", block)
        self.assertIn(f"title='{self.TITLE}'", script)
        self.assertIn('gh_retry issue create --title "$title"', script)
        self.assertIn('gh_retry issue comment "$current"', script)
        self.assertIn('gh issue close "$number" --reason completed', script)
        # 通った週に閉じるのは、試験の手順が成功したとき（流せなかった週は通ったとは扱わない）
        self.assertIn('"$FUTURE_OUTCOME" == "success"', script)
        self.assertIn("README", workflow_text(self.NAME))

    # ---- 報告の段（gh の代わりの記録するだけの gh で流す） ----

    def run_report(self, outcome: str, *, summary: str | None, open_issue: str = "", incomplete: bool = False,
                   gh_fail: str = "", gh_fail_once: str = "") -> tuple[int, str, str]:
        """「Report failures and recovery」の手順を、ワークフローと同じ bash -eo pipefail で流す。(終了コード, gh の呼ばれ方と本文, 出力) を返す。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "future").mkdir()
            if summary is not None:
                (root / "future" / "summary.md").write_text(summary, encoding="utf-8", newline="\n")
            if incomplete:
                (root / "future" / "incomplete").write_text("", encoding="utf-8")
            log, listing = root / "gh.log", root / "list.txt"
            listing.write_text(open_issue + ("\n" if open_issue else ""), encoding="utf-8", newline="\n")
            fake = root / "bin"
            fake.mkdir()
            (fake / "gh").write_text(
                "#!/bin/bash\n"
                f'echo "gh $*" >> "{log.as_posix()}"\n'
                'key="$2"\n'
                f'if [[ " ${{FAKE_GH_FAIL:-}} " == *" $key "* ]]; then exit 1; fi\n'
                f'if [[ " ${{FAKE_GH_FAIL_ONCE:-}} " == *" $key "* && ! -f "{root.as_posix()}/once_$key" ]]; then touch "{root.as_posix()}/once_$key"; exit 1; fi\n'
                f'if [[ "$1 $2" == "issue list" ]]; then cat "{listing.as_posix()}"; fi\n'
                'for ((i = 1; i <= $#; i++)); do if [[ "${!i}" == "--body-file" ]]; then j=$((i + 1)); '
                f'cat "${{!j}}" >> "{log.as_posix()}"; fi; done\n', encoding="utf-8", newline="\n")
            (fake / "gh").chmod(0o755)
            env = {**os.environ, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}", "RUNNER_TEMP": root.as_posix(),
                   "GITHUB_REPOSITORY": "o/r", "GITHUB_RUN_ID": "7", "FUTURE_OUTCOME": outcome, "GH_RETRY_WAIT": "0",
                   "FAKE_GH_FAIL": gh_fail, "FAKE_GH_FAIL_ONCE": gh_fail_once}
            proc = subprocess.run([BASH, "--noprofile", "--norc", "-eo", "pipefail", "-c", step_script(self.NAME, "Report failures and recovery")],
                                  capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, env=env)
            return proc.returncode, (log.read_text(encoding="utf-8") if log.exists() else ""), proc.stdout + proc.stderr

    FAILED_SUMMARY = ("## 日数ごとの結果\n\n- +7 日（2026-12-17 ごろ）: 落ちた試験の段: python（1）。\n\n## 落ちた試験\n\n"
                      "### +7 日（2026-12-17 ごろ）: python（終了コード 1）\n\n落ちた試験:\n\n- `FAIL: test_x (t.T.test_x)`\n")
    UNRUN_SUMMARY = ("## 日数ごとの結果\n\n- +7 日（2026-12-17 ごろ）: 流せなかった: clock。\n\n## 流せなかったもの\n\n"
                     "### +7 日（2026-12-17 ごろ）: clock\n\n流せませんでした: 時計がずれていません\n")

    def test_failure_creates_the_issue_and_a_second_week_adds_to_it(self):
        code, sent, _ = self.run_report("failure", summary=self.FAILED_SUMMARY)
        self.assertEqual(code, 0)
        self.assertIn("gh issue create --title [Data CI] 先の日付で落ちる試験 --body-file", sent)
        self.assertIn("FAIL: test_x (t.T.test_x)", sent)
        self.assertIn("https://github.com/o/r/actions/runs/7", sent)
        self.assertIn("落ちた試験があります", sent)
        self.assertNotIn("issue close", sent)
        code, sent, _ = self.run_report("failure", summary=self.FAILED_SUMMARY, open_issue="12")
        self.assertIn("gh issue comment 12 --body-file", sent)
        self.assertNotIn("issue create", sent)
        # 開いた issue が 2 つあるとき、追記は最初の 1 つだけ
        code, sent, _ = self.run_report("failure", summary=self.FAILED_SUMMARY, open_issue="30\n12")
        self.assertIn("gh issue comment 30 --body-file", sent)
        self.assertNotIn("comment 12", sent)

    def test_a_week_with_only_unrun_things_is_worded_differently_and_does_not_close(self):
        code, sent, _ = self.run_report("failure", summary=self.UNRUN_SUMMARY, open_issue="12")
        self.assertEqual(code, 0)
        self.assertIn("gh issue comment 12 --body-file", sent)
        self.assertIn("流せなかったものがあります（落ちた試験は見つかっていません）", sent)
        self.assertNotIn("落ちた試験があります", sent)
        self.assertNotIn("落ちる可能性", sent)
        self.assertNotIn("issue close", sent)
        # 両方あるとき: 落ちた試験の前書きに、流せなかったものがあることを足す
        both = self.FAILED_SUMMARY + "\n## 流せなかったもの\n\n### x\n"
        _, sent, _ = self.run_report("failure", summary=both)
        self.assertIn("落ちた試験があります", sent)
        self.assertIn("流せなかった日数・段もあります", sent)

    def test_the_list_of_days_comes_first_and_survives_the_size_limit(self):
        summary = self.FAILED_SUMMARY + "x" * 30000 + "\n"
        _, sent, _ = self.run_report("failure", summary=summary)
        self.assertIn("## 日数ごとの結果", sent)
        self.assertLess(len(sent), 20000 + 5000)

    def test_a_week_that_stopped_halfway_says_so(self):
        _, sent, _ = self.run_report("failure", summary=self.FAILED_SUMMARY, incomplete=True)
        self.assertIn("全部の日数を流し終えていません", sent)
        _, sent, _ = self.run_report("failure", summary=None, incomplete=True)
        self.assertIn("全部の日数を流し終えていません", sent)
        self.assertIn("流せませんでした", sent)

    def test_a_clean_week_closes_every_open_issue_and_otherwise_does_nothing(self):
        code, sent, _ = self.run_report("success", summary=None, open_issue="12")
        self.assertEqual(code, 0)
        self.assertIn("gh issue comment 12 --body 先の日付（7・35・100 日後）でも、全部の試験が通りました", sent)
        self.assertIn("gh issue close 12 --reason completed", sent)
        # 同じ題の開いた issue が 2 つあれば、2 つとも閉じる（追記は最初の 1 つ）
        _, sent, _ = self.run_report("success", summary=None, open_issue="30\n12")
        self.assertIn("gh issue close 30 --reason completed", sent)
        self.assertIn("gh issue close 12 --reason completed", sent)
        self.assertEqual(sent.count("gh issue comment"), 1)
        _, sent, _ = self.run_report("success", summary=None)
        self.assertNotIn("issue create", sent)
        self.assertNotIn("issue close", sent)

    def test_a_clean_week_does_not_turn_red_when_gh_fails(self):
        for fail in ("list", "comment", "close"):
            with self.subTest(fail=fail):
                code, sent, output = self.run_report("success", summary=None, open_issue="12", gh_fail=fail)
                self.assertEqual(code, 0, output)
                self.assertIn("::warning::", output)
        code, sent, _ = self.run_report("success", summary=None, open_issue="12", gh_fail="list")
        self.assertNotIn("issue close", sent)

    def test_writing_a_failure_is_retried_once_and_then_turns_red(self):
        code, sent, output = self.run_report("failure", summary=self.FAILED_SUMMARY, gh_fail_once="create")
        self.assertEqual(code, 0, output)
        self.assertEqual(sent.count("gh issue create"), 2)
        code, sent, output = self.run_report("failure", summary=self.FAILED_SUMMARY, open_issue="12", gh_fail_once="comment")
        self.assertEqual(code, 0, output)
        self.assertEqual(sent.count("gh issue comment 12"), 2)
        for fail in ("create", "list"):
            with self.subTest(fail=fail):
                code, sent, output = self.run_report("failure", summary=self.FAILED_SUMMARY, gh_fail=fail)
                self.assertNotEqual(code, 0)
                self.assertIn("::error::", output)
        code, _, _ = self.run_report("failure", summary=self.FAILED_SUMMARY, open_issue="12", gh_fail="comment")
        self.assertNotEqual(code, 0)

    def test_a_week_that_could_not_run_is_not_counted_as_passed(self):
        for outcome in ("failure", "skipped", "cancelled"):
            with self.subTest(outcome=outcome):
                _, sent, _ = self.run_report(outcome, summary=None, open_issue="12")
                self.assertIn("gh issue comment 12 --body-file", sent)
                self.assertIn("流せませんでした", sent)
                self.assertNotIn("issue close", sent)
        self.assertIn("gh issue create", self.run_report("skipped", summary=None)[1])

    # ---- scripts/future_tests.sh 自身（小さな写しと偽の faketime で流す） ----

    FAKE_SOURCES = {
        "scripts/convert.mjs": (
            "const fail = (process.env.FAKE_FAIL || '').split(/\\s+/);\n"
            "console.log(`convert (+${process.env.FUTURE_D})`);\n"
            "if (fail.includes(`convert@${process.env.FUTURE_D}`)) { console.log('convert failed'); process.exit(1); }\n"),
        "scripts/v3/convert_v3.mjs": (
            "const fail = (process.env.FAKE_FAIL || '').split(/\\s+/);\n"
            "console.log(`v3 convert (+${process.env.FUTURE_D})`);\n"
            "if (fail.includes(`v3-convert@${process.env.FUTURE_D}`)) { console.log('::error::v3 convert failed'); process.exit(2); }\n"),
        "tests/test_a.py": (
            "import os\nimport unittest\n\nFAIL = os.environ.get('FAKE_FAIL', '').split()\nDAYS = os.environ.get('FUTURE_D')\n\n\n"
            "class A(unittest.TestCase):\n    def test_a(self):\n"
            "        if f'python@{DAYS}' in FAIL:\n"
            "            noise = ['~~~~~~ six tildes', '@octocat should not be pinged', '長い日本語の行' * 120]\n"
            "            self.fail('\\n'.join(noise if os.environ.get('FAKE_NOISE') else ['python failed']))\n"),
        "tests/test_v3_a.py": (
            "import os\nimport unittest\n\nFAIL = os.environ.get('FAKE_FAIL', '').split()\nDAYS = os.environ.get('FUTURE_D')\n\n\n"
            "class V(unittest.TestCase):\n    def test_gate(self):\n"
            "        self.assertEqual(os.environ.get('V3_GATE'), '1')\n"
            "        self.assertNotIn(f'v3-python@{DAYS}', FAIL)\n"),
        "tests/a.test.mjs": (
            "import test from 'node:test';\nimport assert from 'node:assert';\n"
            "const fail = (process.env.FAKE_FAIL || '').split(/\\s+/);\n"
            "test('a fails on a chosen day', () => {\n"
            "  assert.ok(!fail.includes(`node@${process.env.FUTURE_D}`), 'NODE_FAILURE_DETAIL_LINE');\n"
            "});\n"
            "for (let i = 0; i < 80; i += 1) test(`padding ${i}`, () => {});\n"),
        "tests/v3_a.test.mjs": (
            "import test from 'node:test';\nimport assert from 'node:assert';\n"
            "const fail = (process.env.FAKE_FAIL || '').split(/\\s+/);\n"
            "test('v3 a', () => {\n"
            "  if (process.env.V3_GATE === '1') assert.ok(!fail.includes(`v3-node@${process.env.FUTURE_D}`), 'V3_NODE_FAILURE');\n"
            "});\n"),
    }

    def run_future(self, *, faketime: str = "shift", days: str | None = "7", fail: str = "", noise: bool = False,
                   drop: tuple[str, ...] = ()) -> SimpleNamespace:
        """scripts/future_tests.sh を、小さな写し（偽の段）と偽の faketime で流す。faketime は shift（python と node の時計だけずらす）・
        noop（ずらさない）・exit0（何も流さず 0）・absent（無い）。drop は写しから外す偽の段のファイル。"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            repo = tmp_path / "repo"
            for name, text in self.FAKE_SOURCES.items():
                if name in drop:
                    continue
                path = repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8", newline="\n")
            for name in ("data", "schema"):
                (repo / name).mkdir()
                (repo / name / "x.txt").write_text("x\n", encoding="utf-8")
            script = (ROOT / "scripts" / "future_tests.sh").read_text(encoding="utf-8")
            (repo / "scripts" / "future_tests.sh").write_text(script, encoding="utf-8", newline="\n")
            fake = tmp_path / "fake"
            fake.mkdir()
            shifts = {
                "shift": '[ "$1" = "-f" ] || exit 2\nspec=$2; shift 2\ndays=${spec#+}; days=${days%d}\nexport FAKE_SHIFT_DAYS=$days\nexec "$@"\n',
                "noop": "shift 2\nexec \"$@\"\n",
                "exit0": "exit 0\n",
            }
            if faketime in shifts:
                (fake / "faketime").write_text("#!/bin/bash\n" + shifts[faketime], encoding="utf-8", newline="\n")
                (fake / "faketime").chmod(0o755)
            (fake / "sitecustomize.py").write_text(
                "import os, time\n_real = time.time\n"
                "time.time = lambda: _real() + float(os.environ.get('FAKE_SHIFT_DAYS', '0')) * 86400\n", encoding="utf-8", newline="\n")
            (fake / "shift.mjs").write_text(
                "const real = Date.now;\nconst days = Number(process.env.FAKE_SHIFT_DAYS || '0');\n"
                "Date.now = () => real() + days * 86400 * 1000;\n", encoding="utf-8", newline="\n")
            out = tmp_path / "out"
            env = {key: value for key, value in os.environ.items() if key not in ("GITHUB_ACTIONS", "V3_GATE", "FUTURE_DAYS")}
            env.update({
                "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}",
                "PYTHONPATH": str(fake), "NODE_OPTIONS": f"--import {(fake / 'shift.mjs').as_uri()}",
                "PYTHONIOENCODING": "utf-8", "FAKE_FAIL": fail, "FAKE_NOISE": "1" if noise else "",
                "FUTURE_FAKETIME": "no-such-faketime-for-the-test" if faketime == "absent" else "faketime",
            })
            if days is not None:
                env["FUTURE_DAYS"] = days
            proc = subprocess.run([BASH, "scripts/future_tests.sh", out.as_posix()], cwd=repo, capture_output=True, timeout=600,
                                  env=env)
            result = SimpleNamespace(code=proc.returncode, output=proc.stdout.decode("utf-8", errors="replace") + proc.stderr.decode("utf-8", errors="replace"),
                                     summary=None, status={}, incomplete=(out / "incomplete").exists())
            if (out / "summary.md").exists():
                result.summary = (out / "summary.md").read_bytes().decode("utf-8")  # 厳密に読む（壊れた UTF-8 なら落ちる）
            for day_dir in sorted(out.glob("d[0-9]*")):
                lines = (day_dir / "status").read_text(encoding="utf-8").splitlines() if (day_dir / "status").exists() else []
                result.status[day_dir.name] = {line.split()[0]: line.split(maxsplit=1)[1] for line in lines if line.strip()}
            return result

    def test_script_all_green_exits_0_without_a_summary(self):
        result = self.run_future(days="7")
        self.assertEqual(result.code, 0, result.output)
        self.assertIsNone(result.summary)
        self.assertFalse(result.incomplete)
        self.assertEqual(result.status["d7"], {name: "0" for name in ("convert", "python", "node", "v3-python", "v3-node", "v3-convert")})

    def test_script_a_failing_stage_exits_1_and_the_other_stages_and_days_still_run(self):
        result = self.run_future(days="7 35", fail="python@35 node@35 v3-python@35 v3-convert@7", noise=True)
        self.assertEqual(result.code, 1, result.output)
        self.assertEqual(result.status["d35"]["python"], "1")
        self.assertEqual(result.status["d35"]["node"], "1")
        self.assertEqual(result.status["d35"]["v3-python"], "1")
        self.assertEqual(result.status["d35"]["convert"], "0")
        self.assertEqual(result.status["d35"]["v3-convert"], "0")
        self.assertEqual(result.status["d7"]["v3-convert"], "2")
        self.assertEqual(result.status["d7"]["python"], "0")
        summary = result.summary
        self.assertTrue(summary.startswith("## 日数ごとの結果"), summary[:80])
        head = summary.split("## 落ちた試験", 1)[0]
        self.assertIn("+35 日", head)
        self.assertIn("python（1）", head)
        self.assertIn("v3-convert（2）", head)
        self.assertNotIn("## 流せなかったもの", summary)
        # node の失敗の中身（not ok の直後）が載る（後ろに通った試験が 80 件続いても）
        self.assertIn("NODE_FAILURE_DETAIL_LINE", summary)
        # 出力に ~~~~~~・@名前・長い日本語の行があっても、囲みが壊れず（行頭が ~ の行が無い）、@名前が通知にならず、UTF-8 として正しい
        self.assertNotRegex(summary, r"(?m)^\s*~~~")
        self.assertIn("six tildes", summary)
        self.assertNotIn("@octocat", summary)
        self.assertIn("@\u200boctocat", summary)
        self.assertLessEqual(max(len(line) for line in summary.splitlines()), 4 + 400 + 2)
        self.assertNotIn("\ufffd", summary)

    def test_script_a_clock_that_does_not_move_exits_2_as_not_run(self):
        result = self.run_future(faketime="noop", days="7")
        self.assertEqual(result.code, 2, result.output)
        self.assertEqual(list(result.status["d7"]), ["clock"])
        self.assertTrue(result.status["d7"]["clock"].startswith("NA "))
        self.assertIn("## 流せなかったもの", result.summary)
        self.assertNotIn("## 落ちた試験", result.summary)
        self.assertIn("流せなかった", result.summary.split("## 流せなかったもの")[0])

    def test_script_a_faketime_that_runs_nothing_and_exits_0_is_not_counted_as_passed(self):
        result = self.run_future(faketime="exit0", days="7 35")
        self.assertEqual(result.code, 2, result.output)
        for day in ("d7", "d35"):
            self.assertEqual(list(result.status[day]), ["run"])
            self.assertTrue(result.status[day]["run"].startswith("NA "))
        self.assertIn("## 流せなかったもの", result.summary)

    def test_script_without_faketime_or_days_exits_2(self):
        result = self.run_future(faketime="absent", days="7")
        self.assertEqual(result.code, 2, result.output)
        self.assertIsNone(result.summary)
        result = self.run_future(days="  ")
        self.assertEqual(result.code, 2, result.output)
        self.assertIsNone(result.summary)
        self.assertEqual(result.status, {})
        result = self.run_future(days="7x")
        self.assertEqual(result.code, 2, result.output)

    def test_script_does_not_count_zero_tests_as_passed(self):
        # python の関門の集合が 0 件（unittest は 0 件でも成功で終わる）
        result = self.run_future(days="7", drop=("tests/test_a.py",))
        self.assertEqual(result.code, 2, result.output)
        self.assertTrue(result.status["d7"]["python"].startswith("NA "), result.status)
        self.assertIn("0 件", result.status["d7"]["python"])
        self.assertEqual(result.status["d7"]["node"], "0")
        # node の試験が 0 件（node:test は 0 件でも成功で終わる。v3 の写しの中の node も同じ）
        result = self.run_future(days="7", drop=("tests/a.test.mjs", "tests/v3_a.test.mjs"))
        self.assertEqual(result.code, 2, result.output)
        self.assertTrue(result.status["d7"]["node"].startswith("NA "), result.status)
        self.assertTrue(result.status["d7"]["v3-node"].startswith("NA "), result.status)
        self.assertEqual(result.status["d7"]["python"], "0")
        # v3 の python の試験が 0 件
        result = self.run_future(days="7", drop=("tests/test_v3_a.py",))
        self.assertIn(result.code, (1, 2), result.output)
        self.assertNotEqual(result.status["d7"]["v3-python"], "0")

    def test_script_a_failure_and_something_not_run_in_the_same_week_exits_1(self):
        result = self.run_future(days="7", fail="node@7", drop=("tests/test_a.py",))
        self.assertEqual(result.code, 1, result.output)
        self.assertIn("## 落ちた試験", result.summary)
        self.assertIn("## 流せなかったもの", result.summary)


PROXY_TITLE = "[Data CI] プロキシにつながらない"
PROXY_SCRIPT = ROOT / "scripts" / "report_proxy.sh"
# 3 つのワークフローの「Configure crawl proxy」のジョブ、報告の段のジョブ、段の env の値
PROXY_CONFIGURE = {"refresh.yml": "update", "ocr.yml": "plan", "round1-b30.yml": "update"}
PROXY_REPORT = {
    "refresh.yml": ("update", "steps.proxy.outputs"),
    "ocr.yml": ("monitor", "needs.plan.outputs"),
    "round1-b30.yml": ("proxy-alert", "needs.update.outputs"),
}


def named_step(job: dict, name: str) -> dict:
    return next(step for step in job["steps"] if step.get("name") == name)


class ProxyNoticeShapeTests(unittest.TestCase):
    """U-10: プロキシにつながらなかった回の知らせの段が、3 つのワークフローに正しく付いている（通信はしない）"""

    def test_configure_step_has_the_id_the_report_reads(self):
        for workflow, job in PROXY_CONFIGURE.items():
            with self.subTest(workflow=workflow):
                step = named_step(load_workflow(workflow)["jobs"][job], "Configure crawl proxy")
                self.assertEqual(step.get("id"), "proxy")

    def test_report_step_in_each_workflow(self):
        for workflow, (job, source) in PROXY_REPORT.items():
            with self.subTest(workflow=workflow):
                step = named_step(load_workflow(workflow)["jobs"][job], "Report proxy trouble")
                self.assertEqual(step.get("if"), "always()")
                self.assertEqual(step.get("shell"), "bash")
                self.assertEqual(step.get("run"), "bash scripts/report_proxy.sh")
                self.assertNotIn("continue-on-error", step)
                self.assertEqual(step["env"], {
                    "GH_TOKEN": "${{ github.token }}",
                    "GH_REPO": "${{ github.repository }}",
                    "PROXY_STATE": "${{ %s.proxy }}" % source,
                    "PROXY_NOTE": "${{ %s.proxy_note }}" % source,
                })
                # SEC-04: 値は env で渡し、run: の中に ${{ }} を展開しない
                self.assertNotIn("${{", step["run"])

    def test_report_step_is_not_one_of_the_conditions_that_fail_the_run(self):
        for workflow, fail_step in (("refresh.yml", "Fail run when a step failed"),
                                    ("ocr.yml", "Fail when OCR or delivery is unhealthy")):
            with self.subTest(workflow=workflow):
                job = load_workflow(workflow)["jobs"][PROXY_REPORT[workflow][0]]
                names = [step.get("name") for step in job["steps"]]
                report, fail = names.index("Report proxy trouble"), names.index(fail_step)
                before = "Report quarantined shops" if workflow == "refresh.yml" else "Report v3 notices"
                self.assertLess(names.index(before), report)
                self.assertLess(report, fail)
                condition = named_step(job, fail_step)["if"]
                self.assertNotIn("proxy", condition)
                self.assertNotIn("Report proxy trouble", condition)
                self.assertNotIn("id", named_step(job, "Report proxy trouble"), "id が無ければ条件に入れられない")

    def test_ocr_plan_and_round1_update_pass_the_result_through_job_outputs(self):
        passed = {"proxy": "${{ steps.proxy.outputs.proxy }}", "proxy_note": "${{ steps.proxy.outputs.proxy_note }}"}
        plan = load_workflow("ocr.yml")["jobs"]["plan"]
        self.assertEqual(plan["outputs"], {"shards": "${{ steps.plan.outputs.shards }}", **passed})
        self.assertEqual(load_workflow("round1-b30.yml")["jobs"]["update"]["outputs"],
                         {"lock_confirm": "${{ steps.lock_confirm.outcome }}", **passed})

    def test_round1_alert_job_has_only_the_permissions_it_needs(self):
        document = load_workflow("round1-b30.yml")
        job = document["jobs"]["proxy-alert"]
        self.assertEqual(job["needs"], "update")
        self.assertEqual(job["if"], "always() && needs.update.result != 'skipped'")
        self.assertEqual(job["runs-on"], "ubuntu-latest")
        self.assertEqual(job["timeout-minutes"], 5)
        self.assertEqual(job["permissions"], {"contents": "read", "issues": "write"})
        checkout = job["steps"][0]
        self.assertTrue(str(checkout["uses"]).startswith("actions/checkout@v5"))
        self.assertIs(checkout["with"]["persist-credentials"], False)
        self.assertEqual([step.get("name") for step in job["steps"][1:]], ["Report proxy trouble"])
        # update の権限・条件は変えない（issues: write は足さない）
        self.assertNotIn("permissions", document["jobs"]["update"])
        self.assertEqual(document["permissions"], {"contents": "write"})
        self.assertEqual(document["jobs"]["update"]["if"], "needs.gate.outputs.crawl == 'yes'")
        self.assertEqual(document["jobs"]["update"]["timeout-minutes"], 35)

    def test_script_is_lf_and_never_fails_the_run(self):
        raw = PROXY_SCRIPT.read_bytes()
        # どの環境で取り出しても LF（.gitattributes で決めてある。CRLF だと bash で動かない）
        self.assertNotIn(b"\r", raw)
        self.assertIn("scripts/report_proxy.sh text eol=lf",
                      (ROOT / ".gitattributes").read_text(encoding="utf-8").splitlines())
        text = raw.decode("utf-8")
        self.assertTrue(text.startswith("#!/usr/bin/env bash\n"))
        self.assertIn("set -uo pipefail", text)
        self.assertNotIn("set -e", text)
        self.assertNotIn("${{", text)


@unittest.skipUnless(BASH, "bash が要ります")
class ProxyNoticeTests(unittest.TestCase):
    """scripts/report_proxy.sh を、偽の gh で動かす。本物の gh・GitHub には触れない（PATH の先頭の偽物を、流す前に確かめる）"""

    # 偽の gh: 呼び方を calls.txt に 1 行（先頭 3 語）、引数を 1 行ずつ args-N.txt、--body と --title を body-N.txt・title-N.txt に残す。
    # issue list と issue view は、試験が置いたファイルの中身を返す（--jq を通した後の形）。
    # FAKE_GH_FAIL を付けると全部、FAKE_GH_FAIL_ON="issue create" のように付けるとその呼び方だけ、記録して失敗する
    FAKE_GH = r'''#!/usr/bin/env bash
if [[ "${1:-}" == "--version" ]]; then echo fake-gh; exit 0; fi
dir="@TEMP@"
printf '%s %s %s\n' "${1:-}" "${2:-}" "${3:-}" >> "$dir/calls.txt"
n="$(wc -l < "$dir/calls.txt")"
n="${n// /}"
printf '%s\n' "$@" > "$dir/args-$n.txt"
args=("$@")
for ((i = 0; i + 1 < ${#args[@]}; i++)); do
  if [[ "${args[i]}" == "--body" ]]; then printf '%s' "${args[i+1]}" > "$dir/body-$n.txt"; fi
  if [[ "${args[i]}" == "--title" ]]; then printf '%s' "${args[i+1]}" > "$dir/title-$n.txt"; fi
done
if [[ -n "${FAKE_GH_FAIL:-}" || "${FAKE_GH_FAIL_ON:-}" == "${1:-} ${2:-}" ]]; then echo "gh: HTTP 502" >&2; exit 1; fi
if [[ "${1:-} ${2:-}" == "issue list" && -f "$dir/list.txt" ]]; then cat "$dir/list.txt"; fi
if [[ "${1:-} ${2:-}" == "issue view" && -f "$dir/view.txt" ]]; then cat "$dir/view.txt"; fi
exit 0
'''
    RUN_URL = "https://github.com/o/r/actions/runs/42"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        fake = self.temp / "bin"
        fake.mkdir()
        (fake / "gh").write_text(self.FAKE_GH.replace("@TEMP@", self.temp.as_posix()), encoding="utf-8", newline="\n")
        (fake / "gh").chmod(0o755)
        base = {key: value for key, value in os.environ.items()
                if not key.startswith(("PROXY_", "GH_", "GITHUB_", "FAKE_GH"))}
        self.env = {**base, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}", "GH_TOKEN": "fake", "GH_REPO": "o/r",
                    "GITHUB_REPOSITORY": "o/r", "GITHUB_RUN_ID": "42", "GITHUB_WORKFLOW": "Refresh"}
        # 流す前に、bash の `gh` が PATH の先頭の偽物を指すことを確かめる（本物の gh を呼ばない）
        found = subprocess.run([BASH, "-c", "command -v gh; gh --version"], capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=60, env=self.env)
        lines = found.stdout.splitlines()
        self.assertEqual(len(lines), 2, found.stdout + found.stderr)
        self.assertIn(self.temp.name, lines[0], f"gh が偽物を指していません: {lines[0]}")
        self.assertEqual(lines[1], "fake-gh")
        self.assertEqual(self.calls(), [], "確認の gh --version は記録に残さない")

    def run_script(self, state: str | None, note: str = "", *, open_issues: tuple[str, ...] = (), last: str | None = None,
                   **env) -> subprocess.CompletedProcess:
        for path in self.temp.glob("*-*.txt"):
            path.unlink()
        for path in (self.temp / "calls.txt", self.temp / "list.txt", self.temp / "view.txt"):
            path.unlink(missing_ok=True)
        if open_issues:
            (self.temp / "list.txt").write_text("\n".join(open_issues) + "\n", encoding="utf-8", newline="\n")
        if last is not None:
            (self.temp / "view.txt").write_text(last, encoding="utf-8", newline="")
        run_env = {**self.env, "PROXY_NOTE": note, **env}
        if state is not None:
            run_env["PROXY_STATE"] = state
        proc = subprocess.run([BASH, "scripts/report_proxy.sh"], cwd=ROOT, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=60, env=run_env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return proc

    def calls(self) -> list[str]:
        path = self.temp / "calls.txt"
        return [line.strip() for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def read(self, kind: str, number: int) -> str:
        return (self.temp / f"{kind}-{number}.txt").read_bytes().decode("utf-8")

    @staticmethod
    def marker(week: str) -> str:
        return f"<!-- proxy-notice: week={week}; -->"

    @staticmethod
    def this_week() -> str:
        year, week, _ = datetime.now(timezone.utc).isocalendar()
        return f"{year}-W{week:02d}"

    def previous(self, week: str) -> str:
        # issue に残る本文（GitHub が返す形は CRLF のことがある）
        return f"プロキシにつながらない知らせです\r\n\r\n{self.marker(week)}\r\n"

    def test_empty_or_none_or_unknown_state_does_not_call_gh(self):
        for state in (None, "", "none", "DOWN", "yes", "ok "):
            with self.subTest(state=state):
                proc = self.run_script(state, "http: ProxyError", open_issues=("7",))
                self.assertEqual(self.calls(), [])
                self.assertTrue(proc.stdout.strip(), "1 行はログを出す")
                if state in ("DOWN", "yes", "ok "):
                    self.assertIn("::warning::", proc.stdout)
                else:
                    self.assertNotIn("::warning::", proc.stdout)

    def test_down_without_an_open_issue_creates_one(self):
        note = "http: ProxyError / socks5h: ConnectTimeout"
        proc = self.run_script("down", note, PROXY_NOTICE_WEEK="2026-W50")
        self.assertEqual(self.calls(), ["issue list --state", "issue create --title"])
        self.assertEqual(self.read("title", 2), PROXY_TITLE)
        body = self.read("body", 2)
        self.assertIn(self.marker("2026-W50"), body)
        self.assertIn("ワークフロー: Refresh", body)
        self.assertIn(f"実行ログ: {self.RUN_URL}", body)
        self.assertIn(f"方式ごとの結果: {note}", body)
        for text in ("http・socks5h のどちらの方式も通りませんでした", "直接つなぎました（巡回は止めていません）",
                     "403", "48 時間 → 7 日 → 30 日", "README", "持ち主が確かめてください", "Proxy probe",
                     "PROXY_USERNAME・PROXY_TOKEN・PROXY_ENDPOINT", "自動で閉じます", "週に 1 回だけ書き足します"):
            self.assertIn(text, body)
        self.assertEqual(body.count("<!--"), 1)
        self.assertTrue(body.rstrip("\n").endswith(self.marker("2026-W50")))
        self.assertIn(f"::warning::プロキシにつながりませんでした。issue「{PROXY_TITLE}」に書きます", proc.stdout)
        # 一覧は開いている issue だけ（100 件まで）
        args = self.read("args", 1).splitlines()
        self.assertEqual(args[:2], ["issue", "list"])
        self.assertIn("open", args)
        self.assertIn("100", args)
        self.assertIn(PROXY_TITLE, "\n".join(args))

    def assert_marker_of_the_current_week(self, before: str):
        # 週の変わり目（月曜 00:00 UTC）をまたいで流れても落ちない（流す前と後の週のどちらか）
        body = self.read("body", 2)
        self.assertTrue(any(self.marker(week) in body for week in {before, self.this_week()}), body)

    def test_week_defaults_to_the_current_iso_week(self):
        before = self.this_week()
        self.run_script("down", "http: ProxyError")
        self.assert_marker_of_the_current_week(before)

    def test_odd_notice_week_is_ignored(self):
        for value in ("2026-W5", "garbage", "2026-W50\nx", "26-W50", "2026-50", " 2026-W50", "2026-W501"):
            with self.subTest(value=value):
                before = self.this_week()
                self.run_script("down", "x", PROXY_NOTICE_WEEK=value)
                self.assert_marker_of_the_current_week(before)
        self.run_script("down", "x", PROXY_NOTICE_WEEK="2031-W07")
        self.assertIn(self.marker("2031-W07"), self.read("body", 2))

    def test_down_with_this_weeks_marker_writes_nothing(self):
        proc = self.run_script("down", "x", open_issues=("7",), last=self.previous("2026-W50"), PROXY_NOTICE_WEEK="2026-W50")
        self.assertEqual(self.calls(), ["issue list --state", "issue view 7"])
        self.assertNotIn("::warning::", proc.stdout, "書き足さない回は注記なし")
        self.assertIn("書き足しません", proc.stdout)

    def test_down_with_another_weeks_marker_adds_a_comment(self):
        self.run_script("down", "http: ProxyError", open_issues=("7",), last=self.previous("2026-W49"),
                        PROXY_NOTICE_WEEK="2026-W50")
        self.assertEqual(self.calls(), ["issue list --state", "issue view 7", "issue comment 7"])
        body = self.read("body", 3)
        self.assertIn(self.marker("2026-W50"), body)
        self.assertNotIn(self.marker("2026-W49"), body)
        self.assertIn(f"実行ログ: {self.RUN_URL}", body)

    def test_down_with_an_issue_that_has_no_marker_adds_a_comment(self):
        for last in ("プロキシの知らせではない本文\r\n", "", None):
            with self.subTest(last=last):
                self.run_script("down", "x", open_issues=("7",), last=last, PROXY_NOTICE_WEEK="2026-W50")
                self.assertEqual(self.calls(), ["issue list --state", "issue view 7", "issue comment 7"])

    def test_down_uses_the_first_of_several_open_issues(self):
        self.run_script("down", "x", open_issues=("9", "7"), last=self.previous("2026-W49"), PROXY_NOTICE_WEEK="2026-W50")
        self.assertEqual(self.calls(), ["issue list --state", "issue view 9", "issue comment 9"])

    def test_ok_closes_every_open_issue_with_the_same_title(self):
        proc = self.run_script("ok", "http: HTTP 204", open_issues=("9", "7"), GITHUB_WORKFLOW="Read price images")
        # 先に閉じてからコメントする（コメントだけ付いて開いたまま残さない）
        self.assertEqual(self.calls(), ["issue list --state", "issue close 9", "issue comment 9",
                                        "issue close 7", "issue comment 7"])
        for number in (3, 5):
            self.assertEqual(self.read("body", number), f"プロキシが通りました（Read price images）: {self.RUN_URL}")
        for number in (2, 4):
            self.assertEqual(self.read("args", number).split(), ["issue", "close", "9" if number == 2 else "7",
                                                                 "--reason", "completed"])
        self.assertNotIn("::warning::", proc.stdout)

    def test_ok_does_not_comment_when_the_close_failed(self):
        """閉じられなかった issue に「通りました」を書かない（開いたまま、同じ週に down に戻ると書き足さなくなるため）"""
        proc = self.run_script("ok", "x", open_issues=("9", "7"), FAKE_GH_FAIL_ON="issue close")
        self.assertEqual(self.calls(), ["issue list --state", "issue close 9", "issue close 7"])
        self.assertEqual(proc.stdout.count("::warning::"), 2)

    def test_two_markers_on_one_line_read_the_last_one(self):
        last = f"{self.marker('2026-W49')} を引用しました {self.marker('2026-W50')}\r\n"
        self.run_script("down", "x", open_issues=("7",), last=last, PROXY_NOTICE_WEEK="2026-W50")
        self.assertEqual(self.calls(), ["issue list --state", "issue view 7"])
        last = f"{self.marker('2026-W50')} を引用しました {self.marker('2026-W49')}\r\n"
        self.run_script("down", "x", open_issues=("7",), last=last, PROXY_NOTICE_WEEK="2026-W50")
        self.assertEqual(self.calls(), ["issue list --state", "issue view 7", "issue comment 7"])

    def test_ok_without_an_open_issue_only_lists(self):
        self.run_script("ok", "http: HTTP 204")
        self.assertEqual(self.calls(), ["issue list --state"])

    def test_gh_failures_do_not_fail_the_step(self):
        cases = (
            ("down", (), None, {"FAKE_GH_FAIL": "1"}, "issue list"),
            ("down", (), None, {"FAKE_GH_FAIL_ON": "issue create"}, "issue create"),
            ("down", ("7",), self.previous("2026-W49"), {"FAKE_GH_FAIL_ON": "issue view"}, "issue view"),
            ("down", ("7",), self.previous("2026-W49"), {"FAKE_GH_FAIL_ON": "issue comment"}, "issue comment"),
            ("ok", ("7",), None, {"FAKE_GH_FAIL": "1"}, "issue list"),
            ("ok", ("7",), None, {"FAKE_GH_FAIL_ON": "issue comment"}, "issue comment"),
            ("ok", ("7",), None, {"FAKE_GH_FAIL_ON": "issue close"}, "issue close"),
        )
        for state, issues, last, env, failed_call in cases:
            with self.subTest(state=state, fail=env, call=failed_call):
                proc = self.run_script(state, "x", open_issues=issues, last=last, PROXY_NOTICE_WEEK="2026-W50", **env)
                self.assertIn("::warning::", proc.stdout)
                self.assertIn("プロキシの知らせでは失敗にしません", proc.stdout)
                self.assertTrue(any(call.startswith(failed_call) for call in self.calls()), self.calls())

    def test_note_is_cleaned_and_cut(self):
        note = "http: ProxyError`x` <!-- @bob --> $(echo -n X) ${HOME}\nproxy=ok\r\n```\n| a | / socks5h: ConnectTimeout"
        self.run_script("down", note, GITHUB_WORKFLOW="A`b`<!--@c-->\nd", PROXY_NOTICE_WEEK="2026-W50")
        body = self.read("body", 2)
        for text in ("`", "@", "$(", "${", "|", "\r"):
            self.assertNotIn(text, body, text)
        self.assertEqual(body.count("<!--"), 1, "印は 1 つだけ（本文の中の <!-- は崩す）")
        self.assertEqual(body.count("-->"), 1)
        line = next(line for line in body.splitlines() if line.startswith("方式ごとの結果: "))
        # 改行は空白にし、許す文字（英数字・空白・: / , . _ -）だけを残す。$( ) は実行されず、文字として落ちる
        self.assertEqual(line, "方式ごとの結果: http: ProxyErrorx -- bob -- echo -n X HOME proxyok    a  / socks5h: ConnectTimeout")
        self.assertIn("ワークフロー: Ab!--c--d\n", body)

    def test_long_or_empty_note(self):
        self.run_script("down", "a" * 500, PROXY_NOTICE_WEEK="2026-W50")
        line = next(line for line in self.read("body", 2).splitlines() if line.startswith("方式ごとの結果: "))
        self.assertEqual(line, "方式ごとの結果: " + "a" * 200)
        for note in ("", "   ", "@`$()<>"):
            with self.subTest(note=note):
                self.run_script("down", note, PROXY_NOTICE_WEEK="2026-W50")
                self.assertIn("方式ごとの結果: （記録なし）\n", self.read("body", 2))


if __name__ == "__main__":
    unittest.main()
