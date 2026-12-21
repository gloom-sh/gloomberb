# /// script
# requires-python = ">=3.10"
# dependencies = ["pypinyin==0.55.0", "opencc-python-reimplemented==0.1.7"]
# ///
"""Refresh A shares with bun run mainland-names:snapshot, or HK equities and ETFs
with bun run exchange-names:snapshot. Only the generated JSON ships.
"""
import argparse
import io
import json
import os
import re
import tempfile
import time
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

DEST = Path(__file__).resolve().parents[1] / "src/tickers/search/mainland-names.json"
SSE = "https://query.sse.com.cn/sseQuery/commonQuery.do?sqlId=COMMON_SSE_CP_GPJCTPZ_GPLB_GP_L&type=inParams&REG_PROVINCE=&CSRC_CODE=&STOCK_CODE=&pageHelp.cacheSize=1&pageHelp.beginPage=1&STOCK_TYPE={}&COMPANY_STATUS=2%2C4%2C5%2C7%2C8&isPagination=true&pageHelp.pageSize=2000&pageHelp.pageNo=1"
SZSE = "https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=1110&TABKEY=tab1"
SOURCES = [SSE.format(1), SSE.format(8), SZSE]

# The stock file and the additional exchange file refresh independently.
HKEX = "https://www.hkex.com.hk/chi/services/trading/securities/securitieslists/ListOfSecurities_c.xlsx"
SSE_FUNDS = "https://query.sse.com.cn/commonQuery.do?isPagination=true&sqlId=COMMON_JJZWZ_JJLB_L&pageHelp.pageSize=3000&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1"
SZSE_ETFS = "https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=1945&TABKEY=tab1"
SZSE_METADATA = SZSE_ETFS.replace("ShowReport?SHOWTYPE=xlsx", "ShowReport/data?SHOWTYPE=JSON")
EXCHANGE_SOURCES = [HKEX, SSE_FUNDS, SZSE_ETFS, SZSE_METADATA]
EXCHANGE_DEST = DEST.with_name("exchange-names.json")
# Manually reviewed previous expanded names. The notice is provenance, never a download target.
FORMER = {
    ("SSE", "510300"): ("沪深300ETF华泰柏瑞", "沪深300ETF",
                        "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-01-08/510300_20260108_0DLV.pdf"),
}

# Resolve whole words only. A standalone 行 or 重 keeps its other possible readings.
WORDS = {
    "銀行": "yin hang", "中國": "zhong guo", "集團": "ji tuan", "重慶": "chong qing",
    "大行科工": "da xing|hang ke gong",
    "控股": "kong gu", "比亞迪": "bi ya di", "易方达": "yi fang da", "華夏": "hua xia",
    "騰訊": "teng xun", "證券": "zheng quan", "長江": "chang jiang", "長城": "chang cheng",
    "银行": "yin hang", "重庆": "chong qing", "中国": "zhong guo",
    "长江": "chang jiang", "平安": "ping an", "股份": "gu fen",
    "科技": "ke ji", "集团": "ji tuan", "证券": "zheng quan",
    "广核": "guang he", "中核": "zhong he", "众合": "zhong he", "比亚迪": "bi ya di",
}
WORDS_RE = re.compile("(" + "|".join(WORDS) + ")")


def readings(name):
    """Spaces separate syllables. Pipes separate alternatives at the same position."""
    from pypinyin import Style, pinyin

    name = re.sub(r"[()\-.*&' ]", "", clean(name))
    parts = []
    for text in WORDS_RE.split(name):
        if text in WORDS:
            parts.append(WORDS[text])
        elif text:
            for choices in pinyin(text, style=Style.NORMAL, heteronym=True, errors=lambda s: list(s.lower())):
                parts.append("|".join(dict.fromkeys(choices)))
    result = " ".join(parts)
    if not re.fullmatch(r"[a-z0-9]+(?:[ |][a-z0-9]+)*", result):
        raise ValueError(f"Unrecognized pronunciation for {name}: {result}")
    return result


