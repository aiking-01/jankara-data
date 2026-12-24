#!/usr/bin/env python3
"""配信manifestとXZの完全性・料金/店舗の最終正常巡回日時を確認する。

金額が不変でも正常Refreshでmanifest.checked_atを更新する。
OCRのkanは変更を検出したときだけ読み直すため鮮度閾値からは除外するが、
ハッシュ・サイズの完全性確認は全ファイルに行う。
v3（dist/v3）は、manifest と本体・差分の完全性と、v2 が進んだのに v3 の rev が 24 時間以上進まないことと、
v3 の料金の本体の確認日時が v2 より何日も遅れていない（新しい本体が作れず前回の項目を残し続けていない）ことを確かめる。
料金の本体が金額なしに崩れている（v2 の公開の店数・最後に正常だった公開の金額のある店の数（dist/v3/price_watch.json）と
比べる。conversion_error の店が多い）ことは知らせ（::warning::）にするだけで、失敗にしない（validate_data.py --stage v3 が
意図して公開した本体。SPEC 2.4 の P2。POLICY-02）。
元データの側（source/）では、店の一覧（chains.json）を最後に受け入れた日が古すぎないこと（取り直しが検査で戻され続けて
いないか。ICRITIC-01）を確かめる。隔離した店（source/quarantine.json）の状態は、失敗にせず（v2 の失敗の issue と混ぜない。
FIXOPS-06）、GITHUB_OUTPUT に quarantine_count・quarantine_overdue・quarantine_oldest・quarantine_key・quarantine_note を出す。
ワークフローは quarantine_key が変わったときだけ、別の issue に quarantine_note を書く（AUTO-02）。
"""
from __future__ import annotations

import argparse
import hashlib
import lzma
import json
import os
import re
import time
from datetime import date, datetime, timezone
from pathlib import Path

import price_ledger  # scripts/ にある（今日 30 分の金額がある店の数）
import seen  # scripts/ にある（隔離の状態を validate_data.py と同じ数え方で出す）
import site_stop  # scripts/ にある（公式サイトに止められて待っているチェーン）
import today_prices  # scripts/ にある（今日 30 分の金額がある店の数）

REQUIRED = ("chains", "jankara")
# 料金のファイルは、配れる店がなくなると publish.py が manifest に載せない（期間限定の料金や、長く確かめられない店を外した結果）。
# ただし bigecho・megabig・maneki・kan は、アプリが manifest に必ず要るので載せ続ける（前回配った店を金額の無い記録にして配る。
# 確認日時は、そのチェーンの店の公式のページを最後に確かめた日時まで進む）。
# 載っているときは基本と同じ完全性検証を行う
OPTIONAL = ("bigecho", "maneki", "kan", "megabig", "joyjoy", "joysound", "cotedazur", "banban", "round1", "utahiro")
KNOWN = frozenset(REQUIRED + OPTIONAL)
# BanBan/ROUND1は目視承認後に更新されるため鮮度ではなく完全性だけ監視。
# 店の一覧は週 1 回しか取り直さず、古くなっても誤った金額にはならないので鮮度は見ない（完全性だけ確かめる）。
# 料金のファイルは publish.py が店ごとに最後に確かめた日時まで checked_at を進める（毎回 3 分の 1 ずつ確かめる）
REFRESHED = frozenset({"jankara", "bigecho", "maneki", "megabig",
                      "joyjoy", "joysound", "cotedazur", "utahiro"})


# 公式サイトに止められて待っているチェーン（site_stop.py）は、待っているあいだ確認日時が進まない。意図した待ちなので、
# 鮮度の失敗にせず ::warning:: にする（失敗にすると毎日 issue に書かれ、止めの記録を消して取りに行かせる誘因になる）。
# 待ちが明けた後、最初の巡回（until - SLACK から 24 時間後に次の定期実行がある）で確認日時が進むまでの猶予が STOP_GRACE
# （明けた直後の本当の故障を、長く隠さない）。止めの回数が STOP_ALERT_COUNT 回以上の記録が書かれた直後（STOP_ALERT_HOURS 時間以内）は、
# 待ちのままにせず失敗にする（人が見る経路。1 店・数店だけが続く 403 や、止められ続けている状態を、warning で埋もれさせない）。
# 名前 → 止めの記録のある元データ（source の中）
STOP_FILES = {"utahiro": "utahiro_prices.json", "bigecho": "chain_prices.json", "maneki": "maneki_prices.json",
              "megabig": "megabig_prices.json", "joysound": "joysound_prices.json", "joyjoy": "joyjoy_prices.json",
              "cotedazur": "cotedazur_prices.json", "jankara": "prices.json", "kan": "ocr.json"}
