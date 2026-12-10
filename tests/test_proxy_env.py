import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import proxy_env

SECRETS = {"PROXY_USERNAME": "user", "PROXY_TOKEN": "token", "PROXY_ENDPOINT": "203.0.113.5"}


class ProxyEnvTest(unittest.TestCase):
    def run_main(self, env, works=None, argv=()):
        with tempfile.TemporaryDirectory() as tmp:
            github_env = Path(tmp) / "env"
            env = {**env, "GITHUB_ENV": str(github_env)}
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(proxy_env, "works", works or (lambda url: (True, "HTTP 204"))), \
                    redirect_stdout(StringIO()) as out:
                code = proxy_env.main(list(argv))
            written = github_env.read_text(encoding="utf-8") if github_env.exists() else None
        return code, written, out.getvalue()

    def test_builds_url_and_escapes_credentials(self):
        url = proxy_env.proxy_url({**SECRETS, "PROXY_TOKEN": "a@b:c/d"}, "socks5h")
        self.assertEqual(url, "socks5h://user:a%40b%3Ac%2Fd@203.0.113.5:23900")

    def test_endpoint_host_strips_scheme_port_and_path(self):
        cases = {
            "203.0.113.5": "203.0.113.5",
            " 203.0.113.5\n": "203.0.113.5",
            "203.0.113.5:23900": "203.0.113.5",
            "http://203.0.113.5:23900/": "203.0.113.5",
            "socks5://user:pass@203.0.113.5:23900": "203.0.113.5",
            "proxy.example.com": "proxy.example.com",
            "2001:db8::1": "[2001:db8::1]",
            "[2001:db8::1]:23900": "[2001:db8::1]",
            "": "",
        }
        for value, host in cases.items():
            self.assertEqual(proxy_env.endpoint_host(value), host, value)

    def test_missing_secret_means_direct_connection(self):
        for missing in SECRETS:
            self.assertIsNone(proxy_env.proxy_url({**SECRETS, missing: " "}))

    def test_writes_crawl_proxy_not_https_proxy(self):
        code, written, out = self.run_main(SECRETS)
        self.assertEqual(code, 0)
        self.assertEqual(written, "CRAWL_PROXY=http://user:token@203.0.113.5:23900\n")
        self.assertIn("::add-mask::http://user:token@203.0.113.5:23900", out)

    def test_falls_back_to_socks_when_http_fails(self):
        code, written, _ = self.run_main(SECRETS, lambda url: (url.startswith("socks5h://"), "x"))
        self.assertEqual(code, 0)
        self.assertEqual(written, "CRAWL_PROXY=socks5h://user:token@203.0.113.5:23900\n")

    def test_unreachable_proxy_means_direct_connection(self):
        code, written, out = self.run_main(SECRETS, lambda url: (False, "ProxyError"))
        self.assertEqual(code, 0)
        self.assertIsNone(written)
        self.assertIn("::warning::", out)

    def test_require_fails_for_the_given_scheme(self):
        tried = []
        code, written, _ = self.run_main(SECRETS, lambda url: (tried.append(url) or False, "x"),
                                         ["--scheme", "socks5h", "--require"])
        self.assertEqual(code, 1)
        self.assertIsNone(written)
        self.assertEqual(tried, ["socks5h://user:token@203.0.113.5:23900"])

    def test_no_secrets_writes_nothing(self):
        code, written, _ = self.run_main({})
        self.assertEqual(code, 0)
        self.assertIsNone(written)


