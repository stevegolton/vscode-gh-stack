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
  - Submit the stack to GitHub (`gh stack submit --auto`) from the stack summary to push active branches, create/update PRs, and update the GitHub stack.
  - Initialize a new stack containing the current standalone branch (`gh stack init <branch>`), available inline on standalone branch items or from the Command Palette.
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

To package into a `.vsix` file for local installation:

```sh
npm run package      # -> vscode-gh-stack-<version>.vsix (gitignored)
code --install-extension vscode-gh-stack-<version>.vsix
```

Packaging uses [`@vscode/vsce`](https://marketplace.visualstudio.com/items?itemName=vscode.vscode-vsce) and honours
[`.vscodeignore`](.vscodeignore), so only `dist/`, `media/`, `package.json` and `README.md` ship.

## Releasing

**Git tags are the source of truth for the version.** Pushing a `v*` tag runs
[`.github/workflows/release.yml`](.github/workflows/release.yml), which stamps
`package.json` from the tag, typechecks, builds, packages the `.vsix` and publishes it as a
GitHub Release. You never edit the version by hand and never build a release on your laptop.

### Make a release

```sh
# 1. Clean tree, up to date with origin/main
git status --porcelain && git pull --ff-only

# 2. Bump: writes package.json + package-lock.json, commits, and makes an annotated tag
npm version patch        # 0.0.1 -> 0.0.2   (use minor / major, or an explicit `npm version 0.1.0`)

# 3. Push the commit AND the tag — the tag push is what triggers CI
git push --follow-tags
```

Then watch it go:

```sh
gh run watch --repo stevegolton/vscode-gh-stack        # tail the release job
gh release view v0.0.2 --repo stevegolton/vscode-gh-stack
```

`npm version` also accepts `major` / `minor` / `patch`, or an explicit version. If you want the
bump without a tag (so no release fires), use `npm version patch --no-git-tag-version`.

### What the workflow does

1. `npm ci` (install-script approvals are pinned in `package.json` → `allowScripts`, so the
   `esbuild` postinstall runs unattended).
2. `npm version <tag minus the leading v> --no-git-tag-version --allow-same-version` — keeps the
   `.vsixmanifest` `Identity` in step with the tag.
3. `npm run compile` — `tsc --noEmit`, the release fails on a type error.
4. `npm run package` — `vsce package --no-dependencies` (the esbuild bundle is self-contained,
   so no `node_modules` is packed).
5. `gh release create <tag> --generate-notes` with the `.vsix` attached. Re-running the workflow
   on an existing tag re-uploads the asset instead of failing.

### Test builds without releasing

Run the workflow manually from the
[Actions tab](https://github.com/stevegolton/vscode-gh-stack/actions/workflows/release.yml)
(**Run workflow**) — it builds the `.vsix` and attaches it as a workflow artifact instead of
creating a release. Or from the CLI:

```sh
gh workflow run release.yml --repo stevegolton/vscode-gh-stack
```

### Pre-releases

Any hyphen in the tag makes it a pre-release, e.g.:

```sh
npm version 0.1.0-beta.1 && git push --follow-tags
```

### Fixing a bad release

```sh
gh release delete v0.0.2 --repo stevegolton/vscode-gh-stack --yes --cleanup-tag
# then bump again; never force-push a tag that has been released
```

### Marketplace publishing (not enabled)

`vsce publish` additionally requires a `icon` in `package.json` pointing at a 128x128+ square PNG
and a `VSCE_PAT`. Neither is wired into the workflow yet — release assets come from the GitHub
Release page only.