STOP_GRACE = 28 * 3600
STOP_ALERT_COUNT = 3
STOP_ALERT_HOURS = 36


def waiting_for_site(source: Path | None, name: str, now: int) -> str | None:
    """そのチェーンが公式サイトに止められて待っているなら、その説明。待っていなければ None。"""
    if source is None or name not in STOP_FILES:
        return None
    record = site_stop.load_from(source / STOP_FILES[name])
    if record and record["at"] <= now + site_stop.SLACK and now < record["until"] - site_stop.SLACK + STOP_GRACE:
        return site_stop.describe(record)
    return None


def repeated_stop(source: Path | None, name: str, now: int) -> str | None:
    """止めの回数が STOP_ALERT_COUNT 回以上の記録が、書かれた直後（STOP_ALERT_HOURS 時間以内）なら、その説明。"""
    if source is None or name not in STOP_FILES:
        return None
    record = site_stop.load_from(source / STOP_FILES[name])
    if record and record["count"] >= STOP_ALERT_COUNT and -site_stop.SLACK <= now - record["at"] <= STOP_ALERT_HOURS * 3600:
        return site_stop.describe(record)
    return None


MAX_XZ_BYTES = 16 * 1024 * 1024
MAX_JSON_BYTES = 64 * 1024 * 1024


def bounded_json_sha256(compressed: bytes) -> str:
    """XZ展開時も上限を設ける。圧縮爆弾・複数ストリーム・不完全入力を拒否する。"""
    decoder = lzma.LZMADecompressor()
    payload = decoder.decompress(compressed, max_length=MAX_JSON_BYTES + 1)
    if len(payload) > MAX_JSON_BYTES:
        raise ValueError(f"解凍後のサイズが上限{MAX_JSON_BYTES}バイトを超えました")
    while not decoder.eof and not decoder.needs_input:
        chunk = decoder.decompress(b"", max_length=MAX_JSON_BYTES + 1 - len(payload))
        payload += chunk
        if len(payload) > MAX_JSON_BYTES:
            raise ValueError(f"解凍後のサイズが上限{MAX_JSON_BYTES}バイトを超えました")
        if not chunk and not decoder.eof:
            raise ValueError("XZの展開が進みません")
    if not decoder.eof or decoder.unused_data:
        raise ValueError("XZが未完了または複数ストリームです")
    return hashlib.sha256(payload).hexdigest()


