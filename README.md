# GitHub Stack (`gh stack`) VS Code Extension

A lightweight VS Code extension that shows the active [`gh stack`](https://github.com/github/gh-stack) for your current branch and lists every branch and pull request in the stack.

## Features

- **Activity Bar & SCM Views**: Dedicated **GitHub Stack** view in the Activity Bar, plus an optional **GitHub Stack** section in the Source Control (SCM) panel.
- **Status Bar Indicator**: Displays the active stack number, current layer position (e.g. `Stack #8660 (3/7)`), and rebase warning indicator when applicable.
- **Layer & PR Status**: Shows branch layer order, current branch highlight, PR number and state (`OPEN`, `MERGED`, `QUEUED`, or `local`), and `needs rebase` warnings.
- **Expandable Per-Layer File Diffs**: Expand any branch in the stack to see files changed compared against the previous branch (or trunk). For the currently checked-out branch, diffs compare against the live working directory and open an editable diff editor. Non-current branches compare committed layer snapshots.
- **Outside a Stack**: Clearly indicates when you are checked out on `main`/trunk (`onTrunk`) or on a standalone non-stack branch, and diffs standalone branches against their fork point on `main`/trunk with editable working-tree diffs.
- **Quick Actions**:
  - Use the inline globe action on a branch with a PR to open the PR on GitHub.
  - Inline checkout for non-current stack branches (`gh stack checkout <branch>`) and trunk (`gh stack trunk`).
  - Copy PR URL or branch name from the context menu.
- **Automatic Refresh**: Watches git `HEAD`, `packed-refs`, `<common-dir>/gh-stack` (worktree-aware), the built-in `vscode.git` extension state, and window focus changes.

## Requirements

- [GitHub CLI (`gh`)](https://cli.github.com/) installed and authenticated (`gh auth login`).
- [`gh-stack`](https://github.com/github/gh-stack) extension installed (`gh extension install github/gh-stack`).

## Extension Settings

- `gh-stack.showInScm`: Whether to also show the GitHub Stack view in the Source Control (SCM) panel (default: `true`).
- `gh-stack.branchOrder`: Order in which stack branches are listed — `topToBottom` (tip first) or `bottomToTop` (trunk-closest first) (default: `topToBottom`).
- `gh-stack.statusBar`: When to display the current `gh stack` indicator in the Status Bar — `whenInStack`, `always`, or `never` (default: `whenInStack`).

## Development & Building

Install dependencies, typecheck, and build:

```sh
npm install
npm run compile
npm run build
```

To package into a `.vsix` file for installation:

```sh
npm run package
```
