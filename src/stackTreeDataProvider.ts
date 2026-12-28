import * as path from 'path';
import * as vscode from 'vscode';
import { buildCompactedDiffTree, CompactedDiffDirNode } from './diffTree';
import { GhStackService } from './ghStackService';
import { buildDecoratedFileUri } from './gitContentProvider';
import { GitWatcher } from './gitWatcher';
import {
  BranchDiffResult,
  BranchOrder,
  CommitDiffResult,
  DiffFileStatus,
  DiffShortStat,
  GhStackBranch,
  StackCommit,
  StackDiffFile,
  StackState,
} from './types';

export type StackTreeItem =
  | StackSummaryTreeItem
  | StackBranchTreeItem
  | StandaloneBranchTreeItem
  | TrunkWorkingTreeItem
  | StackCommitsGroupTreeItem
  | StackChangesGroupTreeItem
  | StackCommitTreeItem
  | StackDiffDirectoryTreeItem
  | StackDiffFileTreeItem
  | StackTrunkTreeItem
  | StackStatusTreeItem;

export class StackSummaryTreeItem extends vscode.TreeItem {
  public readonly stackUrl: string | undefined;

  constructor(state: Extract<StackState, { kind: 'active' }>) {
    const label = state.stackNumber ? 'Stack' : 'Local Stack';
    super(label, vscode.TreeItemCollapsibleState.None);

    this.stackUrl = resolveStackUrl(state);

    const hasNeedsRebase = state.branches.some((b) => !b.isMerged && b.needsRebase);
    const descParts: string[] = [];
    if (state.stackNumber) {
      descParts.push(`#${state.stackNumber}`);
    }
    if (hasNeedsRebase) {
      descParts.push('⚠ rebase needed');
    }

    this.description = descParts.length > 0 ? descParts.join(' • ') : undefined;
    this.iconPath = new vscode.ThemeIcon('layers');
    this.contextValue = this.stackUrl ? 'stackSummaryWithUrl' : 'stackSummary';

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    const heading = state.stackNumber
      ? this.stackUrl
        ? `Stack [#${state.stackNumber}](${this.stackUrl})`
        : `Stack #${state.stackNumber}`
      : 'Local Stack';
    md.appendMarkdown(`### ${heading}\n\n`);
    if (state.repository) {
      md.appendMarkdown(`- **Repository**: \`${escapeMarkdown(state.repository)}\`\n`);
    }
    md.appendMarkdown(`- **Trunk**: \`${escapeMarkdown(state.trunk)}\`\n`);
    md.appendMarkdown(`- **Current Branch**: \`${escapeMarkdown(state.currentBranch)}\`\n`);
    md.appendMarkdown(`- **Branches**: ${state.branches.length}\n`);
    if (hasNeedsRebase) {
      md.appendMarkdown(`\n⚠ One or more branches need rebase (\`gh stack rebase\`).`);
    }
    this.tooltip = md;
  }
}

export class StackBranchTreeItem extends vscode.TreeItem {
  constructor(
    public readonly branch: GhStackBranch,
    public readonly branchIndex: number,
    public readonly layerIndex: number,
    public readonly totalLayers: number,
    public readonly prevLabel: string
  ) {
    const label: string | vscode.TreeItemLabel = branch.isCurrent
      ? {
          label: `» ${branch.name}`,
          highlights: [[0, branch.name.length + 2]],
        }
      : branch.name;

    super(label, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `branch:${branch.name}`;

    const isMerged = branch.isMerged || branch.pr?.state === 'MERGED';
    const isQueued = !isMerged && (branch.isQueued || branch.pr?.state === 'QUEUED');
    const needsRebase = !isMerged && branch.needsRebase;

    const descParts: string[] = [branch.pr ? `#${branch.pr.number}` : 'local'];
    if (isMerged) {
      descParts.push('merged');
    } else if (isQueued) {
      descParts.push('queued');
    }
    if (needsRebase) {
      descParts.push('⚠ needs rebase');
    }
    this.description = descParts.join(' • ');

    if (needsRebase) {
      this.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
    } else if (isMerged) {
      this.iconPath = new vscode.ThemeIcon('git-merge', new vscode.ThemeColor('charts.purple'));
    } else if (isQueued) {
      this.iconPath = new vscode.ThemeIcon(
        'git-pull-request',
        new vscode.ThemeColor('charts.yellow')
      );
    } else if (branch.pr) {
      this.iconPath = new vscode.ThemeIcon(
        'git-pull-request',
        new vscode.ThemeColor('charts.green')
      );
    } else {
      this.iconPath = new vscode.ThemeIcon(
        'git-branch',
        branch.isCurrent ? new vscode.ThemeColor('charts.blue') : undefined
      );
    }

    if (branch.isCurrent) {
      this.contextValue = branch.pr ? 'stackBranchCurrentWithPr' : 'stackBranchCurrentNoPr';
    } else {
      this.contextValue = branch.pr ? 'stackBranchNotCurrentWithPr' : 'stackBranchNotCurrentNoPr';
    }

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.appendMarkdown(`### \`${escapeMarkdown(branch.name)}\`\n\n`);
    md.appendMarkdown(`- **Layer**: ${layerIndex} of ${totalLayers}\n`);
    md.appendMarkdown(`- **Base layer**: \`${escapeMarkdown(prevLabel)}\`\n`);
    if (branch.isCurrent) {
      md.appendMarkdown(`- **Status**: Current branch\n`);
    }
    if (branch.pr) {
      md.appendMarkdown(
        `- **Pull Request**: [#${branch.pr.number}](${branch.pr.url}) (**${branch.pr.state}**)\n`
      );
    } else {
      md.appendMarkdown(`- **Pull Request**: None (local branch)\n`);
    }
    if (needsRebase) {
      md.appendMarkdown(`- **Rebase**: ⚠ Needs rebase onto parent\n`);
    }
    if (branch.head) {
      md.appendMarkdown(`- **HEAD**: \`${branch.head.slice(0, 7)}\`\n`);
    }
    if (branch.base) {
      md.appendMarkdown(`- **Base**: \`${branch.base.slice(0, 7)}\`\n`);
    }
    this.tooltip = md;
  }
}

export class StackCommitsGroupTreeItem extends vscode.TreeItem {
  public readonly canSquash: boolean;

