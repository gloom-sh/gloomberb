# PR-2 implementation checkpoint

Baseline

- Worktree branch `feat/cn-visible-text-pr2-terms`
- Base `origin/main` `c3b207b1ed72683a3130b0e666af6c7fbcac61fd`
- Scope is limited to Simplified Chinese overview, portfolio summary, and MembersMenu text. PR-3 files and `zh-tw.ts` are untouched.

Implemented in this checkpoint

- Added the first PR-2 `zh-CN` vocabulary batch for valuation, overview fundamentals, equity/fund share terminology, profile actions, signal history actions, portfolio P&L labels, and MembersMenu templates.
- Added stock versus ETF/fund context for `Shares outstanding` and `Float` at the CompanyFigures display boundary.
- Routed the P/E Band research label through i18n and localized the signal history hardcoded labels.
- Localized MembersMenu nouns before passing them into translated templates, keeping list names and source member names unchanged.
- Localized portfolio summary P&L, broker/mixed P&L, ex-cash, and on-cost suffixes.

Checks

- `bun test src/plugins/builtin/equities/ticker-detail/overview/quote-labels.test.ts src/plugins/builtin/portfolio/portfolio-list/metrics.test.ts src/components/command-bar/workflow/collection-actions.test.ts` passed 81/81.
- `bun run desktop:sync` completed in this worktree.
- `bun run typecheck` passed all five project groups.

Pending

- Add focused tests for translated CompanyFigures and MembersMenu noun/template branches.
- Run the Web and OpenTUI entry-point checks from `acceptance.csv`, including stock versus ETF/fund and narrow widths.
- Review remaining raw English strings in the specified PR-2 surfaces before finalizing the fix list.
