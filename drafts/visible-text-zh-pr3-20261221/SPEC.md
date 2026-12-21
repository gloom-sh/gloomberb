# PR-3 specification

## Scope

PR-3 completes Simplified Chinese visible text for financial statements, dividends, filings, SEC records, and disclosure categories. The baseline is official `main` at `ed50fe9e1ab96835f60ee03669a8c46b54a2088c`, checked on 2026-12-21 Asia/Shanghai. The audit sources are `drafts/visible-text-zh-audit-20261221/README.md`, `findings.json`, `current-main/`, `scripts/`, screenshots, and terminal captures.

This direction covers the Simplified Chinese portions of FA-02, DVD-01, DVD-02, FIL-01, FIL-02, FIL-03, and FIL-04. It supplies context-aware labels and empty/loading states while preserving provider-owned content. Date formatting, price-as-of text, stale-price wording, and unknown reference-time handling belong to PR-1. PR-3 consumes those shared keys and does not reimplement them. Financial statement display units already merged into main remain unchanged.

## Language policy

- `zh-CN` is the implementation target for this PR.
- `zh-TW` values in the audit are reference material for a later Traditional Chinese pass.
- `Results` remains “结果” in generic contexts. Disclosure results use a context key and display “业绩”.
- `Filing` means a regulatory filing and displays “监管申报” in filing navigation and filters. `Disclosure` remains “公告” for issuer communications.
- `Open filing` in disclosure content means opening an announcement. Filing and SEC surfaces use “打开原始申报”.
- Forms, CIKs, accession numbers, exchange names, issuer legal names, source titles, source URLs, source dates, announcement bodies, and provider error text remain source-controlled.

## Proposed implementation surface

Primary source files are `src/i18n/zh-cn.ts`, `src/plugins/builtin/equities/ticker-detail/financials/exchange-table.tsx`, `src/plugins/builtin/equities/dividend-yield/pane.tsx`, `src/plugins/builtin/filings/sec/index.tsx`, `src/plugins/builtin/filings/disclosures/model.ts`, `src/plugins/builtin/filings/disclosures/pane.tsx`, `src/plugins/builtin/equities/ticker-detail/research-groups.ts`, `src/plugins/builtin/equities/ticker-detail/financials/tab.tsx`, and `src/plugins/builtin/filings/ownership-display.ts`.

Reuse existing keys where the same concept and audience are already established. Add context keys when a global replacement would change ordinary news or disclosure wording. Proposed names are recorded in `fix-list.tsv` and `findings.json`.

## Format and source boundaries

Visible date placeholders must use the shared date formatter specified by PR-1. CSV, JSON, CLI, and machine-readable export fields retain ISO dates and stable field names. SEC form codes, CIK, accession, exchange identifiers, URLs, and provider timestamps retain source spelling. Localized labels may surround these values. Financial table periods remain source-derived periods and must not be translated into a different calendar.

## Validation entry points

Run focused tests for disclosures and quote labels, then `bun run typecheck`. Use the real Web entry points for a ticker financials tab, dividend pane, SEC filings list and detail, disclosure filters and detail, and ownership filing navigation. Use OpenTUI for the same labels when the pane is available. Verify Simplified Chinese output, source-boundary preservation, and no changes to CSV/JSON/CLI schemas. Re-run the audit scripts and compare screenshots for all P3 acceptance cases.

## Non-goals

PR-3 does not change provider data, financial calculations, statement units, shared date/time formatters, or source-owned text. It does not implement Traditional Chinese. It does not change generic `Results`, ordinary `Open filing` used by disclosures, or raw export schemas.