  constructor(
    public readonly repoRoot: string,
    public readonly branchName: string,
    public readonly prevLabel: string,
    public readonly leftCommit: string,
    public readonly rightCommit: string | undefined,
    public readonly commits: StackCommit[],
    canSquashBranch: boolean
  ) {
    super('Commits', vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `commits:${branchName}`;
    this.description = commits.length === 1 ? '1 commit' : `${commits.length} commits`;
    this.iconPath = new vscode.ThemeIcon('git-commit');
    this.canSquash = canSquashBranch && commits.length > 1 && Boolean(rightCommit);
    this.contextValue = this.canSquash ? 'stackCommitsGroupSquashable' : 'stackCommitsGroup';

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.appendMarkdown(`### Commits on \`${escapeMarkdown(branchName)}\`\n\n`);
    md.appendMarkdown(
      `- **Base**: \`${escapeMarkdown(prevLabel)}\` (\`${leftCommit.slice(0, 7)}\`)\n`
    );
    if (rightCommit) {
      md.appendMarkdown(`- **HEAD**: \`${rightCommit.slice(0, 7)}\`\n`);
    }
    md.appendMarkdown(`- **Commits**: ${commits.length}\n`);
    this.tooltip = md;
  }
}

export class StackChangesGroupTreeItem extends vscode.TreeItem {
  constructor(
    public readonly branchName: string,
    public readonly prevLabel: string,
    public readonly leftCommit: string,
    public readonly rightCommit: string | undefined,
    public readonly isWorkingTree: boolean,
    fileCount: number,
    public readonly children: StackTreeItem[],
    shortStat?: DiffShortStat
  ) {
    super(
      'Changes',
      fileCount > 0
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    this.id = `changes:${branchName}`;
    const descParts = [fileCount === 1 ? '1 file' : `${fileCount} files`];
    const shortStatText = formatShortStat(shortStat);
    if (shortStatText) {
      descParts.push(shortStatText);
    }
    this.description = descParts.join(' • ');
    this.iconPath = new vscode.ThemeIcon('diff');
    this.contextValue = 'stackChangesGroup';

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.appendMarkdown(`### Changes on \`${escapeMarkdown(branchName)}\`\n\n`);
    md.appendMarkdown(
      `- **Base**: \`${escapeMarkdown(prevLabel)}\` (\`${leftCommit.slice(0, 7)}\`)\n`
    );
    if (isWorkingTree) {
      md.appendMarkdown(`- **Target**: Working Tree\n`);
    } else if (rightCommit) {
      md.appendMarkdown(`- **HEAD**: \`${rightCommit.slice(0, 7)}\`\n`);
    }
    md.appendMarkdown(`- **Files**: ${fileCount}\n`);
    const shortStatTooltip = formatShortStatTooltip(shortStat);
    if (shortStatTooltip) {
      md.appendMarkdown(`- **Changes**: ${shortStatTooltip}\n`);
    }
    this.tooltip = md;
  }
}

export class StackCommitTreeItem extends vscode.TreeItem {
  constructor(
    public readonly repoRoot: string,
    public readonly branchName: string,
    public readonly commit: StackCommit
  ) {
    const shortSha = commit.sha.slice(0, 7);
    const subject = commit.subject || '(no commit message)';

    super(subject, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `commit:${branchName}:${commit.sha}`;
    const descParts: string[] = [];
    if (commit.shortStat && commit.shortStat.filesChanged > 0) {
      descParts.push(
        commit.shortStat.filesChanged === 1
          ? '1 file'
          : `${commit.shortStat.filesChanged} files`
      );
    }
    const shortStatText = formatShortStat(commit.shortStat);
    if (shortStatText) {
      descParts.push(shortStatText);
    }
    this.description = descParts.length > 0 ? descParts.join(' • ') : undefined;
    this.iconPath = new vscode.ThemeIcon('git-commit');
    this.contextValue = 'stackCommit';

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.appendMarkdown(`### \`${shortSha}\`\n\n`);
    md.appendMarkdown(`**${escapeMarkdown(subject)}**\n\n`);
    if (commit.body) {
      md.appendMarkdown(`${escapeMarkdown(commit.body)}\n\n`);
    }
    md.appendMarkdown(`- **Author**: ${escapeMarkdown(commit.authorName)}\n`);
    if (commit.authorRelativeDate) {
      md.appendMarkdown(`- **Date**: ${escapeMarkdown(commit.authorRelativeDate)}\n`);
    }
    md.appendMarkdown(`- **Commit**: \`${commit.sha}\`\n`);
    const shortStatTooltip = formatShortStatTooltip(commit.shortStat);
    if (shortStatTooltip) {
      md.appendMarkdown(`- **Changes**: ${shortStatTooltip}\n`);
    }
    this.tooltip = md;
  }
}

export class StackDiffDirectoryTreeItem extends vscode.TreeItem {
  public readonly children: Array<StackDiffDirectoryTreeItem | StackDiffFileTreeItem>;

