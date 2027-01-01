import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GhStackService } from './ghStackService';
import {
  buildGitDocUri,
  GH_STACK_GIT_SCHEME,
  GhStackFileDecorationProvider,
  GhStackGitContentProvider,
} from './gitContentProvider';
import { GitWatcher } from './gitWatcher';
import { SquashCommitPromptManager } from './squashCommitPrompt';
import {
  StackBranchTreeItem,
  StackChangesGroupTreeItem,
  StackCommitsGroupTreeItem,
  StackCommitTreeItem,
  StackDiffFileTreeItem,
  StackSummaryTreeItem,
  StackTreeDataProvider,
  StackTreeItem,
  StackTrunkTreeItem,
  StandaloneBranchTreeItem,
} from './stackTreeDataProvider';
import { GhStackCatalogStack, StackState, StatusBarMode } from './types';

const TRUNK_OVERRIDE_STATE_KEY = 'gh-stack.trunkBranchOverride';

export function activate(context: vscode.ExtensionContext): void {
  const ghStackService = new GhStackService();
  const gitWatcher = new GitWatcher(ghStackService);
  const squashPromptManager = new SquashCommitPromptManager();
  const treeDataProvider = new StackTreeDataProvider(ghStackService, gitWatcher);

  const getEffectiveTrunkOverride = (): string | undefined => {
    const workspaceOverride = context.workspaceState.get<string>(TRUNK_OVERRIDE_STATE_KEY)?.trim();
    if (workspaceOverride) {
      return workspaceOverride;
    }
    const configured = vscode.workspace
      .getConfiguration('gh-stack')
      .get<string>('trunkBranch', '')
      .trim();
    return configured || undefined;
  };

  ghStackService.setTrunkBranchOverride(getEffectiveTrunkOverride());

  // Register Activity Bar and SCM Tree Views
  const treeView = vscode.window.createTreeView<StackTreeItem>('gh-stack.views.stack', {
    treeDataProvider,
    showCollapseAll: true,
  });
  const scmTreeView = vscode.window.createTreeView<StackTreeItem>('gh-stack.views.scmStack', {
    treeDataProvider,
    showCollapseAll: true,
  });
  treeDataProvider.setTreeViews(treeView, scmTreeView);

  const checkoutBranchByName = async (targetBranch: string, isTrunk: boolean): Promise<void> => {
    const workspaceRoot = treeDataProvider.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Checking out branch '${targetBranch}'...`,
        cancellable: false,
      },
      async () => {
        try {
          await ghStackService.checkoutBranch(workspaceRoot, targetBranch, isTrunk);
          treeDataProvider.refresh();
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(message);
        }
      }
    );
  };

  // Register virtual git content and file decoration providers for per-branch diffs
  const gitContentProviderDisposable = vscode.workspace.registerTextDocumentContentProvider(
    GH_STACK_GIT_SCHEME,
    new GhStackGitContentProvider(ghStackService)
  );
  const fileDecorationDisposable = vscode.window.registerFileDecorationProvider(
    new GhStackFileDecorationProvider()
  );

  // Status Bar Indicator
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  statusBarItem.command = 'gh-stack.focusView';

  const updateStatusBar = (state: StackState | undefined): void => {
    const mode = vscode.workspace
      .getConfiguration('gh-stack')
      .get<StatusBarMode>('statusBar', 'whenInStack');

    if (mode === 'never' || !state) {
      statusBarItem.hide();
      return;
    }

    if (state.kind === 'active') {
      const idx = state.branches.findIndex((b) => b.isCurrent || b.name === state.currentBranch);
      const posLabel =
        idx >= 0
          ? `${idx + 1}/${state.branches.length}`
          : state.currentBranch === state.trunk
            ? 'trunk'
            : `0/${state.branches.length}`;
      const stackLabel = state.stackNumber ? `Stack #${state.stackNumber}` : 'Stack';
      const hasNeedsRebase = state.branches.some((b) => !b.isMerged && b.needsRebase);
      const rebaseSuffix = hasNeedsRebase ? ' $(warning)' : '';

      statusBarItem.text = `$(layers) ${stackLabel} (${posLabel})${rebaseSuffix}`;

      const md = new vscode.MarkdownString();
      md.isTrusted = true;
      md.appendMarkdown(
        `**${stackLabel}** → \`${escapeMarkdown(state.trunk)}\` (${posLabel})\n\n`
      );
      for (const branch of [...state.branches].reverse()) {
        const marker = branch.isCurrent ? '» ' : '';
        const prPart = branch.pr ? ` (#${branch.pr.number})` : '';
        const rebasePart = !branch.isMerged && branch.needsRebase ? ' ⚠' : '';
        md.appendMarkdown(`- ${marker}\`${escapeMarkdown(branch.name)}\`${prPart}${rebasePart}\n`);
      }
      statusBarItem.tooltip = md;
      statusBarItem.show();
      return;
    }

    if (state.kind === 'ambiguous') {
      statusBarItem.text = '$(layers) Stack (ambiguous) $(warning)';
      statusBarItem.tooltip = state.message;
      statusBarItem.show();
      return;
    }

    if (mode === 'always') {
      if (state.kind === 'onTrunk') {
        statusBarItem.text = `$(git-branch) On ${state.trunk} (no stack)`;
        statusBarItem.tooltip = `Checked out on trunk '${state.trunk}' — not in a gh stack`;
        statusBarItem.show();
        return;
      }

      if (state.kind === 'standaloneBranch') {
        statusBarItem.text = `$(git-branch) ${state.branchName} (no stack)`;
        statusBarItem.tooltip = state.trunk
          ? `Standalone branch '${state.branchName}' (forked from ${state.trunk}) — not in a gh stack`
          : `Standalone branch '${state.branchName}' — not in a gh stack`;
        statusBarItem.show();
        return;
      }
    }

    statusBarItem.hide();
  };

  const stateListener = treeDataProvider.onDidUpdateState((state) => {
    updateStatusBar(state);
  });

  // Command: Open / Switch Stack
  const openStackCommand = vscode.commands.registerCommand('gh-stack.openStack', async () => {
    const workspaceRoot = treeDataProvider.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }

    const { isGitRepo, stacks } = await ghStackService.listStacks(workspaceRoot);
    if (!isGitRepo) {
      vscode.window.showInformationMessage('Current workspace is not a Git repository.');
      return;
    }

    if (stacks.length === 0) {
      vscode.window.showInformationMessage('No stacks found in the current repository.');
      return;
    }

    const latestState = treeDataProvider.getLatestState();
    const items = stacks.map((stack) => {
      const topBranch = stack.branches[stack.branches.length - 1].branch;
      const isCurrent = isCurrentStack(latestState, stack);
      const stackLabel = stack.number ? `Stack #${stack.number}` : 'Local Stack';
      const branchCountLabel =
        stack.branches.length === 1 ? '1 branch' : `${stack.branches.length} branches`;
      const descParts = [
        topBranch,
        stack.trunk?.branch ? `→ ${stack.trunk.branch}` : undefined,
        branchCountLabel,
        isCurrent ? 'current' : undefined,
      ].filter((part): part is string => Boolean(part));

      const detail = stack.branches
        .map((b) => (b.pullRequest ? `${b.branch} (#${b.pullRequest.number})` : b.branch))
        .join(' → ');

      return {
        label: isCurrent ? `$(check) ${stackLabel}` : `$(layers) ${stackLabel}`,
        description: descParts.join(' • '),
        detail,
        topBranch,
      };
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Open / Switch Stack',
      placeHolder: 'Select a stack to check out its top branch',
      matchOnDescription: true,
      matchOnDetail: true,
    });

    if (!picked) {
      return;
    }

    await checkoutBranchByName(picked.topBranch, false);
  });

  // Command: Refresh Stack
  const refreshCommand = vscode.commands.registerCommand('gh-stack.refresh', () => {
    treeDataProvider.refresh();
  });

  // Command: Focus Current Stack View
  const focusViewCommand = vscode.commands.registerCommand('gh-stack.focusView', async () => {
    await vscode.commands.executeCommand('gh-stack.views.stack.focus');
  });

  // Command: Sync Stack
  const syncStackCommand = vscode.commands.registerCommand(
    'gh-stack.syncStack',
    async (item: StackTreeItem | undefined) => {
      const workspaceRoot = treeDataProvider.getWorkspaceRoot();
      if (!workspaceRoot) {
        vscode.window.showErrorMessage('No workspace folder open.');
        return;
      }

      const label =
        item instanceof StackSummaryTreeItem && typeof item.label === 'string'
          ? item.label
          : 'stack';

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Syncing ${label}...`,
          cancellable: false,
        },
        async () => {
          try {
            const result = await ghStackService.syncStack(workspaceRoot);
            treeDataProvider.refresh();
            if (result.aborted) {
              vscode.window.showWarningMessage(result.message);
            } else {
              vscode.window.showInformationMessage(result.message);
            }
          } catch (err: unknown) {
            treeDataProvider.refresh();
            const message = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(message);
          }
        }
      );
    }
  );

  // Command: Push Stack
  const pushStackCommand = vscode.commands.registerCommand(
    'gh-stack.pushStack',
    async (item: StackTreeItem | undefined) => {
      const workspaceRoot = treeDataProvider.getWorkspaceRoot();
      if (!workspaceRoot) {
        vscode.window.showErrorMessage('No workspace folder open.');
        return;
      }

      const label =
        item instanceof StackSummaryTreeItem && typeof item.label === 'string'
          ? item.label
          : 'stack';

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Pushing ${label}...`,
          cancellable: false,
        },
        async () => {
          try {
            const summary = await ghStackService.pushStack(workspaceRoot);
            treeDataProvider.refresh();
            vscode.window.showInformationMessage(summary);
          } catch (err: unknown) {
            treeDataProvider.refresh();
            const message = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(message);
          }
        }
      );
    }
  );

  // Command: Submit Stack
  const submitStackCommand = vscode.commands.registerCommand(
    'gh-stack.submitStack',
    async (item: StackTreeItem | undefined) => {
      const workspaceRoot = treeDataProvider.getWorkspaceRoot();
      if (!workspaceRoot) {
        vscode.window.showErrorMessage('No workspace folder open.');
        return;
      }

      const label =
        item instanceof StackSummaryTreeItem && typeof item.label === 'string'
          ? item.label
          : 'stack';

      const confirm = await vscode.window.showWarningMessage(
        `Submit ${label} to GitHub?`,
        {
          modal: true,
          detail:
            'This pushes active branches, creates or updates pull requests, and updates the stack on GitHub. New PRs use auto-generated titles and are created as drafts.',
        },
        'Submit Stack'
      );
      if (confirm !== 'Submit Stack') {
        return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Submitting ${label}...`,
          cancellable: false,
        },
        async () => {
          try {
            const message = await ghStackService.submitStack(workspaceRoot);
            treeDataProvider.refresh();
            vscode.window.showInformationMessage(message);
          } catch (err: unknown) {
            treeDataProvider.refresh();
            const message = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(message);
          }
        }
      );
    }
  );

  // Command: Initialize Stack from Current Branch
  const initStackCommand = vscode.commands.registerCommand(
    'gh-stack.initStack',
    async (item: StackTreeItem | undefined) => {
      const workspaceRoot = treeDataProvider.getWorkspaceRoot();
      if (!workspaceRoot) {
        vscode.window.showErrorMessage('No workspace folder open.');
        return;
      }

      let branchName: string | undefined;
      let trunk: string | undefined;
      let isDetached = false;

      if (item instanceof StandaloneBranchTreeItem) {
        branchName = item.branchName;
        trunk = item.trunk;
        isDetached = Boolean(item.isDetached);
      } else {
        const state = await ghStackService.getStackState(workspaceRoot);
        if (state.kind === 'active') {
          vscode.window.showInformationMessage(
            `Branch '${state.currentBranch}' is already part of a stack.`
          );
          return;
        }
        if (state.kind === 'onTrunk') {
          vscode.window.showInformationMessage(
            `Checked out on trunk branch '${state.trunk}'. Switch to a branch to initialize a stack.`
          );
          return;
        }
        if (state.kind === 'ambiguous') {
          vscode.window.showErrorMessage(
            'Current branch is associated with multiple stacks. Check out a standalone branch first.'
          );
          return;
        }
        if (state.kind !== 'standaloneBranch') {
          vscode.window.showErrorMessage('No current branch available to initialize a stack from.');
          return;
        }
        branchName = state.branchName;
        trunk = state.trunk;
        isDetached = Boolean(state.isDetached);
      }

      if (isDetached || !branchName) {
        vscode.window.showErrorMessage(
          'Cannot initialize a stack from a detached HEAD. Check out a branch first.'
        );
        return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Initializing stack with branch '${branchName}'...`,
          cancellable: false,
        },
        async () => {
          try {
            const message = await ghStackService.initStack(workspaceRoot, branchName, trunk);
            treeDataProvider.refresh();
            vscode.window.showInformationMessage(message);
          } catch (err: unknown) {
            treeDataProvider.refresh();
            const message = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(message);
          }
        }
      );
    }
  );

  // Command: Open File Diff
  const openDiffCommand = vscode.commands.registerCommand(
    'gh-stack.openDiff',
    async (item: StackTreeItem | undefined) => {
      if (!(item instanceof StackDiffFileTreeItem)) {
        return;
      }

      const { repoRoot, prevLabel, rightLabel, leftCommit, rightCommit, isWorkingTree, file } =
        item;
      const baseName = path.posix.basename(file.path);

      if (isWorkingTree) {
        const diskPath = path.join(repoRoot, ...file.path.split('/'));
        if (file.status !== 'D' && fs.existsSync(diskPath)) {
          const rightUri = vscode.Uri.file(diskPath);
          if (file.status === 'A') {
            await vscode.commands.executeCommand('vscode.open', rightUri);
            return;
          }

          let leftUri: vscode.Uri;
          if (file.status === 'R' || file.status === 'C') {
            leftUri = buildGitDocUri(repoRoot, leftCommit, file.oldPath ?? file.path);
          } else {
            leftUri = buildGitDocUri(repoRoot, leftCommit, file.path);
          }

          const title = `${baseName} (${prevLabel} ↔ Working Tree)`;
          await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
          return;
        }

        const leftUri = buildGitDocUri(repoRoot, leftCommit, file.oldPath ?? file.path);
        const rightUri = buildGitDocUri(repoRoot, '', file.path);
        const title = `${baseName} (${prevLabel} ↔ Working Tree [Deleted])`;
        await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
        return;
      }

      const targetRightCommit = rightCommit ?? '';
      if (file.status === 'A') {
        const rightUri = buildGitDocUri(repoRoot, targetRightCommit, file.path);
        await vscode.commands.executeCommand('vscode.open', rightUri);
        return;
      }

      let leftUri: vscode.Uri;
      let rightUri: vscode.Uri;

      if (file.status === 'D') {
        leftUri = buildGitDocUri(repoRoot, leftCommit, file.path);
        rightUri = buildGitDocUri(repoRoot, '', file.path);
      } else if (file.status === 'R' || file.status === 'C') {
        leftUri = buildGitDocUri(repoRoot, leftCommit, file.oldPath ?? file.path);
        rightUri = buildGitDocUri(repoRoot, targetRightCommit, file.path);
      } else {
        leftUri = buildGitDocUri(repoRoot, leftCommit, file.path);
        rightUri = buildGitDocUri(repoRoot, targetRightCommit, file.path);
      }

      const title = `${baseName} (${prevLabel} ↔ ${rightLabel})`;
      await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
    }
  );

  // Command: Revert File Changes
  const revertFileCommand = vscode.commands.registerCommand(
    'gh-stack.revertFile',
    async (item: StackTreeItem | undefined) => {
      if (!(item instanceof StackDiffFileTreeItem) || !item.isWorkingTree || !item.leftCommit) {
        return;
      }

      const { repoRoot, prevLabel, leftCommit, file } = item;
      const hasLocalChanges = await ghStackService.hasLocalFileChanges(repoRoot, file);

      const message = `Revert changes to '${file.path}' back to '${prevLabel}'?`;
      const detail = hasLocalChanges
        ? `Warning: '${file.path}' has uncommitted local changes. Reverting will overwrite or delete those local changes, and they cannot be recovered.`
        : `This will restore '${file.path}' in your working tree to its state at '${prevLabel}' (${leftCommit.slice(0, 7)}).`;

      const confirm = await vscode.window.showWarningMessage(
        message,
        { modal: true, detail },
        'Revert File'
      );
      if (confirm !== 'Revert File') {
        return;
      }

      try {
        await ghStackService.revertFileToCommit(repoRoot, leftCommit, file);
        treeDataProvider.refreshWorkingTreeDiff();
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to revert '${file.path}': ${errMsg}`);
      }
    }
  );

  // Command: Squash Commits
  const squashCommitsCommand = vscode.commands.registerCommand(
    'gh-stack.squashCommits',
    async (item: StackTreeItem | undefined) => {
      if (!(item instanceof StackCommitsGroupTreeItem) || !item.canSquash || !item.rightCommit) {
        return;
      }

      const { repoRoot, branchName, prevLabel, leftCommit, rightCommit, commits } = item;
      const commitMessage = await squashPromptManager.prompt({
        repoRoot,
        branchName,
        prevLabel,
        leftCommit,
        commits,
      });

      if (!commitMessage) {
        return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Squashing ${commits.length} commits on '${branchName}'...`,
          cancellable: false,
        },
        async () => {
          try {
            const newSha = await ghStackService.squashBranchCommits(
              repoRoot,
              branchName,
              leftCommit,
              rightCommit,
              commitMessage
            );
            treeDataProvider.refresh();
            vscode.window.showInformationMessage(
              `Squashed ${commits.length} commits on '${branchName}' into ${newSha.slice(0, 7)}.`
            );
          } catch (err: unknown) {
            treeDataProvider.refresh();
            const message = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(message);
          }
        }
      );
    }
  );

  // Command: Expand All
  const expandAllCommand = vscode.commands.registerCommand(
    'gh-stack.expandAll',
    async (item: StackTreeItem | undefined) => {
      if (item instanceof StackChangesGroupTreeItem || item instanceof StackCommitTreeItem) {
        await treeDataProvider.expandAll(item);
      }
    }
  );

  // Command: Open Stack on GitHub
  const openStackOnGitHubCommand = vscode.commands.registerCommand(
    'gh-stack.openStackOnGitHub',
    (item: StackTreeItem | undefined) => {
      if (item instanceof StackSummaryTreeItem && item.stackUrl) {
        vscode.env.openExternal(vscode.Uri.parse(item.stackUrl));
      }
    }
  );

  // Command: Open PR on GitHub
  const openPrCommand = vscode.commands.registerCommand(
    'gh-stack.openPR',
    (item: StackTreeItem | undefined) => {
      if (item instanceof StackBranchTreeItem && item.branch.pr?.url) {
        vscode.env.openExternal(vscode.Uri.parse(item.branch.pr.url));
      }
    }
  );

  // Command: Select Trunk Branch Override
  const selectTrunkBranchCommand = vscode.commands.registerCommand(
    'gh-stack.selectTrunkBranch',
    async () => {
      const workspaceRoot = treeDataProvider.getWorkspaceRoot();
      if (!workspaceRoot) {
        vscode.window.showErrorMessage('No workspace folder open.');
        return;
      }

      const [autoTrunk, branches] = await Promise.all([
        ghStackService.detectAutoTrunkBranch(workspaceRoot),
        ghStackService.listBranches(workspaceRoot),
      ]);

      const currentOverride = ghStackService.getTrunkBranchOverride();
      const isAuto = !currentOverride;

      const items: Array<vscode.QuickPickItem & { branchValue: string | undefined }> = [
        {
          label: isAuto ? '$(check) Auto-detect' : '$(sparkle) Auto-detect',
          description: autoTrunk ? `currently: ${autoTrunk}` : undefined,
          detail: 'Unset trunk override and detect the default trunk branch automatically',
          branchValue: undefined,
        },
        ...branches.map((branch) => ({
          label: currentOverride === branch ? `$(check) ${branch}` : `$(git-branch) ${branch}`,
          description: branch === autoTrunk ? 'auto-detected default' : undefined,
          branchValue: branch,
        })),
      ];

      const picked = await vscode.window.showQuickPick(items, {
        title: 'Select Trunk Branch (Standalone Branch Diff Base)',
        placeHolder: 'Pick a branch to override trunk, or choose Auto-detect',
        matchOnDescription: true,
      });

      if (!picked) {
        return;
      }

      if (picked.branchValue === undefined) {
        await context.workspaceState.update(TRUNK_OVERRIDE_STATE_KEY, undefined);
        const config = vscode.workspace.getConfiguration('gh-stack');
        const inspected = config.inspect<string>('trunkBranch');
        if (inspected?.workspaceValue) {
          await config.update('trunkBranch', undefined, vscode.ConfigurationTarget.Workspace);
        }
        if (inspected?.globalValue) {
          await config.update('trunkBranch', undefined, vscode.ConfigurationTarget.Global);
        }
        ghStackService.setTrunkBranchOverride(undefined);
      } else {
        await context.workspaceState.update(TRUNK_OVERRIDE_STATE_KEY, picked.branchValue);
        ghStackService.setTrunkBranchOverride(picked.branchValue);
      }

      treeDataProvider.refresh();
    }
  );

  // Command: Checkout Branch
  const checkoutBranchCommand = vscode.commands.registerCommand(
    'gh-stack.checkoutBranch',
    async (item: StackTreeItem | undefined) => {
      let branchName: string | undefined;
      let isTrunk = false;

      if (item instanceof StackBranchTreeItem) {
        branchName = item.branch.name;
      } else if (item instanceof StackTrunkTreeItem) {
        branchName = item.branchName;
        isTrunk = true;
      }

      if (!branchName) {
        return;
      }

      await checkoutBranchByName(branchName, isTrunk);
    }
  );

  // Command: Copy PR URL
  const copyPrUrlCommand = vscode.commands.registerCommand(
    'gh-stack.copyPrUrl',
    async (item: StackTreeItem | undefined) => {
      if (item instanceof StackBranchTreeItem && item.branch.pr?.url) {
        await vscode.env.clipboard.writeText(item.branch.pr.url);
        vscode.window.showInformationMessage(
          `Copied PR URL to clipboard: #${item.branch.pr.number}`
        );
      }
    }
  );

  // Command: Copy Branch Name
  const copyBranchCommand = vscode.commands.registerCommand(
    'gh-stack.copyBranch',
    async (item: StackTreeItem | undefined) => {
      let branchName: string | undefined;
      if (item instanceof StackBranchTreeItem) {
        branchName = item.branch.name;
      } else if (item instanceof StandaloneBranchTreeItem) {
        branchName = item.branchName;
      } else if (item instanceof StackTrunkTreeItem) {
        branchName = item.branchName;
      }

      if (branchName) {
        await vscode.env.clipboard.writeText(branchName);
        vscode.window.showInformationMessage(`Copied branch name: ${branchName}`);
      }
    }
  );

  // React to git/stack file system and repository changes
  const gitWatcherDisposable = gitWatcher.onDidChange(() => {
    treeDataProvider.refresh();
  });

  // React to working-tree edits/saves for the active branch without re-querying gh stack
  const workingTreeWatcherDisposable = gitWatcher.onDidChangeWorkingTree(() => {
    treeDataProvider.refreshWorkingTreeDiff();
  });

  // React to workspace folder changes
  const workspaceChangeDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    treeDataProvider.refresh();
  });

  // React to configuration changes
  const configChangeDisposable = vscode.workspace.onDidChangeConfiguration((e) => {
    if (!e.affectsConfiguration('gh-stack')) {
      return;
    }
    if (e.affectsConfiguration('gh-stack.statusBar')) {
      updateStatusBar(treeDataProvider.getLatestState());
    }
    if (e.affectsConfiguration('gh-stack.branchOrder')) {
      treeDataProvider.redraw();
    }
    if (e.affectsConfiguration('gh-stack.trunkBranch')) {
      void context.workspaceState.update(TRUNK_OVERRIDE_STATE_KEY, undefined).then(() => {
        const configured = vscode.workspace
          .getConfiguration('gh-stack')
          .get<string>('trunkBranch', '')
          .trim();
        ghStackService.setTrunkBranchOverride(configured || undefined);
        treeDataProvider.refresh();
      });
    }
  });

  context.subscriptions.push(
    treeView,
    scmTreeView,
    gitContentProviderDisposable,
    fileDecorationDisposable,
    statusBarItem,
    gitWatcher,
    squashPromptManager,
    stateListener,
    openStackCommand,
    refreshCommand,
    focusViewCommand,
    syncStackCommand,
    pushStackCommand,
    openDiffCommand,
    revertFileCommand,
    squashCommitsCommand,
    expandAllCommand,
    openStackOnGitHubCommand,
    openPrCommand,
    submitStackCommand,
    initStackCommand,
    selectTrunkBranchCommand,
    checkoutBranchCommand,
    copyPrUrlCommand,
    copyBranchCommand,
    gitWatcherDisposable,
    workingTreeWatcherDisposable,
    workspaceChangeDisposable,
    configChangeDisposable
  );

  // Initial load so Status Bar and views populate immediately
  treeDataProvider.refresh();
}

export function deactivate(): void {}

function isCurrentStack(
  state: StackState | undefined,
  stack: GhStackCatalogStack
): boolean {
  if (state?.kind !== 'active') {
    return false;
  }
  if (state.stackId && stack.id && state.stackId === stack.id) {
    return true;
  }
  if (state.stackNumber && stack.number && state.stackNumber === stack.number) {
    return true;
  }
  return (
    state.trunk === stack.trunk?.branch &&
    state.branches.length === stack.branches.length &&
    state.branches.every((b, idx) => b.name === stack.branches[idx]?.branch)
  );
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!]/g, '\\$&');
}
