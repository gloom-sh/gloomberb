# /// script
# requires-python = ">=3.10"
# dependencies = ["pypinyin==0.55.0"]
# ///
"""Run bun run mainland-names:snapshot with uv installed. Only the generated JSON ships."""
import io
import json
import os
import re
import tempfile
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

from pypinyin import Style, pinyin

DEST = Path(__file__).resolve().parents[1] / "src/tickers/search/mainland-names.json"
SSE = "https://query.sse.com.cn/sseQuery/commonQuery.do?sqlId=COMMON_SSE_CP_GPJCTPZ_GPLB_GP_L&type=inParams&REG_PROVINCE=&CSRC_CODE=&STOCK_CODE=&pageHelp.cacheSize=1&pageHelp.beginPage=1&STOCK_TYPE={}&COMPANY_STATUS=2%2C4%2C5%2C7%2C8&isPagination=true&pageHelp.pageSize=2000&pageHelp.pageNo=1"
SZSE = "https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=1110&TABKEY=tab1"
SOURCES = [SSE.format(1), SSE.format(8), SZSE]

# Resolve whole words only. A standalone 行 or 重 keeps its other possible readings.
WORDS = {
    "银行": "yin hang", "重庆": "chong qing", "中国": "zhong guo",
    "长江": "chang jiang", "平安": "ping an", "股份": "gu fen",
    "科技": "ke ji", "集团": "ji tuan", "证券": "zheng quan",
    "广核": "guang he", "中核": "zhong he", "众合": "zhong he", "比亚迪": "bi ya di",
}
WORDS_RE = re.compile("(" + "|".join(WORDS) + ")")


def readings(name):
    """Spaces separate syllables. Pipes separate alternatives at the same position."""
    parts = []
    for text in WORDS_RE.split(name):
        if text in WORDS:
            parts.append(WORDS[text])
        elif text:
            for choices in pinyin(text, style=Style.NORMAL, heteronym=True, errors=lambda s: list(s.lower())):
                parts.append("|".join(dict.fromkeys(choices)))
    result = " ".join(parts)
    if not re.fullmatch(r"[a-z]+(?:[ |][a-z]+)*", result):
        raise ValueError(f"Unrecognized pronunciation for {name}: {result}")
    return result


def download(url):
    referer = "https://www.szse.cn/market/product/stock/list/index.html" if url == SZSE else "https://www.sse.com.cn/assortment/stock/list/share/"
    request = urllib.request.Request(url, headers={"Referer": referer, "User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=45) as response:
        return response.read()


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


def shenzhen(payload):
    with zipfile.ZipFile(io.BytesIO(payload)) as book:
        shared = []
        if "xl/sharedStrings.xml" in book.namelist():
            shared = ["".join(item.itertext()) for item in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        rows = ET.fromstring(book.read("xl/worksheets/sheet1.xml")).findall(".//{*}row")

    def fields(row):
        values = {}
        for cell in row.findall("{*}c"):
            value = cell.findtext("{*}v") or cell.findtext(".//{*}t") or ""
            values[re.sub(r"\d+$", "", cell.get("r"))] = shared[int(value)] if cell.get("t") == "s" else value
        return values

    header = fields(rows[0])
    if header["E"] != "A股代码" or header["F"] != "A股简称":
        raise ValueError("Unexpected Shenzhen columns")
    for row in rows[1:]:
        data = fields(row)
        code = data["E"]
        if not re.fullmatch("[03][0-9]{5}", code):
            raise ValueError(f"Unexpected Shenzhen listing {code}")
        yield code, clean(data["F"]), None


def main():
    with ThreadPoolExecutor(3) as pool:
        main_board, star, sz = pool.map(download, SOURCES)
    fetched = datetime.now(timezone.utc)
    # The lists are current directories, so asOf is the local observation date.
    date = fetched.astimezone(timezone(timedelta(hours=8))).date().isoformat()
    names = {}
    for entries, minimum in [(shanghai(main_board, "1"), 1500), (shanghai(star, "8"), 500), (shenzhen(sz), 2600)]:
        before = len(names)
        for code, name, alias in entries:
            if not name or code in names:
                raise ValueError(f"Invalid or duplicate listing {code}")
            text = (alias or name).replace("*", "").replace("-", "")
            names[code] = [code, name, readings(text)] + ([alias] if alias else [])
        if len(names) - before < minimum:
            raise ValueError("Unexpectedly short company list")
    if DEST.exists() and len(names) < len(json.loads(DEST.read_text())["names"]) * 0.98:
        raise ValueError("Company list shrank by more than 2%")
    snapshot = {"source": SOURCES, "asOf": date, "fetchedAt": fetched.isoformat(), "names": list(sorted(names.values()))}
    with tempfile.TemporaryDirectory(dir=DEST.parent) as directory:
        pending = Path(directory) / DEST.name
        pending.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf8")
        os.replace(pending, DEST)
    print(f"{len(names)} listings as of {date}")


if __name__ == "__main__":
    main()