class ProxyOutputTest(unittest.TestCase):
    """段の出力（GITHUB_OUTPUT）の proxy=ok・down・none と proxy_note。通信はしない（works を差し替える）"""

    def run_main(self, env, works=None, argv=(), output="file", before=""):
        """output: "file"（GITHUB_OUTPUT に書く）・"none"（GITHUB_OUTPUT を付けない）・"dir"（書けない場所を指す）"""
        with tempfile.TemporaryDirectory() as tmp:
            github_env = Path(tmp) / "env"
            output_file = Path(tmp) / "output"
            output_file.write_text(before, encoding="utf-8", newline="")
            env = {**env, "GITHUB_ENV": str(github_env)}
            if output == "file":
                env["GITHUB_OUTPUT"] = str(output_file)
            elif output == "dir":
                env["GITHUB_OUTPUT"] = tmp
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(proxy_env, "works", works or (lambda url: (True, "HTTP 204"))), \
                    redirect_stdout(StringIO()) as out:
                code = proxy_env.main(list(argv))
            written = github_env.read_text(encoding="utf-8") if github_env.exists() else None
            text = output_file.read_text(encoding="utf-8")
        return code, written, text, out.getvalue()

    @staticmethod
    def values(text):
        return dict(line.split("=", 1) for line in text.splitlines())

    def test_ok_when_the_first_scheme_works(self):
        code, written, text, _ = self.run_main(SECRETS)
        self.assertEqual(code, 0)
        self.assertEqual(self.values(text), {"proxy": "ok", "proxy_note": "http: HTTP 204"})
        self.assertEqual(written, "CRAWL_PROXY=http://user:token@203.0.113.5:23900\n")

    def test_ok_after_http_failed_lists_both_schemes(self):
        reasons = {"http": (False, "ProxyError"), "socks5h": (True, "HTTP 204")}
        code, written, text, _ = self.run_main(SECRETS, lambda url: reasons[url.split("://")[0]])
        self.assertEqual(code, 0)
        self.assertEqual(self.values(text), {"proxy": "ok", "proxy_note": "http: ProxyError / socks5h: HTTP 204"})
        self.assertEqual(written, "CRAWL_PROXY=socks5h://user:token@203.0.113.5:23900\n")

    def test_down_when_no_scheme_works(self):
        reasons = {"http": (False, "ProxyError"), "socks5h": (False, "ConnectTimeout")}
        code, written, text, out = self.run_main(SECRETS, lambda url: reasons[url.split("://")[0]])
        self.assertEqual(code, 0, "巡回は直接つないで続ける")
        self.assertEqual(self.values(text),
                         {"proxy": "down", "proxy_note": "http: ProxyError / socks5h: ConnectTimeout"})
        self.assertIsNone(written)
        self.assertIn("::warning::プロキシにつながらないので、公式サイトへ直接つなぎます", out)

    def test_none_when_a_secret_is_missing(self):
        for missing in SECRETS:
            with self.subTest(missing=missing):
                code, written, text, out = self.run_main({**SECRETS, missing: ""})
                self.assertEqual(code, 0)
                self.assertEqual(self.values(text), {"proxy": "none", "proxy_note": ""})
                self.assertIsNone(written)
                self.assertIn("::notice::プロキシの Secrets がない", out)

    def test_note_has_no_url_user_token_or_endpoint(self):
        # works の本物は、例外の型の名前だけを理由にする。例外の文に URL・認証が入っていても出ない
        secrets = {"PROXY_USERNAME": "alice-user", "PROXY_TOKEN": "s3cr3t-tok", "PROXY_ENDPOINT": "198.51.100.77"}

        def refuse(url, **kwargs):
            raise requests.exceptions.ProxyError(f"Cannot connect to {kwargs['proxies']['https']}")

        with tempfile.TemporaryDirectory() as tmp:
            output_file = Path(tmp) / "output"
            env = {**secrets, "GITHUB_ENV": str(Path(tmp) / "env"), "GITHUB_OUTPUT": str(output_file)}
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch("requests.get", side_effect=refuse), \
                    redirect_stdout(StringIO()):
                code = proxy_env.main([])
            text = output_file.read_text(encoding="utf-8")
        self.assertEqual(code, 0)
        values = self.values(text)
        self.assertEqual(values["proxy"], "down")
        self.assertEqual(values["proxy_note"], "http: ProxyError / socks5h: ProxyError")
        for secret in ("alice-user", "s3cr3t-tok", "198.51.100.77", "23900", "://", "@"):
            self.assertNotIn(secret, text)

    def test_note_keeps_only_safe_characters_and_one_line(self):
        _, _, text, _ = self.run_main(SECRETS, lambda url: (False, "a\nproxy=ok\r<b>`x`@y$(z) " + "q" * 200))
        self.assertEqual(len(text.splitlines()), 2, text)
        values = self.values(text)
        self.assertEqual(values["proxy"], "down")
        for char in "<>`@$()\r":
            self.assertNotIn(char, values["proxy_note"])
        self.assertLess(len(values["proxy_note"]), 200)

    def test_appends_to_an_existing_output_file(self):
        _, _, text, _ = self.run_main(SECRETS, before="other=1\n")
        self.assertEqual(text, "other=1\nproxy=ok\nproxy_note=http: HTTP 204\n")

    def test_without_github_output_nothing_is_written_and_nothing_fails(self):
        for env in (SECRETS, {}):
            with self.subTest(secrets=bool(env)):
                code, _, text, _ = self.run_main(env, lambda url: (False, "ProxyError"), output="none")
                self.assertEqual(code, 0)
                self.assertEqual(text, "")
        code, written, text, _ = self.run_main(SECRETS, output="none")
        self.assertEqual((code, written, text), (0, "CRAWL_PROXY=http://user:token@203.0.113.5:23900\n", ""))

    def test_an_unwritable_output_does_not_change_the_exit_code(self):
        for env, works in ((SECRETS, None), (SECRETS, lambda url: (False, "ProxyError")), ({}, None)):
            with self.subTest(secrets=bool(env)):
                code, _, _, out = self.run_main(env, works, output="dir")
                self.assertEqual(code, 0)
                self.assertIn("段の出力を書けませんでした", out)

    def test_require_exit_codes_are_unchanged(self):
        down = lambda url: (False, "ProxyError")
        cases = (
            (SECRETS, None, 0, "ok"),
            (SECRETS, down, 1, "down"),
            ({}, None, 1, "none"),
        )
        for env, works, expected, state in cases:
            with self.subTest(state=state):
                code, _, text, _ = self.run_main(env, works, ["--scheme", "http", "--require"])
                self.assertEqual(code, expected)
                self.assertEqual(self.values(text)["proxy"], state)


if __name__ == "__main__":
    unittest.main()