  constructor(
    dirNode: CompactedDiffDirNode,
    repoRoot: string,
    branchName: string,
    prevLabel: string,
    rightLabel: string,
    leftCommit: string,
    rightCommit: string | undefined,
    isWorkingTree: boolean,
    scopeKey: string,
    commit?: StackCommit
  ) {
    super(dirNode.displayName, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `dir:${scopeKey}:${dirNode.fullPath}`;
    this.iconPath = vscode.ThemeIcon.Folder;
    this.resourceUri = vscode.Uri.from({
      scheme: 'gh-stack-dir',
      path: `/${dirNode.fullPath}`,
    });
    this.contextValue = 'stackDiffDirectory';

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`\`/${escapeMarkdown(dirNode.fullPath)}\``);
    this.tooltip = md;

    this.children = [
      ...dirNode.dirs.map(
        (childDir) =>
          new StackDiffDirectoryTreeItem(
            childDir,
            repoRoot,
            branchName,
            prevLabel,
            rightLabel,
            leftCommit,
            rightCommit,
            isWorkingTree,
            scopeKey,
            commit
          )
      ),
      ...dirNode.files.map(
        (file) =>
          new StackDiffFileTreeItem(
            repoRoot,
            branchName,
            prevLabel,
            rightLabel,
            leftCommit,
            rightCommit,
            isWorkingTree,
            file,
            scopeKey,
            commit
          )
      ),
    ];
  }
}

export class StackDiffFileTreeItem extends vscode.TreeItem {
  constructor(
    public readonly repoRoot: string,
    public readonly branchName: string,
    public readonly prevLabel: string,
    public readonly rightLabel: string,
    public readonly leftCommit: string,
    public readonly rightCommit: string | undefined,
    public readonly isWorkingTree: boolean,
    public readonly file: StackDiffFile,
    scopeKey: string,
    commit?: StackCommit
  ) {
    const fileName = path.posix.basename(file.path);

    super(fileName, vscode.TreeItemCollapsibleState.None);
    this.id = `diff:${scopeKey}:${file.status}:${file.path}`;
    this.resourceUri = buildDecoratedFileUri(file.path, file.status);
    this.iconPath = vscode.ThemeIcon.File;
    this.description = file.oldPath ? `← ${file.oldPath}` : undefined;

    this.contextValue = isWorkingTree ? 'stackDiffFileWorkingTree' : 'stackDiffFile';
    this.command = {
      command: 'gh-stack.openDiff',
      title: 'Open Diff',
      arguments: [this],
    };

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.appendMarkdown(`### \`${escapeMarkdown(file.path)}\`\n\n`);
    if (file.oldPath) {
      md.appendMarkdown(`- **Previous path**: \`${escapeMarkdown(file.oldPath)}\`\n`);
    }
    md.appendMarkdown(`- **Status**: ${diffStatusLabel(file.status)}\n`);
    if (commit) {
      const shortSha = commit.sha.slice(0, 7);
      const subject = commit.subject || '(no commit message)';
      md.appendMarkdown(`- **Commit**: \`${shortSha}\` — ${escapeMarkdown(subject)}\n`);
      const leftShort = leftCommit ? leftCommit.slice(0, 7) : 'root';
      md.appendMarkdown(`- **Diff**: \`${leftShort}..${shortSha}\`\n`);
    } else if (isWorkingTree) {
      md.appendMarkdown(
        `- **Diff**: \`${escapeMarkdown(prevLabel)}\` → Working Tree (\`${escapeMarkdown(branchName)}\`)\n`
      );
    } else {
      const rightShort = rightCommit ? rightCommit.slice(0, 7) : '';
      md.appendMarkdown(
        `- **Diff**: \`${escapeMarkdown(prevLabel)}\` → \`${escapeMarkdown(branchName)}\` (\`${leftCommit.slice(0, 7)}..${rightShort}\`)\n`
      );
    }
    this.tooltip = md;
  }
}

export class StandaloneBranchTreeItem extends vscode.TreeItem {
  constructor(
    public readonly branchName: string,
    public readonly trunk: string | undefined,
    public readonly isDetached?: boolean,
    public readonly isTrunkOverride?: boolean
  ) {
    const label: vscode.TreeItemLabel = {
      label: `» ${branchName}`,
      highlights: [[0, branchName.length + 2]],
    };

    super(
      label,
      trunk
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None
    );

    this.id = `standalone:${branchName}`;
    this.description = trunk
      ? isTrunkOverride
        ? `standalone branch • vs ${trunk} (override)`
        : `standalone branch • vs ${trunk} fork point`
      : 'standalone branch (no trunk found)';
    this.iconPath = new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.blue'));
    this.contextValue = isDetached ? 'standaloneBranchDetached' : 'stackBranchCurrentStandalone';

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.appendMarkdown(`### \`${escapeMarkdown(branchName)}\`\n\n`);
    md.appendMarkdown(`This is a **standalone Git branch** (not part of any \`gh stack\`).\n\n`);
    if (trunk) {
      const overrideSuffix = isTrunkOverride ? ' *(override)*' : '';
      md.appendMarkdown(
        `- **Diff base**: Fork point on \`${escapeMarkdown(trunk)}\`${overrideSuffix} → Working Tree\n`
      );
    } else {
      md.appendMarkdown(`- **Diff base**: No trunk branch found\n`);
    }
    this.tooltip = md;
  }
}

export class TrunkWorkingTreeItem extends vscode.TreeItem {
  constructor(
    public readonly branchName: string,
    public readonly isDetached?: boolean,
    public readonly isTrunkOverride?: boolean
  ) {
    const label = isDetached ? `Detached HEAD at '${branchName}'` : `On '${branchName}'`;
    super(label, vscode.TreeItemCollapsibleState.Expanded);

    this.id = `trunkWorkingTree:${branchName}`;
    this.description = isTrunkOverride ? 'trunk branch (override)' : 'trunk branch';
    this.iconPath = new vscode.ThemeIcon('git-branch');
    this.contextValue = 'stackTrunkCurrent';

    const md = new vscode.MarkdownString();
    md.appendMarkdown(
      `Currently checked out on trunk branch \`${escapeMarkdown(branchName)}\`${isTrunkOverride ? ' *(override)*' : ''}.`
    );
    this.tooltip = md;
  }
}

export class StackTrunkTreeItem extends vscode.TreeItem {
  constructor(
    public readonly branchName: string,
    isCurrent: boolean,
    isStandaloneTrunk?: boolean,
    isTrunkOverride?: boolean
  ) {
    const label: string | vscode.TreeItemLabel = isCurrent
      ? {
          label: `» ${branchName}`,
          highlights: [[0, branchName.length + 2]],
        }
      : branchName;

    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = isTrunkOverride ? 'trunk (override)' : 'trunk';
    this.iconPath = new vscode.ThemeIcon(
      'git-branch',
      isCurrent ? new vscode.ThemeColor('charts.blue') : undefined
    );
    this.contextValue = isCurrent
      ? 'stackTrunkCurrent'
      : isStandaloneTrunk
        ? 'stackTrunkNotCurrentStandalone'
        : 'stackTrunkNotCurrent';

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`### Trunk: \`${escapeMarkdown(branchName)}\`\n\n`);
    if (isCurrent) {
      md.appendMarkdown(`Currently checked out on trunk.\n\n`);
    }
    if (isTrunkOverride) {
      md.appendMarkdown(`Manually overridden trunk branch for standalone branch diffs.`);
    } else if (isStandaloneTrunk) {
      md.appendMarkdown(`Auto-detected trunk branch for standalone branch diffs.`);
    } else {
      md.appendMarkdown(`Base trunk branch for this stack.`);
    }
    this.tooltip = md;
  }
}

export class StackStatusTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string | undefined,
    icon: vscode.ThemeIcon,
    tooltip?: vscode.MarkdownString | string
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = icon;
    this.tooltip = tooltip;
    this.contextValue = 'stackStatus';
  }
}

export class StackTreeDataProvider implements vscode.TreeDataProvider<StackTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    StackTreeItem | undefined | null | void
  >();
  public readonly onDidChangeTreeData: vscode.Event<StackTreeItem | undefined | null | void> =
    this._onDidChangeTreeData.event;

