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
                self.assertEqual(job["steps"][0], {"uses": "actions/checkout@v4"})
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
        self.assertEqual(set(load_workflow("round1-b30.yml")["jobs"]), {"gate", "update", "lock-alert"})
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
        self.assertEqual(job["needs"], "gate")
        self.assertEqual(job["if"], "always() && needs.gate.result != 'skipped'")
        self.assertEqual(job["permissions"], {"issues": "write"})
        self.assertEqual(len(job["steps"]), 1)
        self.assertNotIn("${{", job["steps"][0]["run"])
        self.assertEqual(job["steps"][0]["env"]["GATE_RESULT"], "${{ needs.gate.result }}")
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
        for later in (0, 1, 60, 6 * 3600 - 1):
            with self.subTest(later=later):
                taken, message = crawl_lock.acquire(self.clone(f"w{later}"), "origin", "refresh", self.NOW + later, other)
                self.assertFalse(taken)
                self.assertIn("6 時間", message)
                self.assertEqual(self.lock_on_origin()["run_id"], "111", "断られた実行は錠を書き換えない")
        taken, _ = crawl_lock.acquire(self.clone("w6h"), "origin", "refresh", self.NOW + 6 * 3600, other)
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
               "PYTHONIOENCODING": "utf-8", **environ}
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


class FutureTestsWorkflowTests(unittest.TestCase):
    """future-tests.yml（U-15）: 時計を先にずらして、毎日の関門と同じ試験を週に 1 回流す。公式サイトには接続しない・巡回しない・書かない。"""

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
        steps = next(iter(self.document()["jobs"].values()))["steps"]
        names = [step.get("name") for step in steps]
        install = steps[names.index("Install dependencies")]
        self.assertIn("sudo apt-get install -y faketime", install["run"])
        self.assertNotIn("faketime -f", install["run"])
        self.assertIn("pip install -r requirements.txt", install["run"])
        run = steps[names.index("Run tests with the clock moved forward")]
        self.assertEqual(run["id"], "future")
        self.assertEqual(run["run"], 'bash scripts/future_tests.sh "${RUNNER_TEMP}/future"')
        self.assertLess(names.index("Install dependencies"), names.index("Run tests with the clock moved forward"))
        # data-safety.yml と同じ版
        data_safety = load_workflow("data-safety.yml")["jobs"]["validate"]["steps"]
        for key in ("actions/setup-python@v5", "actions/setup-node@v4"):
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
        self.assertIn("stage v3-convert node scripts/v3/convert_v3.mjs", script)
        self.assertIn("::stop-commands::", script)
        self.assertIn("JANKARA_TESTING=1", script)

    def test_issue_is_written_updated_and_closed_like_the_other_workflows(self):
        script = step_script(self.NAME, "Report failures and recovery")
        block = step_block(self.NAME, "Report failures and recovery")
        self.assertNotIn("${{", script)
        self.assertIn("if: always()", block)
        self.assertIn("FUTURE_OUTCOME: ${{ steps.future.outcome }}", block)
        self.assertIn(f"title='{self.TITLE}'", script)
        self.assertIn("gh issue create --title", script)
        self.assertIn("gh issue comment", script)
        self.assertIn('gh issue close "$current" --reason completed', script)
        # 通った週に閉じるのは、試験の手順が成功したとき（流せなかった週は通ったとは扱わない）
        self.assertIn('elif [[ "$FUTURE_OUTCOME" == "success" ]]', script)
        self.assertIn("README", workflow_text(self.NAME))

        self.assertIn("README", workflow_text(self.NAME))

    def run_report(self, outcome: str, *, summary: str | None, open_issue: str = "") -> str:
        """「Report failures and recovery」の手順を、gh の代わりの記録するだけの gh で流して、呼ばれ方を返す。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "future").mkdir()
            if summary is not None:
                (root / "future" / "summary.md").write_text(summary, encoding="utf-8", newline="\n")
            log, listing = root / "gh.log", root / "list.txt"
            listing.write_text(open_issue + ("\n" if open_issue else ""), encoding="utf-8", newline="\n")
            fake = root / "bin"
            fake.mkdir()
            (fake / "gh").write_text(
                "#!/bin/bash\n"
                f'echo "gh $*" >> "{log.as_posix()}"\n'
                f'if [[ "$1 $2" == "issue list" ]]; then cat "{listing.as_posix()}"; fi\n'
                'for ((i = 1; i <= $#; i++)); do if [[ "${!i}" == "--body-file" ]]; then j=$((i + 1)); '
                f'cat "${{!j}}" >> "{log.as_posix()}"; fi; done\n', encoding="utf-8", newline="\n")
            (fake / "gh").chmod(0o755)
            env = {**os.environ, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}", "RUNNER_TEMP": root.as_posix(),
                   "GITHUB_REPOSITORY": "o/r", "GITHUB_RUN_ID": "7", "FUTURE_OUTCOME": outcome}
            proc = subprocess.run([BASH, "-c", step_script(self.NAME, "Report failures and recovery")], capture_output=True,
                                  text=True, encoding="utf-8", errors="replace", timeout=60, env=env)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            return log.read_text(encoding="utf-8") if log.exists() else ""

    def test_failure_creates_the_issue_and_a_second_week_adds_to_it(self):
        summary = "### +7 日（2026-12-17 ごろ）: python（終了コード 1）\n\n落ちた試験:\n\n- `FAIL: test_x (t.T.test_x)`\n"
        sent = self.run_report("failure", summary=summary)
        self.assertIn("gh issue create --title [Data CI] 先の日付で落ちる試験 --body-file", sent)
        self.assertIn("FAIL: test_x (t.T.test_x)", sent)
        self.assertIn("https://github.com/o/r/actions/runs/7", sent)
        self.assertNotIn("issue close", sent)
        sent = self.run_report("failure", summary=summary, open_issue="12")
        self.assertIn("gh issue comment 12 --body-file", sent)
        self.assertNotIn("issue create", sent)

    def test_a_clean_week_closes_the_open_issue_and_otherwise_does_nothing(self):
        sent = self.run_report("success", summary=None, open_issue="12")
        self.assertIn("gh issue comment 12 --body 先の日付（7・35・100 日後）でも、全部の試験が通りました", sent)
        self.assertIn("gh issue close 12 --reason completed", sent)
        sent = self.run_report("success", summary=None)
        self.assertNotIn("issue create", sent)
        self.assertNotIn("issue close", sent)

    def test_a_week_that_could_not_run_is_not_counted_as_passed(self):
        for outcome in ("failure", "skipped", "cancelled"):
            with self.subTest(outcome=outcome):
                sent = self.run_report(outcome, summary=None, open_issue="12")
                self.assertIn("gh issue comment 12 --body-file", sent)
                self.assertIn("流せませんでした", sent)
                self.assertNotIn("issue close", sent)
        self.assertIn("gh issue create", self.run_report("skipped", summary=None))


if __name__ == "__main__":
    unittest.main()
