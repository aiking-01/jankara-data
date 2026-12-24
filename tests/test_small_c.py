"""JOYJOY の注記の後ろの「>」と、JOYSOUND の期間の中の表を残す取得のテスト。tests/fixtures の見本だけを読む。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import update_joyjoy_prices as joyjoy  # noqa: E402
import update_joysound_prices as joysound  # noqa: E402
import validate_data as v  # noqa: E402

from test_joyjoy_parse import NOW, PAGE, URL, page as joyjoy_page  # noqa: E402
from test_joysound_prices import AOBADAI_1202, KANAYAMA, SHINAGAWA_1202, at, page  # noqa: E402

NOTE_END = "お問い合わせください。</p>"


class JoyjoyStrayTests(unittest.TestCase):
    def test_lone_closing_mark_after_the_note_is_ignored(self):
        for extra in (">", "\n>\n", "＞"):
            record = joyjoy.parse_page(URL, joyjoy_page(NOTE_END, NOTE_END + extra), NOW)
            self.assertEqual(record["rates"], joyjoy.parse_page(URL, PAGE, NOW)["rates"], extra)

    def test_any_other_text_after_the_note_is_still_rejected(self):
        for extra in ("> 税抜です", ">>", "※", "<p>></p>"):
            with self.assertRaisesRegex(ValueError, "後ろに知らない", msg=extra):
                joyjoy.parse_page(URL, joyjoy_page(NOTE_END, NOTE_END + extra), NOW)


class JoysoundSeasonTableTests(unittest.TestCase):
    def test_table_in_the_season_is_kept_apart_from_sections(self):
        for name, html, words in (("aobadai", AOBADAI_1202, "店舗まで"), ("shinagawakonanguchi", SHINAGAWA_1202, "別表")):
            record = joysound.parse_page(html, page(name), at("2026-12-02T13:00"))
            self.assertEqual((record["status"], record["sections"]), ("season", []), name)
            kept = record["season_table"]
            self.assertEqual(len(kept["sections"]), 4, name)
            self.assertIn("昼", kept["notes"])
            self.assertIn(words, kept["notice_texts"][0])
            issues: list[str] = []
            v._joysound_raw(record, f"js-joysound-{name}", issues)
            self.assertEqual(issues, [], name)

    def test_unreadable_table_in_the_season_is_not_kept(self):
        # 表が読めなくても、期間の中の店は今までどおり season（unparsed にしない）
        broken = KANAYAMA.replace("jr-h", "jr-x")
        record = joysound.parse_page(broken, page("kanayama"), at("2026-12-02T13:00"))
        self.assertEqual((record["status"], record["sections"]), ("season", []))
        self.assertNotIn("season_table", record)

    def test_priced_record_has_no_season_table(self):
        record = joysound.parse_page(KANAYAMA, page("kanayama"), at("2026-11-01T12:00"))
        self.assertEqual(record["status"], "priced")
        self.assertEqual(len(record["sections"]), 4)
        self.assertNotIn("season_table", record)


if __name__ == "__main__":
    unittest.main()