  private readonly _onDidUpdateState = new vscode.EventEmitter<StackState>();
  public readonly onDidUpdateState: vscode.Event<StackState> = this._onDidUpdateState.event;

  private treeView?: vscode.TreeView<StackTreeItem>;
  private scmTreeView?: vscode.TreeView<StackTreeItem>;
  private pendingLoad?: Promise<StackState>;
  private latestState?: StackState;
  private readonly parentByItem = new WeakMap<StackTreeItem, StackTreeItem>();
  private readonly childrenByItem = new WeakMap<StackTreeItem, StackTreeItem[]>();
  private activeWorkingTreeItem?:
    | StackBranchTreeItem
    | StandaloneBranchTreeItem
    | TrunkWorkingTreeItem;

  constructor(
    private readonly ghStackService: GhStackService,
    private readonly gitWatcher: GitWatcher
  ) {}

  public setTreeViews(
    treeView: vscode.TreeView<StackTreeItem>,
    scmTreeView: vscode.TreeView<StackTreeItem>
  ): void {
    this.treeView = treeView;
    this.scmTreeView = scmTreeView;
  }

  public getLatestState(): StackState | undefined {
    return this.latestState;
  }

  public getWorkspaceRoot(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return undefined;
    }
    return folders[0].uri.fsPath;
  }

  /**
   * Invalidate cached state, trigger a fresh fetch, and notify both tree views and listeners.
   */
  public refresh(): void {
    this.pendingLoad = this.loadAndNotify();
    this._onDidChangeTreeData.fire();
  }

  /**
   * Redraw the tree using the already-loaded stack state (e.g. when branchOrder changes).
   */
  public redraw(): void {
    this._onDidChangeTreeData.fire();
  }

  /**
   * Refresh only the currently checked-out branch's (or standalone branch's) working-tree
   * file list without invoking gh stack view --json or disturbing collapsed state.
   */
  public refreshWorkingTreeDiff(): void {
    if (this.activeWorkingTreeItem) {
      this._onDidChangeTreeData.fire(this.activeWorkingTreeItem);
    }
  }

  public getTreeItem(element: StackTreeItem): vscode.TreeItem {
    return element;
  }

  public getParent(element: StackTreeItem): StackTreeItem | undefined {
    return this.parentByItem.get(element);
  }

  public async expandAll(item: StackChangesGroupTreeItem | StackCommitTreeItem): Promise<void> {
    const visibleViews = [this.treeView, this.scmTreeView].filter(
      (v): v is vscode.TreeView<StackTreeItem> => Boolean(v?.visible)
    );
    if (visibleViews.length === 0) {
      return;
    }

    for (const view of visibleViews) {
      await view.reveal(item, { expand: 3, select: false, focus: false });
      const topChildren =
        item instanceof StackChangesGroupTreeItem
          ? item.children
          : (this.childrenByItem.get(item) ?? []);
      const dirs: StackDiffDirectoryTreeItem[] = [];
      collectDirectories(topChildren, dirs);
      for (const dir of dirs) {
        await view.reveal(dir, { expand: 3, select: false, focus: false });
      }
      if (dirs.length > 0) {
        await view.reveal(item, { expand: true, select: false, focus: false });
      }
    }
  }

  public async getChildren(element?: StackTreeItem): Promise<StackTreeItem[]> {
    const children = await this.resolveChildren(element);
    return this.registerChildren(element, children);
  }

  private registerChildren(
    parent: StackTreeItem | undefined,
    children: StackTreeItem[]
  ): StackTreeItem[] {
    if (parent) {
      this.childrenByItem.set(parent, children);
    }
    for (const child of children) {
      if (parent) {
        this.parentByItem.set(child, parent);
      } else {
        this.parentByItem.delete(child);
      }
      if (
        child instanceof StackChangesGroupTreeItem ||
        child instanceof StackDiffDirectoryTreeItem
      ) {
        this.registerChildren(child, child.children);
      }
    }
    return children;
  }

  private async resolveChildren(element?: StackTreeItem): Promise<StackTreeItem[]> {
    if (element instanceof StackDiffDirectoryTreeItem) {
      return element.children;
    }

    if (element instanceof StackChangesGroupTreeItem) {
      return element.children;
    }

    if (element instanceof StackCommitsGroupTreeItem) {
      if (element.commits.length === 0) {
        return [
          new StackStatusTreeItem(
            'No commits',
            `vs ${element.prevLabel}`,
            new vscode.ThemeIcon('info')
          ),
        ];
      }
      return element.commits.map(
        (commit) => new StackCommitTreeItem(element.repoRoot, element.branchName, commit)
      );
    }

    if (element instanceof StackCommitTreeItem) {
      const commitDiff = await this.ghStackService.getCommitDiff(
        element.repoRoot,
        element.commit
      );
      return this.renderCommitDiffChildren(element.branchName, commitDiff);
    }

    if (element instanceof StackBranchTreeItem) {
      const workspaceRoot = this.getWorkspaceRoot();
      const state = this.latestState;
      if (!workspaceRoot || state?.kind !== 'active') {
        return [];
      }

      const diff = await this.ghStackService.getBranchDiff(
        workspaceRoot,
        state,
        element.branchIndex
      );
      const isMerged = element.branch.isMerged || element.branch.pr?.state === 'MERGED';
      return this.renderBranchChildren(workspaceRoot, diff, !isMerged);
    }

    if (element instanceof StandaloneBranchTreeItem) {
      const workspaceRoot = this.getWorkspaceRoot();
      if (!workspaceRoot) {
        return [];
      }
      if (!element.trunk) {
        return [
          new StackStatusTreeItem(
            'No trunk branch (main/master) found to diff against',
            undefined,
            new vscode.ThemeIcon('info')
          ),
        ];
      }

      const diff = await this.ghStackService.getStandaloneBranchDiff(
        workspaceRoot,
        element.branchName,
        element.trunk
      );
      return this.renderBranchChildren(workspaceRoot, diff, !element.isDetached);
    }

    if (element instanceof TrunkWorkingTreeItem) {
      const workspaceRoot = this.getWorkspaceRoot();
      if (!workspaceRoot) {
        return [];
      }

      const diff = await this.ghStackService.getTrunkWorkingTreeDiff(
        workspaceRoot,
        element.branchName
      );
      return this.renderDiffChildren(workspaceRoot, diff);
    }

    if (element) {
      return [];
    }

    if (!this.getWorkspaceRoot()) {
      await this.gitWatcher.updateWorkspace(undefined);
      this._onDidUpdateState.fire({ kind: 'notGitRepo' });
      return [
        new StackStatusTreeItem(
          'No workspace folder open',
          undefined,
          new vscode.ThemeIcon('info')
        ),
      ];
    }

    if (!this.pendingLoad) {
      this.pendingLoad = this.loadAndNotify();
    }

    const state = await this.pendingLoad;
    return this.buildItemsForState(state);
  }

  private async loadAndNotify(): Promise<StackState> {
    const workspaceRoot = this.getWorkspaceRoot();
    await this.gitWatcher.updateWorkspace(workspaceRoot);

    if (!workspaceRoot) {
      const state: StackState = { kind: 'notGitRepo' };
      this.latestState = state;
      this._onDidUpdateState.fire(state);
      return state;
    }

    const state = await this.ghStackService.getStackState(workspaceRoot);
    this.latestState = state;
    this._onDidUpdateState.fire(state);
    return state;
  }

  private renderBranchChildren(
    workspaceRoot: string,
    diff: BranchDiffResult,
    canSquashBranch: boolean
  ): StackTreeItem[] {
    if (diff.unavailableReason || !diff.leftCommit || (!diff.isWorkingTree && !diff.rightCommit)) {
      return [
        new StackStatusTreeItem(
          diff.unavailableReason || 'Diff unavailable',
          undefined,
          new vscode.ThemeIcon('info')
        ),
      ];
    }

    const repoRoot = diff.repoRoot ?? workspaceRoot;
    const commitsGroup = new StackCommitsGroupTreeItem(
      repoRoot,
      diff.branchName,
      diff.prevLabel,
      diff.leftCommit,
      diff.rightCommit,
      diff.commits ?? [],
      canSquashBranch
    );
    const changesGroup = new StackChangesGroupTreeItem(
      diff.branchName,
      diff.prevLabel,
      diff.leftCommit,
      diff.rightCommit,
      diff.isWorkingTree,
      diff.files.length,
      this.renderDiffChildren(workspaceRoot, diff),
      diff.shortStat
    );

    return [commitsGroup, changesGroup];
  }

  private renderDiffChildren(
    workspaceRoot: string,
    diff: BranchDiffResult
  ): StackTreeItem[] {
    if (diff.unavailableReason || !diff.leftCommit || (!diff.isWorkingTree && !diff.rightCommit)) {
      return [
        new StackStatusTreeItem(
          diff.unavailableReason || 'Diff unavailable',
          undefined,
          new vscode.ThemeIcon('info')
        ),
      ];
    }

    if (diff.files.length === 0) {
      return [
        new StackStatusTreeItem(
          'No file changes',
          `vs ${diff.prevLabel}`,
          new vscode.ThemeIcon('check')
        ),
      ];
    }

    const repoRoot = diff.repoRoot ?? workspaceRoot;
    const leftCommit = diff.leftCommit;
    const rightCommit = diff.rightCommit;
    const scopeKey = `${diff.branchName}:${diff.isWorkingTree ? 'wt' : 'head'}`;
    const tree = buildCompactedDiffTree(diff.files);

    return [
      ...tree.dirs.map(
        (dirNode) =>
          new StackDiffDirectoryTreeItem(
            dirNode,
            repoRoot,
            diff.branchName,
            diff.prevLabel,
            diff.branchName,
            leftCommit,
            rightCommit,
            diff.isWorkingTree,
            scopeKey
          )
      ),
      ...tree.files.map(
        (file) =>
          new StackDiffFileTreeItem(
            repoRoot,
            diff.branchName,
            diff.prevLabel,
            diff.branchName,
            leftCommit,
            rightCommit,
            diff.isWorkingTree,
            file,
            scopeKey
          )
      ),
    ];
  }

  private renderCommitDiffChildren(
    branchName: string,
    commitDiff: CommitDiffResult
  ): StackTreeItem[] {
    if (commitDiff.unavailableReason) {
      return [
        new StackStatusTreeItem(
          commitDiff.unavailableReason,
          undefined,
          new vscode.ThemeIcon('info')
        ),
      ];
    }

    const { commit, repoRoot, files } = commitDiff;
    const shortSha = commit.sha.slice(0, 7);

    if (files.length === 0) {
      return [
        new StackStatusTreeItem(
          'No file changes',
          shortSha,
          new vscode.ThemeIcon('check')
        ),
      ];
    }

    const leftCommit = commit.parentSha ?? '';
    const prevLabel = commit.parentSha ? commit.parentSha.slice(0, 7) : 'root';
    const scopeKey = `${branchName}:commit:${commit.sha}`;
    const tree = buildCompactedDiffTree(files);

    return [
      ...tree.dirs.map(
        (dirNode) =>
          new StackDiffDirectoryTreeItem(
            dirNode,
            repoRoot,
            branchName,
            prevLabel,
            shortSha,
            leftCommit,
            commit.sha,
            false,
            scopeKey,
            commit
          )
      ),
      ...tree.files.map(
        (file) =>
          new StackDiffFileTreeItem(
            repoRoot,
            branchName,
            prevLabel,
            shortSha,
            leftCommit,
            commit.sha,
            false,
            file,
            scopeKey,
            commit
          )
      ),
    ];
  }

  private buildItemsForState(state: StackState): StackTreeItem[] {
    this.activeWorkingTreeItem = undefined;

    switch (state.kind) {
      case 'active': {
        const items: StackTreeItem[] = [new StackSummaryTreeItem(state)];
        const branchOrder = vscode.workspace
          .getConfiguration('gh-stack')
          .get<BranchOrder>('branchOrder', 'topToBottom');
        const total = state.branches.length;

        const branchItems = state.branches.map((branch, idx) => {
          const item = new StackBranchTreeItem(
            branch,
            idx,
            idx + 1,
            total,
            resolvePrevLabel(state, idx)
          );
          if (branch.isCurrent) {
            this.activeWorkingTreeItem = item;
          }
          return item;
        });

        const isTrunkCurrent = state.currentBranch === state.trunk;
        if (branchOrder === 'topToBottom') {
          for (const item of [...branchItems].reverse()) {
            items.push(item);
          }
          items.push(new StackTrunkTreeItem(state.trunk, isTrunkCurrent));
        } else {
          items.push(new StackTrunkTreeItem(state.trunk, isTrunkCurrent));
          for (const item of branchItems) {
            items.push(item);
          }
        }
        return items;
      }

      case 'onTrunk': {
        const trunkItem = new TrunkWorkingTreeItem(
          state.trunk,
          state.isDetached,
          state.isTrunkOverride
        );
        this.activeWorkingTreeItem = trunkItem;
        return [trunkItem];
      }

      case 'standaloneBranch': {
        const branchItem = new StandaloneBranchTreeItem(
          state.branchName,
          state.trunk,
          state.isDetached,
          state.isTrunkOverride
        );
        this.activeWorkingTreeItem = branchItem;

        const items: StackTreeItem[] = [branchItem];
        if (state.trunk) {
          items.push(new StackTrunkTreeItem(state.trunk, false, true, state.isTrunkOverride));
        }
        return items;
      }

      case 'ambiguous': {
        const desc =
          state.matchingStackNumbers.length > 0
            ? `stacks: ${state.matchingStackNumbers.map((n) => `#${n}`).join(', ')}`
            : state.currentBranch
              ? `branch: ${state.currentBranch}`
              : undefined;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`### Branch belongs to multiple stacks\n\n`);
        md.appendMarkdown(`${escapeMarkdown(state.message)}\n\n`);
        md.appendMarkdown(`Check out a branch unique to one stack with \`gh stack checkout <branch>\`.`);
        return [
          new StackStatusTreeItem(
            'Branch is in multiple stacks',
            desc,
            new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow')),
            md
          ),
        ];
      }

      case 'notGitRepo': {
        return [
          new StackStatusTreeItem(
            'Not a Git repository',
            undefined,
            new vscode.ThemeIcon('info')
          ),
        ];
      }

      case 'error': {
        return [
          new StackStatusTreeItem(
            'Unable to load gh stack',
            state.message,
            new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red')),
            state.message
          ),
        ];
      }
    }
  }
}