def _utc(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat(timespec="seconds")


def inspect(dist: Path, now: int, max_age_hours: float = 72, source: Path | None = None) -> list[str]:
    issues: list[str] = []
    try:
        manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return [f"manifest.jsonが読めません: {exc}"]
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 2:
        return ["manifest.jsonのschema_versionが不正"]
    files = manifest.get("files")
    if not isinstance(files, dict):
        return ["manifest.jsonのfilesが不正"]
    # 任意ファイルの破損・欠損も検出。未知名はパスとして扱わない。
    for name in files:
        if name not in KNOWN:
            issues.append(f"{name}: 未対応のmanifestファイル名")
    # 続けて何度も止められているチェーンは、manifest に載っているかどうかにかかわらず失敗にする（待ちは解かない）
    for name in STOP_FILES:
        repeated = repeated_stop(source, name, now)
        if repeated:
            issues.append(f"{name}: 公式サイトに止められ続けています。{repeated}")
    for name in REQUIRED + tuple(name for name in OPTIONAL if name in files):
        entry = files.get(name)
        if not isinstance(entry, dict):
            issues.append(f"{name}: manifestの項目がありません")
            continue
        sha, size, count, checked_at = (
            entry.get("sha256"), entry.get("size"), entry.get("count"), entry.get("checked_at"))
        if not isinstance(sha, str) or len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
            issues.append(f"{name}: sha256が不正")
        if type(size) is not int or size <= 0 or type(count) is not int or count < 1:
            issues.append(f"{name}: サイズ・店舗数が不正（アプリは店舗数 0 の項目があると manifest 全体を読まない）")
        if type(checked_at) is not int or checked_at <= 0 or checked_at > now + 3600:
            issues.append(f"{name}: checked_atが不正または未来")
        elif name in REFRESHED and now - checked_at > max_age_hours * 3600:
            waiting = waiting_for_site(source, name, now)
            if waiting:
                print(f"::warning::{name}: 最終正常確認が{(now - checked_at)/3600:.1f}時間前ですが、{waiting}"
                      "（鮮度の失敗にはしません）", flush=True)
            else:
                issues.append(f"{name}: 最終正常確認が{(now - checked_at)/3600:.1f}時間前（上限{max_age_hours:g}時間）")
        if type(checked_at) is int and 0 < checked_at <= now + 3600:
            print(f"{name}: checked_at={_utc(checked_at)} / {count}店舗")
        path = dist / f"{name}.json.xz"
        try:
            if path.stat().st_size > MAX_XZ_BYTES:
                issues.append(f"{name}: 圧縮XZが上限16MiBを超えました")
                continue
            data = path.read_bytes()
        except OSError as exc:
            issues.append(f"{name}: 配信XZが読めません: {exc}")
            continue
        if type(size) is int and len(data) != size:
            issues.append(f"{name}: XZサイズがmanifestと不一致")
        if isinstance(sha, str) and hashlib.sha256(data).hexdigest() != sha:
            issues.append(f"{name}: XZハッシュがmanifestと不一致")
        # 圧縮前のJSON本文SHAは後方互換の任意フィールド。
        json_sha = entry.get("json_sha256")
        if json_sha is not None:
            if not isinstance(json_sha, str) or len(json_sha) != 64 or any(
                    c not in "0123456789abcdef" for c in json_sha):
                issues.append(f"{name}: JSON SHA-256が不正")
            else:
                try:
                    if bounded_json_sha256(data) != json_sha:
                        issues.append(f"{name}: JSONハッシュがmanifestと不一致")
                except (lzma.LZMAError, EOFError, ValueError) as exc:
                    issues.append(f"{name}: JSON検証でXZを安全に展開できません: {exc}")
    return issues


# ---- v3（dist/v3。schema/v3/SPEC.md 2 章）----
# v2 の公開（manifest の checked_at）が進んだのに、v3 の rev（published_at）がこれより長く止まっていたら異常。
# v3 は v2 の公開の後に作り、失敗しても v2 は公開する（push_data.sh）ので、v3 だけが黙って止まるのをここで見つける
V3_STALL_HOURS = 24
V3_REQUIRED = ("common", "chains", "jankara")
V3_NAME = re.compile(r"^[a-z0-9_]{1,32}$")
V3_MAX_SIZE = 32 << 20
V3_MAX_XZ = 8 << 20
# manifest の fresh: 店の行に 1 文字ずつ（schema/v3/SPEC.md 2.3。common・chains は空）
V3_FRESH = re.compile(r"^[0-9a-z-]*$")
# 配っている料金の本体が金額なしに崩れていないか（M1SILENT-01。validate_data.py の V3_PRICED_FLOOR・V3_EXPECTED_UNKNOWN と同じ）。
# 前日の公開とは比べない（崩れた翌日から知らせが消えるため）。比べる元は v2 の公開の店数。
# 崩れた本体は、新しい本体が作れて形の検査に通ったので検査が意図して公開したもの（不明の店は不明のまま配る。特別期間の告知で
# 何週間も続くことがある）。知らせ（notices。::warning::）にするだけで、失敗（終了コード 1）にはしない。v2 の鮮度の異常が
# 同じ失敗に埋もれないように
V3_PRICED_FLOOR = (0.5, 5)
V3_EXPECTED_UNKNOWN = frozenset({"period_no_table", "contact_only", "price_hint_only", "closed", "tax_excluded"})
# 変換が conversion_error にした店の数の上限: max(この数, 行の数 × この割合)（validate_data.py の V3_REPAIR_LIMIT と同じ。
# 期間の理由の店が多いチェーンでは、金額のある店がまとめて conversion_error に落ちても上の数え方では見つからない）
V3_REPAIR_LIMIT = (10, 0.25)
# 崩れの知らせの状態（validate_data.py の V3_WATCH_FILE）。最後に正常だった公開の金額のある店の数（V3_WATCH_LEAST 店以上）の
# この割合より少なければ知らせる（validate_data.py の V3_WATCH_LEAST・V3_PRICED_SWING の減りと同じ）
V3_WATCH_FILE = "price_watch.json"
V3_WATCH_LEAST = 10
V3_WATCH_RATIO = 0.5
# 料金の本体の checked_at（店の確認日時の最大）が、同じ名前の v2 の checked_at（v2 に無ければ今）よりこの時間より遅れていたら
# 失敗にする。publish_v3 が前回の項目を残すと checked_at・fresh は前回のまま進まない（SPEC 2.4）。前回を何日も残し続けて
# いるのは、新しい本体が作れない状態が続いているということ（この間に出た告知は v3 に反映されない）
V3_HELD_HOURS = 72


def _int(value) -> bool:
    return type(value) is int


def _v3_watch_good(folder: Path) -> dict:
    """崩れの知らせの状態（dist/v3/price_watch.json。validate_data.py が書く。SPEC 2.4）の、名前 → 最後に正常だった公開
    （day・priced）。無い・読めない・形が違えば比べない（空）。"""
    try:
        names = json.loads((folder / V3_WATCH_FILE).read_text(encoding="utf-8")).get("names")
    except (OSError, ValueError, AttributeError):
        return {}
    good = {}
    for name, entry in (names.items() if isinstance(names, dict) else ()):
        value = entry.get("good") if isinstance(entry, dict) else None
        if isinstance(value, dict) and _int(value.get("priced")) and isinstance(value.get("day"), str):
            good[name] = value
    return good


def _v3_price_issue(name: str, header: dict, lines: list[bytes], v2_count, good: dict | None = None) -> str | None:
    """料金の本体で、金額のある店（と決まった理由で金額の無い店。金額のある店が 1 店以上あるときだけ数える）が 0、
    v2 の公開の店数より大きく少ない、または最後に正常だった公開（good）の金額のある店の数の半分未満のとき。
    返した文は知らせ（notices）にする。本体の行を読めないときだけは異常（呼ぶ側で分ける）。"""
    if header.get("kind") != "prices":
        return None
    rows = []
    for line in lines[1:-1]:
        try:
            row = json.loads(line)
        except ValueError:
            return f"v3/{name}: 本体の行を読めません"
        if isinstance(row, dict):
            rows.append(row)
    if not rows:
        return None
    converted = sum(1 for row in rows if row.get("status") == "unknown" and row.get("reason") == "conversion_error"
                    and not str(row.get("detail") or "").startswith("validate_data:"))
    limit = max(V3_REPAIR_LIMIT[0], int(len(rows) * V3_REPAIR_LIMIT[1]))
    if converted > limit:
        return (f"v3/{name}: 変換が conversion_error にした店が多すぎます（{converted} / {len(rows)} 店、上限 {limit}）。"
                "変換の崩れを疑ってください")
    priced = sum(1 for row in rows if row.get("status") == "priced")
    # data-3: 決まった理由の店は、金額のある店が 1 店以上あるときだけ使える店に数える（validate_data.py と同じ）
    usable = priced + (sum(1 for row in rows if row.get("status") == "unknown"
                           and row.get("reason") in V3_EXPECTED_UNKNOWN) if priced else 0)
    if usable == 0:
        # もともと金額を配っていない名前（JOYJOY・JOYSOUND 直営）は崩れではない（validate_data.py の _v3_never_priced と同じ）
        odd = sum(1 for row in rows if not (row.get("status") == "unknown" and row.get("reason") in V3_EXPECTED_UNKNOWN))
        if not (good and good["priced"]) and odd <= len(rows) // 20:
            return None
        return f"v3/{name}: 金額のある店がありません（{len(rows)} 店すべて不明）"
    ratio, least = V3_PRICED_FLOOR
    if _int(v2_count) and v2_count >= least and usable < v2_count * ratio:
        return f"v3/{name}: 金額のある店が v2 の公開より大きく少ない（{usable} / v2 {v2_count} 店、金額あり {priced}）"
    if good and good["priced"] >= V3_WATCH_LEAST and priced < good["priced"] * V3_WATCH_RATIO:
        return (f"v3/{name}: 金額のある店が、最後に正常だった公開（{good['day']}）から大きく減ったままです"
                f"（{good['priced']} → {priced}）")
    return None


def _v3_payload(compressed: bytes, size: int) -> bytes:
    """xz を解く。manifest の size より 1 バイトでも長くなれば止める（圧縮爆弾・複数ストリームを拒む）。"""
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
    payload = decoder.decompress(compressed, max_length=size + 1)
    if len(payload) > size or not decoder.eof or decoder.unused_data:
        raise ValueError("xz の中身が manifest の size と合わないか、ストリームが 1 つではありません")
    return payload


def _v3_delta_issues(folder: Path, name: str, entry: dict) -> list[str]:
    """manifest の d が指す差分（DELTA-04）: ファイルがあり、xz の大きさ・解いた大きさ・1 行目の name・from・to・to_sha256 が
    manifest と合い、基点が seq より前で、xz が本体の xz の半分未満であること（SPEC 2.6）。"""
    deltas = entry.get("d", {})
    if not isinstance(deltas, dict):
        return [f"v3/{name}: manifest の d が表ではありません"]
    issues = []
    seq = entry["seq"]
    for base, info in sorted(deltas.items()):
        where = f"v3/{name}: 差分 {base}-{seq}"
        if not (isinstance(base, str) and base.isdigit() and 0 < int(base) < seq and isinstance(info, dict)
                and _int(info.get("xz")) and _int(info.get("size")) and 0 < info["size"] <= V3_MAX_SIZE
                and 0 < info["xz"] and info["xz"] * 2 < entry["xz"]):
            issues.append(f"{where} の項目が不正（基点が seq より前・xz が本体の xz の半分未満・size）")
            continue
        file = folder / "f" / f"{name}.{int(base)}-{seq}.d.xz"
        try:
            if file.stat().st_size != info["xz"]:
                issues.append(f"{where}: {file.name} の大きさが manifest の xz と不一致")
                continue
            payload = _v3_payload(file.read_bytes(), info["size"])
            meta = json.loads(payload.split(b"\n", 1)[0])
        except (OSError, lzma.LZMAError, EOFError, ValueError) as exc:
            issues.append(f"{where}: {file.name} を読めません: {exc}")
            continue
        if (len(payload) != info["size"] or not isinstance(meta, dict) or meta.get("name") != name
                or meta.get("from") != int(base) or meta.get("to") != seq or meta.get("to_sha256") != entry["sha256"]):
            issues.append(f"{where}: {file.name} の大きさか 1 行目（name・from・to・to_sha256）が manifest と不一致")
    return issues


def _v3_follows_source(source: Path | None, name: str, checked_at: int) -> bool:
    """v3 の本体の確認日時が、元データの店を最後に確かめた日時（publish_v3 の shop_times と同じ数え方）に追いついているか。
    追いついていれば、進まないのは巡回していないため（止められた後の待ち）で、v3 の変換の失敗ではない。
    v2 の manifest の確認日時とは比べない（ジャンカラの v2 は、1 店も取れずに止められた回も進む）。読めないときは False。"""
    path = seen.TRACKED.get(name)
    if source is None or path is None:
        return False
    try:
        records = seen.records(json.loads((source / Path(path).name).read_text(encoding="utf-8")))
    except (OSError, ValueError, AttributeError):
        return False
    state = seen.load(source / "seen.json")
    latest = max((seen.last_seen(state, path, key, item) for key, item in records.items()), default=0)
    return 0 < latest <= checked_at + V3_HELD_HOURS * 3600


def _v3_held_issue(name: str, checked_at, v2_entry, now: int) -> str | None:
    """料金の本体の確認日時が、v2（同じ名前が無ければ今）より V3_HELD_HOURS 以上遅れているとき。"""
    if name not in REFRESHED or not _int(checked_at) or checked_at <= 0:
        return None
    v2_checked = v2_entry.get("checked_at") if isinstance(v2_entry, dict) else None
    if _int(v2_checked) and 0 < v2_checked <= now + 3600:
        base, label = v2_checked, f"v2 の確認 {_utc(v2_checked)}"
    else:
        base, label = now, "今"
    late = base - checked_at
    if late <= V3_HELD_HOURS * 3600:
        return None
    return (f"v3/{name}: 確認日時 {_utc(checked_at)} が{label}より {late / 86400:.1f} 日遅れています（上限 "
            f"{V3_HELD_HOURS / 24:g} 日）。新しい本体が作れず前回の項目を残し続けているか、元データの巡回が止まっています。"
            "この間に出た告知は v3 に反映されていません（端末は確認から 14 日で古いと判定します）")


def inspect_v3(dist: Path, now: int, stall_hours: float = V3_STALL_HOURS,
               notices: list[str] | None = None, source: Path | None = None) -> list[str]:
    """dist/v3 の manifest と本体の完全性と、v3 が v2 より遅れていないかを確かめる。v3 がまだ無ければ何もしない。
    source があれば、公式サイトに止められて待っているチェーンの確認日時の遅れは、v2（inspect）と同じく失敗にせず ::warning:: にする。
    失敗にしない知らせ（金額なしへの崩れ・conversion_error の多い本体）は notices に足す。"""
    folder = dist / "v3"
    path = folder / "manifest.json"
    if not path.exists():
        print("v3: dist/v3/manifest.json はまだありません（v3 の公開前）")
        return []
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return [f"v3: manifest.json が読めません: {exc}"]
    if not isinstance(manifest, dict) or manifest.get("format") != 3:
        return ["v3: manifest.json の format が 3 ではありません"]
    rev, published_at, files = manifest.get("rev"), manifest.get("published_at"), manifest.get("files")
    if not _int(rev) or not _int(published_at) or rev < published_at or published_at <= 0 or published_at > now + 3600:
        return ["v3: manifest.json の rev・published_at が不正（rev は published_at 以上、published_at は過去）"]
    if manifest.get("requires") != [] or not isinstance(files, dict):
        return ["v3: manifest.json の requires・files が不正"]
    issues: list[str] = []
    try:
        v2 = json.loads((dist / "manifest.json").read_text(encoding="utf-8")).get("files", {})
    except (OSError, ValueError, AttributeError):
        v2 = {}
    if not isinstance(v2, dict):
        v2 = {}
    watch_good = _v3_watch_good(folder)
    for name in V3_REQUIRED:
        if name not in files:
            issues.append(f"v3/{name}: 必須の項目が manifest にありません")
    for name, entry in sorted(files.items()):
        if not V3_NAME.match(name) or not isinstance(entry, dict):
            issues.append(f"v3: 未対応の manifest の項目 {name!r}")
            continue
        seq, sha, size, xz, count, checked_at = (entry.get(key) for key in
                                                 ("seq", "sha256", "size", "xz", "count", "checked_at"))
        if not (_int(seq) and 0 < seq <= rev and isinstance(sha, str) and len(sha) == 64
                and all(c in "0123456789abcdef" for c in sha) and _int(size) and 0 < size <= V3_MAX_SIZE
                and _int(xz) and 0 < xz <= V3_MAX_XZ and _int(count) and count >= 1 and entry.get("schema") == 1
                and isinstance(entry.get("fresh"), str) and V3_FRESH.match(entry["fresh"])):
            issues.append(f"v3/{name}: manifest の項目が不正（seq・sha256・size・xz・count・schema・fresh）")
            continue
        if len(entry["fresh"]) != (0 if name in ("common", "chains") else count):
            issues.append(f"v3/{name}: fresh の長さ {len(entry['fresh'])} が店の行の数と不一致"
                          f"（{'common・chains は 0' if name in ('common', 'chains') else f'count {count}'}）")
        if not _int(checked_at) or checked_at < 0 or checked_at > now + 3600:
            issues.append(f"v3/{name}: checked_at が不正または未来")
        file = folder / "f" / f"{name}.{seq}.jsonl.xz"
        try:
            if file.stat().st_size != xz:
                issues.append(f"v3/{name}: {file.name} の大きさが manifest の xz と不一致")
                continue
            payload = _v3_payload(file.read_bytes(), size)
        except (OSError, lzma.LZMAError, EOFError, ValueError) as exc:
            issues.append(f"v3/{name}: {file.name} を読めません: {exc}")
            continue
        if len(payload) != size or hashlib.sha256(payload).hexdigest() != sha:
            issues.append(f"v3/{name}: {file.name} の中身が manifest の size・sha256 と不一致")
            continue
        issues.extend(_v3_delta_issues(folder, name, entry))
        lines = payload.split(b"\n")
        try:
            header = json.loads(lines[0])
        except ValueError:
            header = None
        if not isinstance(header, dict) or header.get("format") != 3 or header.get("name") != name \
                or header.get("schema") != 1:
            issues.append(f"v3/{name}: {file.name} の見出し行が名前と合いません")
        elif lines[-1] != b"" or len(lines) - 2 != count:
            issues.append(f"v3/{name}: {file.name} の行の数が manifest の count と不一致")
        else:
            shown = _utc(checked_at) if _int(checked_at) and checked_at > 0 else "-"
            print(f"v3/{name}: seq={seq} / {count}行 / checked_at={shown}")
            v2_entry = v2.get(name)
            problem = _v3_price_issue(name, header, lines,
                                      v2_entry.get("count") if isinstance(v2_entry, dict) else None, watch_good.get(name))
            if problem and problem.endswith("本体の行を読めません"):
                issues.append(problem)
            elif problem and notices is not None:
                notices.append(problem)
            held = _v3_held_issue(name, checked_at, v2_entry, now) if header.get("kind") == "prices" else None
            # 元データは進んでいるのに v3 だけ遅れているときは、待ちのせいではない（v3 の変換の失敗）ので、待ちでも失敗にする
            waiting = waiting_for_site(source, name, now) if held and _v3_follows_source(source, name, checked_at) else None
            if waiting:
                print(f"::warning::v3/{name}: 確認日時 {_utc(checked_at)} から進んでいませんが、{waiting}"
                      "（鮮度の失敗にはしません）", flush=True)
            elif held:
                issues.append(held)
    # v2 が進んだのに v3 が止まっていないか（v2 の料金の最新の確認日時と、v3 を最後に公開した時刻を比べる）
    v2_latest = max((entry.get("checked_at") for name, entry in v2.items()
                     if name in REFRESHED and isinstance(entry, dict) and _int(entry.get("checked_at"))
                     and entry["checked_at"] <= now + 3600), default=0)
    if v2_latest - published_at > stall_hours * 3600:
        issues.append(f"v3: v2 は {_utc(v2_latest)} まで進んだのに、v3 の rev が {(v2_latest - published_at) / 3600:.1f} 時間"
                      f"進んでいません（最後の v3 の公開 {_utc(published_at)}、上限 {stall_hours:g} 時間）")
    else:
        print(f"v3: rev={rev} / 公開 {_utc(published_at)} / {len(files)} 本")
    return issues


# ---- 元データの側（source/seen.json・source/quarantine.json）----
# 店の一覧は 6 日に 1 回取り直す（refresh.yml の seen.py list-due chains 6）。取り直した一覧が検査を通ると、validate_data.py が
# seen.json の lists.chains_accepted に取り直した日時を残す。これがこの日数より古ければ知らせる（失敗にする）。
# ふだんは 6〜7 日で進み、一覧の取得が 1〜2 日続けて失敗して翌日に取り直しても 9 日に届かないので、10 日なら誤って鳴らない。
# 取り直しが 1 回でも検査で戻されると、次の取り直し（6 日後）の前にここで鳴る（戻したことは validate_data.py の ::error:: にも出る）
LIST_MAX_DAYS = 10
# GITHUB_OUTPUT に出す隔離の状態（この順）。値はどれも 1 行
QUARANTINE_OUTPUTS = ("quarantine_count", "quarantine_overdue", "quarantine_oldest", "quarantine_key", "quarantine_note")


def inspect_sources(source: Path, dist: Path, now: int) -> list[str]:
    """店の一覧を最後に受け入れた日の古さを確かめる。seen.json が無ければ（試験の dist など）見ない。"""
    issues: list[str] = []
    try:
        lists = json.loads((source / "seen.json").read_text(encoding="utf-8")).get("lists")
    except (OSError, ValueError, AttributeError):
        lists = None
    if isinstance(lists, dict):
        accepted, label = lists.get("chains_accepted"), "一覧を取り直して検査を通った日時（seen.json の lists.chains_accepted）"
        if not _int(accepted):
            # 受け入れた日時を残し始める前の状態。最後に配った一覧の日時（manifest の chains.checked_at）で数える
            try:
                accepted = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))["files"]["chains"]["checked_at"]
            except (OSError, ValueError, KeyError, TypeError):
                accepted = None
            label = "最後に配った店の一覧の日時（manifest の chains.checked_at）"
        if _int(accepted) and 0 < accepted <= now + 3600:
            age = now - accepted
            if age > LIST_MAX_DAYS * 86400:
                done = lists.get("chains")
                tried = f"。最後に一覧を取り直したのは {_utc(done)}" if _int(done) and done > 0 else ""
                issues.append(f"chains: 店の一覧を {age / 86400:.1f} 日受け入れていません（{label} {_utc(accepted)}、"
                              f"上限 {LIST_MAX_DAYS} 日{tried}）。取り直した一覧が検査で前回に戻されているか、一覧の取得が"
                              "失敗し続けています。refresh のログの validate_data.py の ::error:: と「Update shops」を見てください")
            else:
                print(f"chains: 店の一覧を最後に受け入れたのは {_utc(accepted)}（{age / 86400:.1f} 日前）")
    return issues