def download(url):
    referer = "https://www.szse.cn/market/product/stock/list/index.html" if url == SZSE else "https://www.sse.com.cn/assortment/stock/list/share/"
    if url == HKEX:
        referer = "https://www.hkex.com.hk/Services/Trading/Securities/Securities-Lists?sc_lang=zh-HK"
    elif url == SSE_FUNDS:
        referer = "https://etf.sse.com.cn/fundlist/"
    elif url in (SZSE_ETFS, SZSE_METADATA):
        referer = "https://www.szse.cn/market/product/list/etfList/index.html"
    request = urllib.request.Request(url, headers={"Referer": referer, "User-Agent": "Mozilla/5.0"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.read()
        except OSError as error:
            if attempt == 2:
                raise RuntimeError(f"Unable to read {url}") from error
            time.sleep(2**attempt)


def clean(name):
    return "".join(unicodedata.normalize("NFKC", name).split())


def shanghai(payload, board):
    report = json.loads(payload)
    rows = report["result"]
    if len(rows) != int(report["pageHelp"]["total"]):
        raise ValueError("Incomplete Shanghai listing page")
    for row in rows:
        code = row["A_STOCK_CODE"]
        if code.startswith("689"):  # STAR depositary receipts
            continue
        if row["STOCK_TYPE"] != board or not re.fullmatch("6[08][0-9]{4}", code):
            raise ValueError(f"Unexpected Shanghai listing {code}")
        name = clean(row["SEC_NAME_CN"])
        full = clean(row["SEC_NAME_FULL"])
        # XD can truncate the short name. Only use the expanded spelling on the
        # same security record, retaining the published label for display.
        alias = full[2:] if name.startswith("XD") and full.startswith(name) and len(full) > len(name) else None
        yield code, name, alias


def sheet(payload):
    """Read both shared and inline strings. Preserve empty columns and leading zeroes."""
    def string_value(item):
        # Both shared and inline strings may split a label across rich-text runs.
        return "".join(node.text or "" for node in item.findall(".//{*}t"))

    with zipfile.ZipFile(io.BytesIO(payload)) as book:
        shared = []
        if "xl/sharedStrings.xml" in book.namelist():
            shared = [string_value(item) for item in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        with book.open("xl/worksheets/sheet1.xml") as xml:
            for _, row in ET.iterparse(xml):
                if not row.tag.endswith("}row"):
                    continue
                values = {}
                for cell in row.findall("{*}c"):
                    value = cell.findtext("{*}v") or string_value(cell)
                    column = re.sub(r"\d+$", "", cell.attrib["r"])
                    values[column] = shared[int(value)] if cell.get("t") == "s" else value
                row.clear()
                yield values


def shenzhen(payload):
    rows = sheet(payload)
    header = next(rows)
    if header["E"] != "A股代码" or header["F"] != "A股简称":
        raise ValueError("Unexpected Shenzhen columns")
    for data in rows:
        code = data["E"]
        if not re.fullmatch("[03][0-9]{5}", code):
            raise ValueError(f"Unexpected Shenzhen listing {code}")
        yield code, clean(data["F"]), None


def simplified_characters(rows):
    """Fold only characters occurring in HKEX names. Preserve exchange spelling for display."""
    from opencc import OpenCC

    converter = OpenCC("t2s")
    chars = sorted({char for row in rows if row[1] == "HKEX" for char in row[4]})
    return {char: simple for char in chars if (simple := converter.convert(char)) != char}


def hong_kong(payload):
    rows = sheet(payload)
    next(rows)
    as_of = datetime.strptime(clean(next(rows)["A"]), "截至%d/%m/%Y").date()
    header = next(rows)
    expected = {"A": "股份代號", "B": "股份名稱", "C": "分類", "D": "次分類", "Q": "交易貨幣", "R": "RMB櫃台"}
    if any(header.get(k) != v for k, v in expected.items()):
        raise ValueError("Unexpected HKEX columns")
    listings = {}
    counters = {}
    for row in rows:
        if row.get("C") != "股本" or row.get("D") not in ("股本證券(主板)", "股本證券(創業板)"):
            continue
        name = row["B"].strip()
        # Stapled securities also appear in the equity section.
        if clean(name).endswith("-SS"):
            continue
        code = row["A"]
        currency = {"RMB": "CNY", "HKD": "HKD"}.get(row["Q"])
        if not re.fullmatch(r"[0-9]{5}", code) or not int(code) or not currency or code in listings:
            raise ValueError(f"Unexpected HKEX listing {code}")
        listings[code] = (name, currency, row["F"].strip())
        if row.get("R"):
            counters[code] = row["R"]
    # The directory explicitly names the RMB counter. Never generate one from the stock code.
    for primary, other in counters.items():
        _, currency, isin = listings[primary]
        if currency != "HKD" or not isin or other not in listings or listings[other][1:] != ("CNY", isin):
            raise ValueError(f"Unverified HKEX counter {primary}/{other}")
    if any(code not in counters.values() for code, (_, currency, _) in listings.items() if currency == "CNY"):
        raise ValueError("Unpaired HKEX renminbi counter")
    if len(set(counters.values())) != len(counters):
        raise ValueError("Repeated RMB counter")
    hkd_counters = {other: str(int(primary)).zfill(4) for primary, other in counters.items()}
    result = []
    for code, (name, currency, _) in listings.items():
        # Keep the actual marker in the name, but read 小米集團－Ｗ as xiao mi ji tuan.
        stem = re.sub(r"-(?:SW|W|S|B|P|PF)?R?$", "", clean(name))
        row = [str(int(code)).zfill(4), "HKEX", currency, "EQUITY", name, readings(stem)]
        if code in hkd_counters:
            row.append({"hkdCounter": hkd_counters[code]})
        result.append(row)
    # A synchronous valuation must not load the search directory or infer the other code.
    pairs = sorted([hkd_counters[other], other, listings[primary][2]] for primary, other in counters.items())
    if any(not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{9}[0-9]", isin) for _, _, isin in pairs):
        raise ValueError("Invalid HKEX counter ISIN")
    return as_of, result, {"asOf": as_of.isoformat(), "pairs": pairs}


def fund(code, exchange, name, manager, short=None):
    if not manager.strip() or manager.strip() == "-" or not name.strip() or name.strip() == "-":
        raise ValueError(f"Incomplete ETF {code}")
    fields = {"manager": manager}
    if short:
        fields.update(shortName=short, shortReading=readings(short))
    former = FORMER.get((exchange, code))
    if former:
        expected, previous, notice = former
        if name != expected or not notice.startswith("https://www.sse.com.cn/disclosure/"):
            raise ValueError(f"Review the former name of {code}")
        fields["former"] = {"name": previous, "reading": readings(previous), "notice": notice}
    return [code, exchange, "CNY", "ETF", name, readings(name), fields]


def shanghai_funds(payload):
    report = json.loads(payload)
    if len(report["result"]) != int(report["pageHelp"]["total"]) or report.get("actionErrors"):
        raise ValueError("Incomplete Shanghai fund directory")
    for row in report["result"]:
        # SSE's F1 family is ETF. Other families include LOFs, REITs and closed funds.
        if not row["CATEGORY"].startswith("F1"):
            continue
        code = row["FUND_CODE"]
        if (not re.fullmatch(r"5[0-9]{5}", code) or row["ETF_AP_TYPE"] not in ("0", "1")
                or row["FUND_ABBR"] in ("", "-")):
            raise ValueError(f"Unexpected Shanghai ETF {code}")
        yield fund(code, "SSE", row["FUND_EXPANSION_ABBR"], row["COMPANY_NAME"], row["FUND_ABBR"])


def shenzhen_funds(payload, metadata, securities):
    info = json.loads(metadata)[0]["metadata"]
    rows = sheet(payload)
    header = next(rows)
    if info["catalogid"] != "1945" or info["name"] != "ETF列表" or (
        header["A"], header["B"], header["E"]
    ) != ("证券代码", "证券简称", "基金管理人"):
        raise ValueError("Unexpected Shenzhen ETF directory")
    as_of = datetime.strptime(info["subname"].strip(), "%Y-%m-%d").date()
    result = []
    for row in rows:
        code = row["A"]
        if not re.fullmatch(r"15[89][0-9]{3}", code):
            raise ValueError(f"Unexpected Shenzhen ETF {code}")
        # The public list carries the expanded display name only. The optional official
        # securities file supplies Symbol alongside SymbolEx; never truncate the display name.
        short = None
        if securities is not None:
            record = securities.get(code)
            # SZSE securities file, section 3.1: ETFs 14–22 and interbank bond ETF 40.
            if (not record or record["SymbolEx"] != row["B"] or record["Currency"] != "CNY"
                    or int(record["SecurityType"]) not in (*range(14, 23), 40)):
                raise ValueError(f"Shenzhen security mismatch for {code}")
            short = record["Symbol"]
        result.append(fund(code, "SZSE", row["B"], row["E"], short))
    if len(result) != int(info["recordcount"]):
        raise ValueError("Incomplete Shenzhen ETF directory")
    return as_of, result


def short_names(path, as_of):
    if path.name != f"securities_{as_of:%Y%m%d}.xml":
        raise ValueError("Use the dated SZSE securities_YYYYMMDD.xml for this directory")
    result = {}
    for record in ET.parse(path).iter():
        if record.tag.split("}")[-1].lower() != "security":
            continue
        fields = {child.tag.split("}")[-1]: (child.text or "").strip() for child in record}
        code = fields["SecurityID"]
        if fields["SecurityIDSource"] != "102" or not re.fullmatch("15[89][0-9]{3}", code):
            continue
        if fields["Symbol"] in ("", "-") or code in result:
            raise ValueError(f"Missing or duplicate short name for {code}")
        result[code] = fields
    return result


def stocks(main_board, star, sz):
    result = []
    for entries, exchange, minimum in [(shanghai(main_board, "1"), "SSE", 1500),
                                       (shanghai(star, "8"), "SSE", 500), (shenzhen(sz), "SZSE", 2600)]:
        before = len(result)
        for code, name, alias in entries:
            result.append([code, exchange, "CNY", "EQUITY", name, readings(alias or name)]
                          + ([{"alias": alias}] if alias else []))
        if len(result) - before < minimum:
            raise ValueError("Unexpectedly short company list")
    return result


def validate(rows, old, minimums):
    seen = set()
    counts = Counter()
    for code, exchange, currency, product, name, reading, *_ in rows:
        key = (exchange, code)
        if key in seen or not name or not reading:
            raise ValueError(f"Invalid or duplicate listing {key}")
        seen.add(key)
        counts[exchange, currency, product] += 1
    if old.get("version", 1) not in (1, 2):
        raise ValueError("Unsupported previous snapshot version")
    if minimums and FORMER.keys() - seen:
        raise ValueError("Review former names for missing listings")
    previous = Counter()
    for row in old.get("names", []):
        if old.get("version") == 2:
            previous[tuple(row[1:4])] += 1
        else:
            previous["SSE" if row[0].startswith("6") else "SZSE", "CNY", "EQUITY"] += 1
    for group in minimums.keys() | previous.keys():
        if counts[group] < max(minimums.get(group, 0), previous[group] * 0.98):
            raise ValueError(f"Truncated or unexpectedly smaller directory for {group}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exchanges", action="store_true", help="Refresh HKEX equities and Shanghai/Shenzhen ETFs")
    parser.add_argument("--szse-securities", type=Path, help="Optional official SZSE securities_YYYYMMDD.xml")
    args = parser.parse_args()
    if args.szse_securities and not args.exchanges:
        parser.error("--szse-securities requires --exchanges")
    sources = list(EXCHANGE_SOURCES if args.exchanges else SOURCES)
    dest = EXCHANGE_DEST if args.exchanges else DEST
    old = json.loads(dest.read_text(encoding="utf8")) if dest.exists() else {}
    with ThreadPoolExecutor(4) as pool:
        payloads = list(pool.map(download, sources))
    fetched = datetime.now(timezone.utc)
    today = fetched.astimezone(timezone(timedelta(hours=8))).date()
    dates = {}
    if args.exchanges:
        hk, sh, sz, meta = payloads
        hk_date, hong_kong_rows, counter_index = hong_kong(hk)
        securities = short_names(args.szse_securities, today) if args.szse_securities else None
        sz_date, sz_rows = shenzhen_funds(sz, meta, securities)
        if securities is not None:
            sources.append(args.szse_securities.name)
            if sz_date != today:
                raise ValueError("SZSE security and directory dates differ")
        dates = {"HKEX": hk_date.isoformat(), "SSE": today.isoformat(), "SZSE": sz_date.isoformat()}
        rows = hong_kong_rows + list(shanghai_funds(sh)) + sz_rows
        minimums = {("HKEX", "HKD", "EQUITY"): 2300, ("HKEX", "CNY", "EQUITY"): 15,
                    ("SSE", "CNY", "ETF"): 800, ("SZSE", "CNY", "ETF"): 600}
    else:
        rows = stocks(*payloads)
        minimums = {}
    validate(rows, old, minimums)
    if old.get("asOf", "") > today.isoformat():
        raise ValueError("Refusing to overwrite a newer snapshot")
    if dates:
        for venue, day in dates.items():
            if day > today.isoformat():
                raise ValueError(f"{venue} directory is dated in the future")
            if day < old.get("sourceDates", {}).get(venue, ""):
                raise ValueError(f"{venue} directory went backwards")
        if args.szse_securities is None and any(source.startswith("securities_") for source in old.get("source", [])):
            raise ValueError("Provide the current SZSE securities file to retain short name coverage")
    # asOf is the observation day. Keep exchange-reported dates when provided.
    snapshot = {"version": 2, "source": sources, "asOf": today.isoformat(), "fetchedAt": fetched.isoformat(),
                "names": sorted(rows, key=lambda row: (row[1], row[0]) if dates else row[0])}
    if dates:
        snapshot["sourceDates"] = dates
        snapshot["simplified"] = simplified_characters(rows)
    with tempfile.TemporaryDirectory(dir=dest.parent) as directory:
        pending = Path(directory) / dest.name
        pending.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf8")
        if dates:
            counters = dest.with_name("hk-counter-pairs.json")
            pending_counters = Path(directory) / counters.name
            pending_counters.write_text(json.dumps(counter_index, indent=2) + "\n", encoding="utf8")
            os.replace(pending_counters, counters)
        os.replace(pending, dest)
    print(f"{len(rows)} listings in {dest.name} as of {today}")


if __name__ == "__main__":
    main()