function collectDirectories(
  items: readonly StackTreeItem[],
  out: StackDiffDirectoryTreeItem[]
): void {
  for (const item of items) {
    if (item instanceof StackDiffDirectoryTreeItem) {
      out.push(item);
      collectDirectories(item.children, out);
    }
  }
}

function resolveStackUrl(
  state: Extract<StackState, { kind: 'active' }>
): string | undefined {
  if (!state.stackNumber || state.stackNumber <= 0) {
    return undefined;
  }

  for (const branch of state.branches) {
    const prUrl = branch.pr?.url;
    if (!prUrl) {
      continue;
    }
    const match = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+/i.exec(prUrl);
    if (match) {
      return `${match[1]}/stack/${state.stackNumber}`;
    }
  }

  const repo = state.repository?.trim().replace(/\/+$/, '');
  if (!repo) {
    return undefined;
  }

  if (/^https?:\/\//i.test(repo)) {
    return `${repo}/stack/${state.stackNumber}`;
  }

  const parts = repo.split('/').filter(Boolean);
  if (parts.length === 2) {
    return `https://github.com/${parts[0]}/${parts[1]}/stack/${state.stackNumber}`;
  }
  if (parts.length === 3) {
    return `https://${parts[0]}/${parts[1]}/${parts[2]}/stack/${state.stackNumber}`;
  }

  return undefined;
}

