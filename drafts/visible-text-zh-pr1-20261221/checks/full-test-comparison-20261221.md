# PR-1 full-test baseline comparison

Date: 2026-12-21 Asia/Shanghai

## Commits compared

- Official main detached reference: `ed50fe9e1ab96835f60ee03669a8c46b54a2088c`
- PR-1 parent baseline: `13367edea52727719d68cebb0c7666499389aa69`
- Current PR-1 head: `93d34b36e0a52ac88bb4e0b84c1229baf27324bc`

The current PR-1 branch is based on local `main` at `13367ede`. That parent is not the later official `ed50fe9e` reference. Both baselines were therefore run separately.

## Results

| Worktree | Command | Pass | Skip | Fail | Files |
| --- | --- | ---: | ---: | ---: | ---: |
| Official main `ed50fe9e` | `bun test --isolate --timeout 20000` | 4,977 | 8 | 0 | 323 |
| PR-1 parent `13367ede` | `bun test --isolate --timeout 20000` | 4,591 | 8 | 0 | 313 |
| Current PR-1 `93d34b3` | `bun test --isolate --timeout 20000` | 4,689 | 8 | 8 | 334 |
| PR-1 parent `13367ede` | `bun test src --isolate --timeout 20000` | 4,457 | 8 | 0 | 297 |
| Current PR-1 `93d34b3` | `bun test src --isolate --timeout 20000` | 4,462 | 8 | 0 | 298 |

The `src` comparison is the relevant source-tree comparison. The five-test increase matches the PR-1 formatter and change-basis tests, and both sides pass completely.

## The eight full-suite failures

The current root worktree contains an ignored, untracked `plugins/` directory with 227 test files. The clean baseline worktrees do not contain this directory. The current full suite therefore runs 334 files, while the parent baseline runs 313 files.

The eight failures are:

- `selectTestsForChanges > narrows real repository plugin edits and fails closed on core utilities`
- `selectFloatingPromiseFiles and scoped comparison > resolves real repository runtime files accurately`
- `AskAiTab > renders assistant ticker badges and opens a floating Ticker Research pane on click`
- five `AiScreenerPane` tests covering seed, override, refresh, inline editor and invalid JSON rerun

The first two time out while scanning the larger current repository. The remaining six are in `plugins/gloom-byok-ai` and report an external registry-interface mismatch. None is in the PR-1 source modules or PR-1 focused tests. The parent baseline reports zero failures for its clean repository test set.

## Conclusion

The eight full-suite failures do not reproduce in the clean PR-1 parent baseline and do not reproduce in the current `src`-only comparison. They are attributable to the current root test environment and ignored plugin tree for this validation. The PR-1 source changes have no observed test failure in the controlled source-tree comparison.

Raw logs are stored in:

- `checks/full-test-current/bun-test.log`
- `checks/full-test-baseline/bun-test.log`
- `checks/full-test-parent-baseline/bun-test.log`
- `checks/src-test-current/bun-test.log`
- `checks/src-test-parent-baseline/bun-test.log`