def quarantine_outputs(source: Path, now: int) -> dict[str, str] | None:
    """隔離の状態（QUARANTINE_OUTPUTS の名前 → 1 行の値）。quarantine.json が無ければ 0 店、読めなければ None。

    quarantine_count: 隔離している店の数。quarantine_overdue: 隔離して 7 日を超えた店の数（週の初め＝月曜 0 時（日本時間）の
    時点で数える。seen.quarantine_overview）。quarantine_oldest: いちばん古い隔離の起点の日（日本時間 YYYY-MM-DD。無ければ空）。
    quarantine_key: 7 日を超えた店の組を表す 12 文字（組が同じなら同じ。無ければ空）。quarantine_note: 人に見せる 1 行"""
    path = source / "quarantine.json"
    try:
        doc = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        sources, since = doc.get("sources") or {}, doc.get("since") or {}
        if not isinstance(sources, dict) or not isinstance(since, dict):
            return None
        overview = seen.quarantine_overview(sources, since, now)
    except (OSError, ValueError, AttributeError, TypeError):
        return None
    values = {"quarantine_count": str(overview["count"]), "quarantine_overdue": str(len(overview["overdue"])),
              "quarantine_oldest": seen.jst_day(overview["oldest"][2]) if overview["oldest"] else "",
              "quarantine_key": overview["key"], "quarantine_note": seen.quarantine_note(overview)}
    return {name: " ".join(values[name].split()) for name in QUARANTINE_OUTPUTS}


