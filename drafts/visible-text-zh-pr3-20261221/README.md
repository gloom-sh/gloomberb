# Visible text Chinese audit PR-3

## Delivery

- Directory: `drafts/visible-text-zh-pr3-20261221/`
- Direction: Simplified Chinese financial statements, dividends, filings, SEC, and disclosure terminology.
- Baseline: official `main` `ed50fe9e1ab96835f60ee03669a8c46b54a2088c`, checked on 2026-12-21 Asia/Shanghai.
- Scope: 7 audit findings and 24 fix-list entries, with 12 acceptance cases.
- Priority: 19 P1 entries and 5 P2 entries. The P2 entries cover per-share wording, publisher export attribution, the cash-distribution section label, and supporting SEC filter/detail labels. The finding groups are all P1 because the surfaces are part of the daily Chinese path.

## Files

- `SPEC.md` defines scope, terminology, key reuse, source boundaries, format rules, implementation files and validation entry points.
- `fix-list.tsv` contains 24 actionable entries with source text, proposed keys, Simplified Chinese translations, Traditional Chinese reference values, format boundaries and acceptance entry points.
- `findings.json` records FA-02, DVD-01, DVD-02, FIL-01, FIL-02, FIL-03 and FIL-04 with file and dependency metadata.
- `acceptance.csv` records 12 real-entry acceptance cases covering financial tables, dividend states and schedule, SEC lists and filters, disclosure terminology, and CSV/JSON source boundaries.

## Terminology decisions

“监管申报” is reserved for SEC and filing navigation. “公告” is used for issuer disclosures. Disclosure category `Results` uses “业绩” through a context key. Generic `Results` stays “结果”. The action to open an SEC record is “打开原始申报”.

## Dependencies and exclusions

PR-3 depends on PR-1 for shared date formatting and time display. It does not define date formatters, price-as-of text, stale-price text, or unknown reference-time text. It does not change provider-owned announcement bodies, source titles, legal issuer names, security names, form codes, CIK/accession values, URLs, raw dates, provider errors, financial calculations, or statement display units. Traditional Chinese values are reference-only for a later direction.

## Proposed implementation and verification

Likely implementation files are the files listed in `SPEC.md`. Focused tests include the disclosures model, quote labels, portfolio metrics, and typecheck. Real Web verification must cover a ticker financials tab, dividend pane, SEC list/detail/filter, disclosure filter/detail, ownership filing navigation, and CSV/JSON/CLI comparisons. OpenTUI should be exercised where each pane is available.

## Unverified boundaries

No source code was changed in this specification phase. The exact runtime route coverage, complete provider fixture matrix, OpenTUI pane availability, and final translation review remain unverified until implementation is authorized. PR-1 date formatter changes and the final zh-TW pass are outside this directory.
