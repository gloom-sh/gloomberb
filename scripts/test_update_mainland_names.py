"""Offline checks for exchange directory workbooks."""

import io
import runpy
import unittest
import zipfile
from pathlib import Path


sheet = runpy.run_path(str(Path(__file__).with_name("update-mainland-names.py")))["sheet"]


class ExchangeWorkbookTest(unittest.TestCase):
    def test_shared_and_inline_strings_keep_all_text_runs(self):
        namespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, "w") as book:
            book.writestr("xl/sharedStrings.xml", f"""<sst xmlns="{namespace}">
                <si><t>股份代號</t></si>
                <si><r><t>股份</t></r><r><t>名稱</t></r></si>
            </sst>""")
            book.writestr("xl/worksheets/sheet1.xml", f"""<worksheet xmlns="{namespace}">
                <sheetData>
                    <row r="1">
                        <c r="A1" t="s"><v>0</v></c>
                        <c r="B1" t="s"><v>1</v></c>
                    </row>
                    <row r="2">
                        <c r="A2" t="inlineStr"><is><t>00700</t></is></c>
                        <c r="B2" t="inlineStr"><is><r><t>騰訊</t></r><r><t>控股</t></r></is></c>
                        <c r="E2"><v>100</v></c>
                    </row>
                </sheetData>
            </worksheet>""")

        self.assertEqual(list(sheet(payload.getvalue())), [
            {"A": "股份代號", "B": "股份名稱"},
            {"A": "00700", "B": "騰訊控股", "E": "100"},
        ])


if __name__ == "__main__":
    unittest.main()