def report_quarantine(source: Path, now: int) -> None:
    """隔離の状態を出す。7 日を超えた店があれば ::warning::（失敗にはしない）。GITHUB_OUTPUT があればそこにも書く"""
    values = quarantine_outputs(source, now)
    if values is None:
        print(f"::warning::{source / 'quarantine.json'} を読めないので、隔離の状態を出せません", flush=True)
        return
    marker = "::warning::" if values["quarantine_overdue"] != "0" else "[quarantine] "
    print(f"{marker}{values['quarantine_note']}", flush=True)
    target = os.environ.get("GITHUB_OUTPUT")
    if target:
        with open(target, "a", encoding="utf-8") as output:
            for name in QUARANTINE_OUTPUTS:
                output.write(f"{name}={values[name]}\n")


def report_today(dist: Path, now: int) -> None:
    """v3 で「今日 30 分の金額がある店」の数をチェーンごとに出す（ログと、あれば GITHUB_STEP_SUMMARY）。失敗にはしない。

    「数字あり」の店の数は、期間の終わりに今日の金額が一斉に消えても変わらない。毎回の数をログに残し、元データが新しいのに
    0 になったチェーンだけを ::warning:: にする（today_prices.alert）"""
    folder = dist / "v3"
    if not (folder / "manifest.json").exists():
        return
    try:
        doc = price_ledger.ledger(folder, date.fromisoformat(seen.jst_day(now)))
        table = price_ledger.today_table(doc)
        alerts = [today_prices.alert(chain, item["today"]) for chain, item in doc["chains"].items()]
    except (Exception, SystemExit) as error:  # 数えるだけの段。壊れた本体は inspect_v3 が異常にするので、ここでは止めない
        print(f"::warning::今日の金額がある店を数えられません: {type(error).__name__}: {error}", flush=True)
        return
    print(table, end="", flush=True)
    for text in filter(None, alerts):
        print(f"::warning::v3 の知らせ（失敗にはしません）: {text}", flush=True)
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if target:
        with open(target, "a", encoding="utf-8") as output:
            output.write(table + "\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path(__file__).resolve().parents[1] / "dist")
    parser.add_argument("--max-hours", type=float, default=72)
    parser.add_argument("--source", type=Path, default=None,
                        help="元データのフォルダ（seen.json・quarantine.json）。省略時は --dist の隣の source")
    args = parser.parse_args()
    if not 0 < args.max_hours <= 24 * 30:
        parser.error("--max-hours must be between 0 and 720")
    now = int(time.time())
    notices: list[str] = []
    source = args.source or args.dist.parent / "source"
    v2_issues = inspect(args.dist, now, args.max_hours, source)
    v3_issues = inspect_v3(args.dist, now, notices=notices, source=source)
    source_issues = inspect_sources(source, args.dist, now)
    report_quarantine(source, now)
    report_today(args.dist, now)
    # v3 の知らせは失敗にしない（POLICY-02）。v2 の異常と v3 の異常は分けて数える（どちらの異常かを見分ける）
    for notice in notices:
        print(f"::warning::v3 の知らせ（失敗にはしません）: {notice}", flush=True)
    if v2_issues or v3_issues or source_issues:
        for issue in v2_issues + v3_issues + source_issues:
            print(f"::error::{issue}", flush=True)
        extra = f"・元データ {len(source_issues)} 件" if source_issues else ""
        print(f"::error::配信の異常: v2 {len(v2_issues)} 件・v3 {len(v3_issues)} 件{extra}", flush=True)
        return 1
    print("配信manifest/XZと正常確認日時は正常です", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
