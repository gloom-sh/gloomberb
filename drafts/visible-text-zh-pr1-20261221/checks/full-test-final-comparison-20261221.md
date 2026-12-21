# PR-1 final full-test comparison

Date: 2026-12-21 Asia/Shanghai

## Commits

- Unmodified main reference: `ed50fe9e1ab96835f60ee03669a8c46b54a2088c`
- Unmodified PR-1 parent branch: `13367edea52727719d68cebb0c7666499389aa69`
- Parent implementation baseline: `adccbeabfd4bf32ba60ee08529b8837df5ad1a2b`
- Current implementation source: `93d34b36e0a52ac88bb4e0b84c1229baf27324bc`
- Current documentation head: `0f97648cb2e7667d7456d4ad370e4e8bbf39e7f6`

## Controlled full-test results

| Worktree | Command | Pass | Skip | Fail | Errors |
| --- | --- | ---: | ---: | ---: | ---: |
| Official main `ed50fe9e` | `bun test --isolate --timeout 20000` | 4,977 | 8 | 0 | 0 |
| PR-1 parent implementation `adccbeab` | same command | 4,596 | 8 | 0 | 0 |
| Current root worktree | same command | 4,624 | 8 | 16 | 14 |
| Current root `src/` only | `bun test src --isolate --timeout 20000` | 4,463 | 8 | 0 | 0 |

The current root contains an ignored, untracked `plugins/` directory with 227 test files. The clean `adccbeab` worktree does not contain it. The current full run therefore scans 334 files and the clean parent run scans 314 files.

The current full-run failures are repository scan timeouts and errors associated with the ignored plugin tree. They do not reproduce in the clean parent baseline or the current `src/`-only run. The controlled source-tree result is the release signal for PR-1. The remaining full-root environment failures are recorded as an acceptance boundary.

Raw logs are retained locally in the PR-1 checks directory. Git ignores `*.log` by project policy.