function resolvePrevLabel(
  state: Extract<StackState, { kind: 'active' }>,
  branchIndex: number
): string {
  const branch = state.branches[branchIndex];
  if (!branch) {
    return state.trunk;
  }

  if (!branch.isMerged) {
    for (let j = branchIndex - 1; j >= 0; j -= 1) {
      if (!state.branches[j].isMerged) {
        return state.branches[j].name;
      }
    }
    return state.trunk;
  }

  return branchIndex > 0 ? state.branches[branchIndex - 1].name : state.trunk;
}

function diffStatusLabel(status: DiffFileStatus): string {
  switch (status) {
    case 'A':
      return 'Added';
    case 'M':
      return 'Modified';
    case 'D':
      return 'Deleted';
    case 'R':
      return 'Renamed';
    case 'C':
      return 'Copied';
    case 'T':
      return 'Type Changed';
    case 'U':
      return 'Unmerged';
  }
}

function formatShortStat(stat: DiffShortStat | undefined): string | undefined {
  if (!stat) {
    return undefined;
  }

  const parts: string[] = [];
  if (stat.insertions > 0) {
    parts.push(`+${stat.insertions}`);
  }
  if (stat.deletions > 0) {
    parts.push(`-${stat.deletions}`);
  }

  return parts.length > 0 ? parts.join(' ') : undefined;
}

function formatShortStatTooltip(stat: DiffShortStat | undefined): string | undefined {
  if (!stat) {
    return undefined;
  }

  const parts: string[] = [];
  if (stat.filesChanged > 0) {
    parts.push(stat.filesChanged === 1 ? '1 file changed' : `${stat.filesChanged} files changed`);
  }
  const lineStat = formatShortStat(stat);
  if (lineStat) {
    parts.push(lineStat);
  }

  return parts.length > 0 ? parts.join(', ') : undefined;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!]/g, '\\$&');
}
