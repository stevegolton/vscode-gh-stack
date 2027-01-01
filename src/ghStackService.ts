import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import {
  BranchDiffResult,
  CommitDiffResult,
  DiffFileStatus,
  DiffShortStat,
  GhStackCatalog,
  GhStackCatalogStack,
  GhStackViewJson,
  GitDirs,
  StackCommit,
  StackDiffFile,
  StackState,
} from './types';

const execFileAsync = promisify(execFile);

const MISSING_CATALOG_SENTINEL = '__MISSING__';
const LOCK_RETRY_DELAY_MS = 1200;
const EXTRA_MACOS_PATHS = ['/opt/homebrew/bin', '/usr/local/bin'];

export class GhStackService {
  private readonly inFlightByCwd = new Map<string, Promise<StackState>>();
  private readonly lastCatalogHashes = new Map<string, string>();
  private readonly commitDiffCache = new Map<string, CommitDiffResult>();
  private serializationChain: Promise<void> = Promise.resolve();
  private activeFetchCount = 0;
  private trunkBranchOverride?: string;

  public setTrunkBranchOverride(branch: string | undefined): void {
    const trimmed = branch?.trim();
    this.trunkBranchOverride = trimmed ? trimmed : undefined;
  }

  public getTrunkBranchOverride(): string | undefined {
    return this.trunkBranchOverride;
  }

  /**
   * Detect what the trunk branch auto-detection resolves to (ignoring any manual override).
   */
  public async detectAutoTrunkBranch(cwd: string): Promise<string | undefined> {
    const gitDirs = await this.getGitDirs(cwd);
    if (!gitDirs) {
      return undefined;
    }
    const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
    const { catalog } = await this.readCatalogFile(gitDirs.commonDir);
    return this.autoDetectTrunkBranch(repoRoot, catalog);
  }

  /**
   * List local and origin remote branch names in the repository, most recently committed first.
   */
  public async listBranches(cwd: string): Promise<string[]> {
    const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
    try {
      const { stdout } = await execFileAsync(
        'git',
        [
          'for-each-ref',
          '--sort=-committerdate',
          '--format=%(refname:short)',
          'refs/heads',
          'refs/remotes/origin',
        ],
        {
          cwd: repoRoot,
          env: this.execEnv(),
          maxBuffer: 5 * 1024 * 1024,
        }
      );

      const seen = new Set<string>();
      const branches: string[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line === 'origin/HEAD' || line === 'origin' || line === 'HEAD') {
          continue;
        }
        const name = line.startsWith('origin/') ? line.slice('origin/'.length) : line;
        if (!name || name === 'HEAD' || seen.has(name)) {
          continue;
        }
        seen.add(name);
        branches.push(name);
      }
      return branches;
    } catch {
      return [];
    }
  }

  /**
   * Build an environment with standard macOS Homebrew/local binary paths included.
   */
  public execEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const currentPath = env.PATH || '';
    const existingParts = currentPath.split(path.delimiter).filter(Boolean);
    const additions = EXTRA_MACOS_PATHS.filter((p) => !existingParts.includes(p));
    if (additions.length > 0) {
      env.PATH = [...additions, ...existingParts].join(path.delimiter);
    }
    return env;
  }

  /**
   * Resolve gitDir and commonDir for the repository containing cwd, or null if not a git repo.
   */
  public async getGitDirs(cwd: string): Promise<GitDirs | null> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--git-dir', '--git-common-dir'],
        {
          cwd,
          env: this.execEnv(),
          maxBuffer: 1024 * 1024,
        }
      );
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length < 2) {
        return null;
      }
      return {
        gitDir: path.resolve(cwd, lines[0]),
        commonDir: path.resolve(cwd, lines[1]),
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolve the git repository top-level directory for cwd, or undefined if not a git repo.
   */
  public async getRepoTopLevel(cwd: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 1024 * 1024,
      });
      const trimmed = stdout.trim();
      return trimmed ? path.resolve(cwd, trimmed) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Get the current checked-out branch name, or undefined if detached HEAD / error.
   */
  public async getCurrentBranch(cwd: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['branch', '--show-current'], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 1024 * 1024,
      });
      const branch = stdout.trim();
      return branch || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Query the current gh stack state for cwd, coalescing concurrent calls for the same cwd
   * and serializing gh CLI invocations across workspaces to avoid lock contention.
   */
  public getStackState(cwd: string): Promise<StackState> {
    const existing = this.inFlightByCwd.get(cwd);
    if (existing) {
      return existing;
    }

    const promise = this.runSerialized(() => this.fetchStackStateInternal(cwd, true)).finally(
      () => {
        if (this.inFlightByCwd.get(cwd) === promise) {
          this.inFlightByCwd.delete(cwd);
        }
      }
    );

    this.inFlightByCwd.set(cwd, promise);
    return promise;
  }

  /**
   * Returns true if <commonDir>/gh-stack changed externally since our last recorded fetch,
   * and false if we are currently fetching or the file hash matches our last read.
   */
  public async hasCatalogChangedExternally(commonDir: string): Promise<boolean> {
    if (this.activeFetchCount > 0) {
      return false;
    }

    const { hash } = await this.readCatalogFile(commonDir);
    const previousHash = this.lastCatalogHashes.get(commonDir);
    if (previousHash !== undefined && previousHash === hash) {
      return false;
    }
    return true;
  }

  /**
   * List all locally tracked stacks in the current repository's gh-stack catalog.
   */
  public async listStacks(
    cwd: string
  ): Promise<{ isGitRepo: boolean; stacks: GhStackCatalogStack[] }> {
    const gitDirs = await this.getGitDirs(cwd);
    if (!gitDirs) {
      return { isGitRepo: false, stacks: [] };
    }

    const { catalog } = await this.readCatalogFile(gitDirs.commonDir);
    const stacks = Array.isArray(catalog?.stacks)
      ? catalog.stacks.filter(
          (stack) => Array.isArray(stack.branches) && stack.branches.length > 0
        )
      : [];

    return { isGitRepo: true, stacks };
  }

  /**
   * Check out a branch in the stack or the trunk branch.
   */
  public async checkoutBranch(cwd: string, branchName: string, isTrunk: boolean): Promise<void> {
    const env = this.execEnv();
    if (isTrunk) {
      try {
        await execFileAsync('gh', ['stack', 'trunk'], {
          cwd,
          env,
          maxBuffer: 10 * 1024 * 1024,
        });
        return;
      } catch {
        try {
          await execFileAsync('git', ['checkout', branchName], {
            cwd,
            env,
            maxBuffer: 10 * 1024 * 1024,
          });
          return;
        } catch (gitErr: unknown) {
          throw new Error(
            `Failed to checkout trunk branch '${branchName}': ${extractErrorMessage(gitErr)}`
          );
        }
      }
    }

    try {
      await execFileAsync('gh', ['stack', 'checkout', branchName], {
        cwd,
        env,
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch (err: unknown) {
      throw new Error(`Failed to checkout branch '${branchName}': ${extractErrorMessage(err)}`);
    }
  }

  /**
   * Sync the current stack with the remote (`gh stack sync`).
   */
  public syncStack(cwd: string): Promise<{ aborted: boolean; message: string }> {
    return this.runSerialized(() => this.runSyncStackInternal(cwd, true));
  }

  /**
   * Push active branches in the current stack to the remote (`gh stack push`).
   */
  public pushStack(cwd: string): Promise<string> {
    return this.runSerialized(() => this.runPushStackInternal(cwd, true));
  }

  /**
   * Submit the current stack to GitHub (`gh stack submit --auto`).
   * Uses --auto because extension commands run non-interactively.
   */
  public submitStack(cwd: string): Promise<string> {
    return this.runSerialized(() => this.runSubmitStackInternal(cwd, true));
  }

  /**
   * Initialize a new stack from an existing branch (`gh stack init <branch>`).
   */
  public initStack(cwd: string, branchName: string, trunk?: string): Promise<string> {
    return this.runSerialized(() => this.runInitStackInternal(cwd, branchName, trunk, true));
  }

  private async runSyncStackInternal(
    cwd: string,
    allowLockRetry: boolean
  ): Promise<{ aborted: boolean; message: string }> {
    this.activeFetchCount += 1;
    try {
      const { stdout, stderr } = await execFileAsync('gh', ['stack', 'sync'], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 10 * 1024 * 1024,
      });
      const combined = `${stdout}\n${stderr}`;
      if (/sync aborted/i.test(combined)) {
        return {
          aborted: true,
          message:
            cleanCliMessage(combined) || 'Sync aborted: local and remote stacks have diverged.',
        };
      }
      return {
        aborted: false,
        message: extractLastStatusLine(stdout, stderr, 'Stack synced.'),
      };
    } catch (err: unknown) {
      const code = asErrorRecord(err)?.code;
      if (code === 8 && allowLockRetry) {
        await delay(LOCK_RETRY_DELAY_MS);
        return this.runSyncStackInternal(cwd, false);
      }
      throw new Error(`Failed to sync stack: ${cleanCliMessage(extractErrorMessage(err))}`);
    } finally {
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
    }
  }

  private async runPushStackInternal(cwd: string, allowLockRetry: boolean): Promise<string> {
    this.activeFetchCount += 1;
    try {
      const { stdout, stderr } = await execFileAsync('gh', ['stack', 'push'], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 10 * 1024 * 1024,
      });
      return extractLastStatusLine(stdout, stderr, 'Stack pushed.');
    } catch (err: unknown) {
      const code = asErrorRecord(err)?.code;
      if (code === 8 && allowLockRetry) {
        await delay(LOCK_RETRY_DELAY_MS);
        return this.runPushStackInternal(cwd, false);
      }
      throw new Error(`Failed to push stack: ${cleanCliMessage(extractErrorMessage(err))}`);
    } finally {
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
    }
  }

  private async runSubmitStackInternal(cwd: string, allowLockRetry: boolean): Promise<string> {
    this.activeFetchCount += 1;
    try {
      const { stdout, stderr } = await execFileAsync('gh', ['stack', 'submit', '--auto'], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 10 * 1024 * 1024,
      });
      return extractLastStatusLine(stdout, stderr, 'Stack submitted.');
    } catch (err: unknown) {
      const code = asErrorRecord(err)?.code;
      if (code === 8 && allowLockRetry) {
        await delay(LOCK_RETRY_DELAY_MS);
        return this.runSubmitStackInternal(cwd, false);
      }
      throw new Error(`Failed to submit stack: ${cleanCliMessage(extractErrorMessage(err))}`);
    } finally {
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
    }
  }

  private async runInitStackInternal(
    cwd: string,
    branchName: string,
    trunk: string | undefined,
    allowLockRetry: boolean
  ): Promise<string> {
    this.activeFetchCount += 1;
    try {
      const args = ['stack', 'init'];
      if (trunk) {
        args.push('--base', trunk);
      }
      args.push(branchName);

      const { stdout, stderr } = await execFileAsync('gh', args, {
        cwd,
        env: this.execEnv(),
        maxBuffer: 10 * 1024 * 1024,
      });
      return extractLastStatusLine(stdout, stderr, 'Stack initialized.');
    } catch (err: unknown) {
      const code = asErrorRecord(err)?.code;
      if (code === 8 && allowLockRetry) {
        await delay(LOCK_RETRY_DELAY_MS);
        return this.runInitStackInternal(cwd, branchName, trunk, false);
      }
      throw new Error(`Failed to initialize stack: ${cleanCliMessage(extractErrorMessage(err))}`);
    } finally {
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
    }
  }

  /**
   * Squash all commits in `leftCommit..expectedHeadCommit` on `branchName` into a
   * single commit with `commitMessage`, without modifying the index or working tree.
   * Returns the SHA of the newly created commit.
   */
  public squashBranchCommits(
    repoRoot: string,
    branchName: string,
    leftCommit: string,
    expectedHeadCommit: string,
    commitMessage: string
  ): Promise<string> {
    return this.runSerialized(() =>
      this.squashBranchCommitsInternal(
        repoRoot,
        branchName,
        leftCommit,
        expectedHeadCommit,
        commitMessage
      )
    );
  }

  private async squashBranchCommitsInternal(
    repoRoot: string,
    branchName: string,
    leftCommit: string,
    expectedHeadCommit: string,
    commitMessage: string
  ): Promise<string> {
    const trimmedMessage = commitMessage.trim();
    if (!trimmedMessage) {
      throw new Error('Commit message cannot be empty.');
    }

    const branchRef = `refs/heads/${branchName}`;
    const currentTip = await this.resolveCommit(repoRoot, branchRef);
    if (!currentTip) {
      throw new Error(`Local branch '${branchName}' was not found.`);
    }
    if (currentTip !== expectedHeadCommit) {
      throw new Error(
        `Branch '${branchName}' has changed since the squash dialog was opened. Please refresh and try again.`
      );
    }
    if (leftCommit === expectedHeadCommit) {
      throw new Error(`Branch '${branchName}' has no commits to squash.`);
    }

    const isAnc = await this.isAncestor(repoRoot, leftCommit, expectedHeadCommit);
    if (!isAnc) {
      throw new Error(
        `Base commit ${leftCommit.slice(0, 7)} is not an ancestor of '${branchName}'.`
      );
    }

    const env = this.execEnv();
    const shouldSign = await this.shouldSignCommits(repoRoot, env);
    const commitTreeArgs = [
      'commit-tree',
      `${expectedHeadCommit}^{tree}`,
      '-p',
      leftCommit,
      ...(shouldSign ? ['-S'] : []),
      '-F',
      '-',
    ];

    let newSha: string;
    try {
      const { stdout } = await execFileWithInput(
        'git',
        commitTreeArgs,
        `${trimmedMessage}\n`,
        {
          cwd: repoRoot,
          env,
          maxBuffer: 1024 * 1024,
        }
      );
      newSha = stdout.trim();
    } catch (err: unknown) {
      throw new Error(`Failed to create squashed commit: ${extractErrorMessage(err)}`);
    }

    if (!newSha) {
      throw new Error('Failed to create squashed commit: git returned an empty commit SHA.');
    }

    const checkedOutBranch = await this.getCurrentBranch(repoRoot);
    const targetRef = checkedOutBranch === branchName ? 'HEAD' : branchRef;
    const firstLine = trimmedMessage.split(/\r?\n/, 1)[0];

    try {
      await execFileAsync(
        'git',
        ['update-ref', '-m', `squash: ${firstLine}`, targetRef, newSha, expectedHeadCommit],
        {
          cwd: repoRoot,
          env,
          maxBuffer: 1024 * 1024,
        }
      );
    } catch (err: unknown) {
      throw new Error(
        `Failed to update branch '${branchName}' to squashed commit: ${extractErrorMessage(err)}`
      );
    }

    return newSha;
  }

  private async shouldSignCommits(repoRoot: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('git', ['config', '--bool', '--get', 'commit.gpgSign'], {
        cwd: repoRoot,
        env,
        maxBuffer: 1024 * 1024,
      });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  /**
   * Check whether a file (or its previous path for renames/copies) has uncommitted
   * local changes in the index or working tree.
   */
  public async hasLocalFileChanges(repoRoot: string, file: StackDiffFile): Promise<boolean> {
    const paths = [file.path];
    if (file.oldPath && file.oldPath !== file.path) {
      paths.push(file.oldPath);
    }

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['status', '--porcelain=v1', '-z', '--', ...paths],
        {
          cwd: repoRoot,
          env: this.execEnv(),
          maxBuffer: 1024 * 1024,
        }
      );
      return stdout.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Revert a file in the working tree (and index) back to its state at `leftCommit`.
   */
  public async revertFileToCommit(
    repoRoot: string,
    leftCommit: string,
    file: StackDiffFile
  ): Promise<void> {
    const env = this.execEnv();

    if (file.status === 'A' || file.status === 'C') {
      await this.removeFileFromWorktree(repoRoot, file.path, env);
      return;
    }

    if (file.status === 'R') {
      if (file.oldPath) {
        await execFileAsync('git', ['checkout', leftCommit, '--', file.oldPath], {
          cwd: repoRoot,
          env,
          maxBuffer: 1024 * 1024,
        });
      }
      await this.removeFileFromWorktree(repoRoot, file.path, env);
      return;
    }

    await execFileAsync('git', ['checkout', leftCommit, '--', file.path], {
      cwd: repoRoot,
      env,
      maxBuffer: 1024 * 1024,
    });
  }

  private async removeFileFromWorktree(
    repoRoot: string,
    repoRelativePath: string,
    env: NodeJS.ProcessEnv
  ): Promise<void> {
    await execFileAsync('git', ['rm', '-f', '--ignore-unmatch', '--', repoRelativePath], {
      cwd: repoRoot,
      env,
      maxBuffer: 1024 * 1024,
    });

    const diskPath = path.join(repoRoot, ...repoRelativePath.split('/'));
    try {
      await fs.promises.unlink(diskPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  private async resolveBranchDiffRange(
    cwd: string,
    state: Extract<StackState, { kind: 'active' }>,
    branchIndex: number
  ): Promise<{
    branchName: string;
    prevLabel: string;
    repoRoot?: string;
    leftCommit?: string;
    rightCommit?: string;
    isWorkingTree: boolean;
    unavailableReason?: string;
  }> {
    const branch = state.branches[branchIndex];
    if (!branch) {
      return {
        branchName: '',
        prevLabel: state.trunk,
        isWorkingTree: false,
        unavailableReason: 'Branch not found in stack',
      };
    }

    const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
    const isWorkingTree = Boolean(branch.isCurrent && state.currentBranch === branch.name);

    let rightCommit =
      (await this.resolveCommit(repoRoot, `refs/heads/${branch.name}`)) ??
      (branch.head ? await this.resolveCommit(repoRoot, branch.head) : undefined) ??
      (await this.resolveCommit(repoRoot, `refs/remotes/origin/${branch.name}`));

    if (isWorkingTree && !rightCommit) {
      rightCommit = await this.resolveCommit(repoRoot, 'HEAD');
    }

    if (!rightCommit && !isWorkingTree) {
      return {
        branchName: branch.name,
        prevLabel: state.trunk,
        repoRoot,
        isWorkingTree: false,
        unavailableReason: 'Branch commit not found locally',
      };
    }

    let prevLabel = state.trunk;
    let prevCandidateCommit: string | undefined;

    if (!branch.isMerged) {
      let prevBranchIndex = -1;
      for (let j = branchIndex - 1; j >= 0; j -= 1) {
        if (!state.branches[j].isMerged) {
          prevBranchIndex = j;
          break;
        }
      }

      if (prevBranchIndex >= 0) {
        const prev = state.branches[prevBranchIndex];
        prevLabel = prev.name;
        prevCandidateCommit =
          (await this.resolveCommit(repoRoot, `refs/heads/${prev.name}`)) ??
          (prev.head ? await this.resolveCommit(repoRoot, prev.head) : undefined) ??
          (await this.resolveCommit(repoRoot, `refs/remotes/origin/${prev.name}`));
      } else {
        prevLabel = state.trunk;
        prevCandidateCommit =
          (await this.resolveCommit(repoRoot, `refs/heads/${state.trunk}`)) ??
          (await this.resolveCommit(repoRoot, `refs/remotes/origin/${state.trunk}`)) ??
          (branch.base ? await this.resolveCommit(repoRoot, branch.base) : undefined);
      }
    } else if (branchIndex > 0) {
      const prev = state.branches[branchIndex - 1];
      prevLabel = prev.name;
      prevCandidateCommit =
        (await this.resolveCommit(repoRoot, `refs/heads/${prev.name}`)) ??
        (prev.head ? await this.resolveCommit(repoRoot, prev.head) : undefined) ??
        (branch.base ? await this.resolveCommit(repoRoot, branch.base) : undefined);
    } else {
      prevLabel = state.trunk;
      prevCandidateCommit =
        (branch.base ? await this.resolveCommit(repoRoot, branch.base) : undefined) ??
        (await this.resolveCommit(repoRoot, `refs/heads/${state.trunk}`)) ??
        (await this.resolveCommit(repoRoot, `refs/remotes/origin/${state.trunk}`));
    }

    let leftCommit: string | undefined;
    if (prevCandidateCommit) {
      if (rightCommit) {
        let mb = await this.getMergeBase(repoRoot, prevCandidateCommit, rightCommit);
        if (mb === rightCommit && branch.isMerged && branch.base) {
          const baseSha = await this.resolveCommit(repoRoot, branch.base);
          if (baseSha && baseSha !== rightCommit) {
            mb = baseSha;
          }
        }
        leftCommit = mb ?? prevCandidateCommit;
      } else {
        leftCommit = prevCandidateCommit;
      }
    } else if (branch.base) {
      leftCommit = await this.resolveCommit(repoRoot, branch.base);
    }

    if (!leftCommit) {
      return {
        branchName: branch.name,
        prevLabel,
        repoRoot,
        isWorkingTree,
        unavailableReason: 'Base commit not found locally',
      };
    }

    return {
      branchName: branch.name,
      prevLabel,
      repoRoot,
      leftCommit,
      rightCommit,
      isWorkingTree,
    };
  }

  /**
   * Compute the list of changed files in state.branches[branchIndex] compared against
   * the previous layer (or trunk) in the stack. For the currently checked-out branch,
   * compares against the live working directory (including untracked files).
   */
  public async getBranchDiff(
    cwd: string,
    state: Extract<StackState, { kind: 'active' }>,
    branchIndex: number
  ): Promise<BranchDiffResult> {
    const range = await this.resolveBranchDiffRange(cwd, state, branchIndex);
    if (range.unavailableReason || !range.repoRoot || !range.leftCommit) {
      return {
        branchName: range.branchName,
        prevLabel: range.prevLabel,
        repoRoot: range.repoRoot,
        isWorkingTree: range.isWorkingTree,
        files: [],
        unavailableReason: range.unavailableReason ?? 'Diff unavailable',
      };
    }

    const { branchName, prevLabel, repoRoot, leftCommit, rightCommit, isWorkingTree } = range;

    try {
      if (isWorkingTree) {
        const [files, commits, shortStat] = await Promise.all([
          this.computeWorkingTreeDiff(repoRoot, leftCommit),
          rightCommit
            ? this.getCommitsInRange(repoRoot, leftCommit, rightCommit)
            : Promise.resolve([]),
          this.getDiffShortStat(repoRoot, leftCommit),
        ]);
        return {
          branchName,
          prevLabel,
          repoRoot,
          leftCommit,
          rightCommit,
          isWorkingTree: true,
          files,
          commits,
          shortStat,
        };
      }

      const [{ stdout }, commits, shortStat] = await Promise.all([
        execFileAsync(
          'git',
          ['diff', '--name-status', '-z', '-M', leftCommit, rightCommit!],
          {
            cwd: repoRoot,
            env: this.execEnv(),
            maxBuffer: 20 * 1024 * 1024,
          }
        ),
        this.getCommitsInRange(repoRoot, leftCommit, rightCommit!),
        this.getDiffShortStat(repoRoot, leftCommit, rightCommit!),
      ]);

      const files = parseDiffNameStatusZ(stdout);
      return {
        branchName,
        prevLabel,
        repoRoot,
        leftCommit,
        rightCommit,
        isWorkingTree: false,
        files,
        commits,
        shortStat,
      };
    } catch (err: unknown) {
      return {
        branchName,
        prevLabel,
        repoRoot,
        leftCommit,
        rightCommit,
        isWorkingTree,
        files: [],
        unavailableReason: `Failed to compute diff: ${extractErrorMessage(err)}`,
      };
    }
  }

  private async resolveStandaloneBranchRange(
    cwd: string,
    trunk: string
  ): Promise<{
    repoRoot: string;
    leftCommit?: string;
    headCommit?: string;
    unavailableReason?: string;
  }> {
    const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
    const headCommit = await this.resolveCommit(repoRoot, 'HEAD');
    if (!headCommit) {
      return {
        repoRoot,
        unavailableReason: 'HEAD commit not found',
      };
    }

    const localTrunkSha = await this.resolveCommit(repoRoot, `refs/heads/${trunk}`);
    const remoteTrunkSha = await this.resolveCommit(repoRoot, `refs/remotes/origin/${trunk}`);
    const mbLocal = localTrunkSha
      ? await this.getMergeBase(repoRoot, localTrunkSha, headCommit)
      : undefined;
    const mbRemote = remoteTrunkSha
      ? await this.getMergeBase(repoRoot, remoteTrunkSha, headCommit)
      : undefined;

    let leftCommit: string | undefined;
    if (mbLocal && mbRemote && mbLocal !== mbRemote) {
      leftCommit = (await this.isAncestor(repoRoot, mbLocal, mbRemote)) ? mbRemote : mbLocal;
    } else {
      leftCommit = mbLocal ?? mbRemote ?? localTrunkSha ?? remoteTrunkSha;
    }

    if (!leftCommit) {
      return {
        repoRoot,
        headCommit,
        unavailableReason: `Trunk '${trunk}' commit not found locally`,
      };
    }

    return {
      repoRoot,
      leftCommit,
      headCommit,
    };
  }

  /**
   * Compute the live working-directory diff for a standalone non-stack branch
   * against its most recent fork point (merge-base) on trunk.
   */
  public async getStandaloneBranchDiff(
    cwd: string,
    branchName: string,
    trunk: string
  ): Promise<BranchDiffResult> {
    const range = await this.resolveStandaloneBranchRange(cwd, trunk);
    if (range.unavailableReason || !range.leftCommit || !range.headCommit) {
      return {
        branchName,
        prevLabel: trunk,
        repoRoot: range.repoRoot,
        isWorkingTree: true,
        files: [],
        unavailableReason: range.unavailableReason ?? 'Diff unavailable',
      };
    }

    const { repoRoot, leftCommit, headCommit } = range;

    try {
      const [files, commits, shortStat] = await Promise.all([
        this.computeWorkingTreeDiff(repoRoot, leftCommit),
        this.getCommitsInRange(repoRoot, leftCommit, headCommit),
        this.getDiffShortStat(repoRoot, leftCommit),
      ]);
      return {
        branchName,
        prevLabel: trunk,
        repoRoot,
        leftCommit,
        rightCommit: headCommit,
        isWorkingTree: true,
        files,
        commits,
        shortStat,
      };
    } catch (err: unknown) {
      return {
        branchName,
        prevLabel: trunk,
        repoRoot,
        leftCommit,
        rightCommit: headCommit,
        isWorkingTree: true,
        files: [],
        unavailableReason: `Failed to compute diff: ${extractErrorMessage(err)}`,
      };
    }
  }

  /**
   * Compute the live working-directory diff on the trunk branch against HEAD.
   */
  public async getTrunkWorkingTreeDiff(
    cwd: string,
    trunk: string
  ): Promise<BranchDiffResult> {
    const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
    const headCommit = await this.resolveCommit(repoRoot, 'HEAD');
    if (!headCommit) {
      return {
        branchName: trunk,
        prevLabel: trunk,
        repoRoot,
        isWorkingTree: true,
        files: [],
        unavailableReason: 'HEAD commit not found',
      };
    }

    try {
      const files = await this.computeWorkingTreeDiff(repoRoot, headCommit);
      return {
        branchName: trunk,
        prevLabel: trunk,
        repoRoot,
        leftCommit: headCommit,
        rightCommit: headCommit,
        isWorkingTree: true,
        files,
      };
    } catch (err: unknown) {
      return {
        branchName: trunk,
        prevLabel: trunk,
        repoRoot,
        leftCommit: headCommit,
        rightCommit: headCommit,
        isWorkingTree: true,
        files: [],
        unavailableReason: `Failed to compute diff: ${extractErrorMessage(err)}`,
      };
    }
  }

  private async computeWorkingTreeDiff(
    repoRoot: string,
    leftCommit: string
  ): Promise<StackDiffFile[]> {
    const [{ stdout: diffStdout }, { stdout: untrackedStdout }] = await Promise.all([
      execFileAsync('git', ['diff', '--name-status', '-z', '-M', leftCommit], {
        cwd: repoRoot,
        env: this.execEnv(),
        maxBuffer: 20 * 1024 * 1024,
      }),
      execFileAsync('git', ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'], {
        cwd: repoRoot,
        env: this.execEnv(),
        maxBuffer: 20 * 1024 * 1024,
      }),
    ]);

    const trackedFiles = parseDiffNameStatusZ(diffStdout);
    const filesByPath = new Map<string, StackDiffFile>();
    for (const file of trackedFiles) {
      filesByPath.set(file.path, file);
    }

    const untrackedPaths = untrackedStdout ? untrackedStdout.split('\0').filter(Boolean) : [];
    for (const untrackedPath of untrackedPaths) {
      const existing = filesByPath.get(untrackedPath);
      if (existing?.status === 'D') {
        filesByPath.set(untrackedPath, { status: 'M', path: untrackedPath });
      } else if (!existing) {
        filesByPath.set(untrackedPath, { status: 'A', path: untrackedPath });
      }
    }

    return Array.from(filesByPath.values()).sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Compute the list of changed files for an individual commit against its first parent
   * (or the empty tree for a root commit).
   */
  public async getCommitDiff(repoRoot: string, commit: StackCommit): Promise<CommitDiffResult> {
    const cacheKey = `${repoRoot}:${commit.sha}`;
    const cached = this.commitDiffCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const args = commit.parentSha
        ? ['diff', '--name-status', '-z', '-M', commit.parentSha, commit.sha]
        : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '-M', commit.sha];

      const { stdout } = await execFileAsync('git', args, {
        cwd: repoRoot,
        env: this.execEnv(),
        maxBuffer: 20 * 1024 * 1024,
      });

      const files = parseDiffNameStatusZ(stdout);
      const result: CommitDiffResult = {
        commit,
        repoRoot,
        files,
      };

      if (this.commitDiffCache.size >= 500) {
        this.commitDiffCache.clear();
      }
      this.commitDiffCache.set(cacheKey, result);
      return result;
    } catch (err: unknown) {
      return {
        commit,
        repoRoot,
        files: [],
        unavailableReason: `Failed to compute commit diff: ${extractErrorMessage(err)}`,
      };
    }
  }

  private async getDiffShortStat(
    repoRoot: string,
    leftCommit: string,
    rightCommit?: string
  ): Promise<DiffShortStat | undefined> {
    if (!leftCommit || (rightCommit !== undefined && leftCommit === rightCommit)) {
      return undefined;
    }

    try {
      const args = ['diff', '--shortstat', '-M', leftCommit];
      if (rightCommit !== undefined) {
        args.push(rightCommit);
      }
      const { stdout } = await execFileAsync('git', args, {
        cwd: repoRoot,
        env: { ...this.execEnv(), LC_ALL: 'C' },
        maxBuffer: 1024 * 1024,
      });
      return parseDiffShortStat(stdout);
    } catch {
      return undefined;
    }
  }

  private async getCommitsInRange(
    repoRoot: string,
    leftCommit: string,
    rightCommit: string
  ): Promise<StackCommit[]> {
    if (!leftCommit || !rightCommit || leftCommit === rightCommit) {
      return [];
    }

    try {
      const { stdout } = await execFileAsync(
        'git',
        [
          'log',
          '--shortstat',
          '--diff-merges=first-parent',
          '-M',
          '--format=tformat:%x00%H%x1f%P%x1f%an%x1f%ar%x1f%s%x1f%b%x00',
          `${leftCommit}..${rightCommit}`,
        ],
        {
          cwd: repoRoot,
          env: { ...this.execEnv(), LC_ALL: 'C' },
          maxBuffer: 20 * 1024 * 1024,
        }
      );
      return parseGitLogWithShortStat(stdout);
    } catch {
      return [];
    }
  }

  /**
   * Read a file's contents at a specific git commit, returning a placeholder for binary files.
   */
  public async getFileContentAtCommit(
    cwd: string,
    commit: string,
    repoRelativePath: string
  ): Promise<string> {
    if (!commit || !repoRelativePath) {
      return '';
    }

    const buffer = await execFileBuffer('git', ['show', `${commit}:${repoRelativePath}`], {
      cwd,
      env: this.execEnv(),
      maxBuffer: 25 * 1024 * 1024,
    });

    const probeLength = Math.min(buffer.length, 8000);
    for (let i = 0; i < probeLength; i += 1) {
      if (buffer[i] === 0x00) {
        return '[Binary file cannot be displayed as text]';
      }
    }

    return buffer.toString('utf8');
  }

  private async resolveCommit(cwd: string, rev: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 1024 * 1024,
      });
      const sha = stdout.trim();
      return sha || undefined;
    } catch {
      return undefined;
    }
  }

  private async getMergeBase(cwd: string, refA: string, refB: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['merge-base', refA, refB], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 1024 * 1024,
      });
      const sha = stdout.trim();
      return sha || undefined;
    } catch {
      return undefined;
    }
  }

  private async isAncestor(
    cwd: string,
    maybeAncestor: string,
    commit: string
  ): Promise<boolean> {
    try {
      await execFileAsync('git', ['merge-base', '--is-ancestor', maybeAncestor, commit], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 1024 * 1024,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async canResolveBranch(repoRoot: string, name: string): Promise<boolean> {
    const sha =
      (await this.resolveCommit(repoRoot, `refs/heads/${name}`)) ??
      (await this.resolveCommit(repoRoot, `refs/remotes/origin/${name}`));
    return Boolean(sha);
  }

  private async detectTrunkBranch(
    repoRoot: string,
    catalog: GhStackCatalog | null
  ): Promise<{ trunk: string | undefined; isOverride: boolean }> {
    if (this.trunkBranchOverride && (await this.canResolveBranch(repoRoot, this.trunkBranchOverride))) {
      return { trunk: this.trunkBranchOverride, isOverride: true };
    }
    const trunk = await this.autoDetectTrunkBranch(repoRoot, catalog);
    return { trunk, isOverride: false };
  }

  private async autoDetectTrunkBranch(
    repoRoot: string,
    catalog: GhStackCatalog | null
  ): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
        {
          cwd: repoRoot,
          env: this.execEnv(),
          maxBuffer: 1024 * 1024,
        }
      );
      const raw = stdout.trim();
      const candidate = raw.startsWith('origin/') ? raw.slice('origin/'.length) : raw;
      if (candidate && (await this.canResolveBranch(repoRoot, candidate))) {
        return candidate;
      }
    } catch {
      // refs/remotes/origin/HEAD may not be configured.
    }

    const catalogTrunk = catalog?.stacks?.[0]?.trunk?.branch;
    if (catalogTrunk && (await this.canResolveBranch(repoRoot, catalogTrunk))) {
      return catalogTrunk;
    }

    const fallbackCandidates: string[] = [];
    try {
      const { stdout } = await execFileAsync('git', ['config', '--get', 'init.defaultBranch'], {
        cwd: repoRoot,
        env: this.execEnv(),
        maxBuffer: 1024 * 1024,
      });
      const configuredDefault = stdout.trim();
      if (configuredDefault) {
        fallbackCandidates.push(configuredDefault);
      }
    } catch {
      // init.defaultBranch may not be set.
    }

    for (const standard of ['main', 'master']) {
      if (!fallbackCandidates.includes(standard)) {
        fallbackCandidates.push(standard);
      }
    }

    for (const candidate of fallbackCandidates) {
      if (await this.canResolveBranch(repoRoot, candidate)) {
        return candidate;
      }
    }

    return undefined;
  }

  private async buildNonStackState(
    cwd: string,
    catalog: GhStackCatalog | null
  ): Promise<StackState> {
    const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
    const currentBranch = await this.getCurrentBranch(repoRoot);
    const { trunk, isOverride } = await this.detectTrunkBranch(repoRoot, catalog);

    if (trunk && currentBranch === trunk) {
      return { kind: 'onTrunk', trunk, isTrunkOverride: isOverride };
    }

    if (!currentBranch) {
      const headSha = await this.resolveCommit(repoRoot, 'HEAD');
      const trunkSha = trunk
        ? ((await this.resolveCommit(repoRoot, `refs/heads/${trunk}`)) ??
          (await this.resolveCommit(repoRoot, `refs/remotes/origin/${trunk}`)))
        : undefined;
      if (trunk && headSha && trunkSha && headSha === trunkSha) {
        return { kind: 'onTrunk', trunk, isDetached: true, isTrunkOverride: isOverride };
      }
      return {
        kind: 'standaloneBranch',
        branchName: 'HEAD (detached)',
        trunk,
        isDetached: true,
        isTrunkOverride: isOverride,
      };
    }

    return {
      kind: 'standaloneBranch',
      branchName: currentBranch,
      trunk,
      isTrunkOverride: isOverride,
    };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serializationChain.then(fn, fn);
    this.serializationChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async fetchStackStateInternal(cwd: string, allowLockRetry: boolean): Promise<StackState> {
    const gitDirs = await this.getGitDirs(cwd);
    if (!gitDirs) {
      return { kind: 'notGitRepo' };
    }

    this.activeFetchCount += 1;
    try {
      const { stdout } = await execFileAsync('gh', ['stack', 'view', '--json'], {
        cwd,
        env: this.execEnv(),
        maxBuffer: 10 * 1024 * 1024,
      });

      const viewJson = JSON.parse(stdout) as GhStackViewJson;
      const { hash, catalog } = await this.readCatalogFile(gitDirs.commonDir);
      this.lastCatalogHashes.set(gitDirs.commonDir, hash);

      if (viewJson.currentBranch === viewJson.trunk || !viewJson.branches.some((b) => b.isCurrent)) {
        if (this.trunkBranchOverride) {
          return this.buildNonStackState(cwd, catalog);
        }
        return { kind: 'onTrunk', trunk: viewJson.trunk };
      }

      const matched = catalog ? matchCatalogStack(catalog, viewJson) : undefined;

      return {
        kind: 'active',
        stackNumber: matched?.number,
        stackId: matched?.id,
        repository: catalog?.repository,
        trunk: viewJson.trunk,
        currentBranch: viewJson.currentBranch,
        branches: viewJson.branches,
      };
    } catch (err: unknown) {
      const { hash, catalog } = await this.readCatalogFile(gitDirs.commonDir);
      this.lastCatalogHashes.set(gitDirs.commonDir, hash);

      const errRecord = asErrorRecord(err);
      const code = errRecord?.code;
      const stderr = typeof errRecord?.stderr === 'string' ? errRecord.stderr : '';
      const rawMessage = extractErrorMessage(err);

      if (code === 'ENOENT') {
        return {
          kind: 'error',
          message:
            'GitHub CLI (`gh`) was not found in PATH. Install `gh` and the `gh-stack` extension (`gh extension install github/gh-stack`).',
        };
      }

      if (/unknown command\s+"stack"/i.test(stderr) || /unknown command\s+"stack"/i.test(rawMessage)) {
        return {
          kind: 'error',
          message:
            '`gh stack` extension is not installed. Run `gh extension install github/gh-stack`.',
          exitCode: typeof code === 'number' ? code : undefined,
        };
      }

      if (code === 2) {
        if (/not a git repository/i.test(stderr) || /not a git repository/i.test(rawMessage)) {
          return { kind: 'notGitRepo' };
        }
        return this.buildNonStackState(cwd, catalog);
      }

      if (code === 6) {
        const repoRoot = (await this.getRepoTopLevel(cwd)) ?? cwd;
        const currentBranch = await this.getCurrentBranch(repoRoot);
        const { trunk, isOverride } = await this.detectTrunkBranch(repoRoot, catalog);
        if (trunk && currentBranch === trunk) {
          return { kind: 'onTrunk', trunk, isTrunkOverride: isOverride };
        }
        const matchingStackNumbers =
          catalog && currentBranch
            ? catalog.stacks
                .filter((s) => s.branches.some((b) => b.branch === currentBranch))
                .map((s) => s.number)
            : [];
        return {
          kind: 'ambiguous',
          currentBranch,
          matchingStackNumbers,
          message: cleanCliMessage(rawMessage),
        };
      }

      if (code === 8 && allowLockRetry) {
        await delay(LOCK_RETRY_DELAY_MS);
        return this.fetchStackStateInternal(cwd, false);
      }

      if (
        code === 9 ||
        (code === 1 && /remote|github|origin|stacked|repository|not enabled/i.test(`${stderr} ${rawMessage}`))
      ) {
        return this.buildNonStackState(cwd, catalog);
      }

      return {
        kind: 'error',
        message: cleanCliMessage(rawMessage),
        exitCode: typeof code === 'number' ? code : undefined,
      };
    } finally {
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
    }
  }

  private async readCatalogFile(
    commonDir: string
  ): Promise<{ hash: string; catalog: GhStackCatalog | null }> {
    const catalogPath = path.join(commonDir, 'gh-stack');
    try {
      const content = await fs.promises.readFile(catalogPath);
      const hash = createHash('sha256').update(content).digest('hex');
      try {
        const catalog = JSON.parse(content.toString('utf8')) as GhStackCatalog;
        return { hash, catalog };
      } catch {
        return { hash, catalog: null };
      }
    } catch {
      return { hash: MISSING_CATALOG_SENTINEL, catalog: null };
    }
  }
}

function matchCatalogStack(
  catalog: GhStackCatalog,
  viewJson: GhStackViewJson
): GhStackCatalogStack | undefined {
  if (!Array.isArray(catalog.stacks) || catalog.stacks.length === 0) {
    return undefined;
  }

  const trunkMatches = catalog.stacks.filter((s) => s.trunk?.branch === viewJson.trunk);
  const viewBranchNames = viewJson.branches.map((b) => b.name);

  const exactSequence = trunkMatches.find(
    (s) =>
      s.branches.length === viewBranchNames.length &&
      s.branches.every((b, idx) => b.branch === viewBranchNames[idx])
  );
  if (exactSequence) {
    return exactSequence;
  }

  const trunkCurrentMatches = trunkMatches.filter((s) =>
    s.branches.some((b) => b.branch === viewJson.currentBranch)
  );
  if (trunkCurrentMatches.length === 1) {
    return trunkCurrentMatches[0];
  }

  const anyCurrentMatches = catalog.stacks.filter((s) =>
    s.branches.some((b) => b.branch === viewJson.currentBranch)
  );
  if (anyCurrentMatches.length === 1) {
    return anyCurrentMatches[0];
  }

  return undefined;
}

function asErrorRecord(err: unknown): Record<string, unknown> | undefined {
  if (err && typeof err === 'object') {
    return err as Record<string, unknown>;
  }
  return undefined;
}

function extractErrorMessage(err: unknown): string {
  const record = asErrorRecord(err);
  if (record) {
    const stderr = typeof record.stderr === 'string' ? record.stderr.trim() : '';
    if (stderr) {
      return stderr;
    }
    const message = typeof record.message === 'string' ? record.message.trim() : '';
    if (message) {
      return message;
    }
  }
  return String(err);
}

function cleanCliMessage(message: string): string {
  return message.replace(/^[✗×]\s*/, '').trim();
}

function extractLastStatusLine(stdout: string, stderr: string, fallback: string): string {
  const combined = `${stdout}\n${stderr}`;
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.replace(/^[✓✔✗×!]\s*/, '').trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDiffNameStatusZ(stdout: string): StackDiffFile[] {
  if (!stdout) {
    return [];
  }

  const tokens = stdout.split('\0');
  const files: StackDiffFile[] = [];
  let i = 0;

  while (i < tokens.length) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }

    const status = toDiffFileStatus(statusToken[0]);
    if (status === 'R' || status === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        files.push({
          status,
          oldPath,
          path: newPath,
        });
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined) {
        files.push({
          status,
          path: filePath,
        });
      }
      i += 2;
    }
  }

  return files;
}

function parseDiffShortStat(text: string): DiffShortStat | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }

  const filesMatch = /(\d+)\s+files?\s+changed/.exec(trimmed);
  const insertionsMatch = /(\d+)\s+insertions?\(\+\)/.exec(trimmed);
  const deletionsMatch = /(\d+)\s+deletions?\(-\)/.exec(trimmed);

  if (!filesMatch && !insertionsMatch && !deletionsMatch) {
    return undefined;
  }

  return {
    filesChanged: filesMatch ? Number.parseInt(filesMatch[1], 10) : 0,
    insertions: insertionsMatch ? Number.parseInt(insertionsMatch[1], 10) : 0,
    deletions: deletionsMatch ? Number.parseInt(deletionsMatch[1], 10) : 0,
  };
}

function parseGitLogWithShortStat(stdout: string): StackCommit[] {
  if (!stdout) {
    return [];
  }

  const tokens = stdout.split('\0');
  const commits: StackCommit[] = [];
  for (let i = 1; i < tokens.length; i += 2) {
    const record = tokens[i];
    if (!record) {
      continue;
    }

    const parts = record.split('\x1f');
    const sha = parts[0]?.trim();
    if (!sha) {
      continue;
    }

    const parentSha = parts[1]?.trim().split(/\s+/).filter(Boolean)[0];
    const authorName = parts[2]?.trim() || 'Unknown';
    const authorRelativeDate = parts[3]?.trim() || '';
    const subject = parts[4]?.trim() || '';
    const body = parts.slice(5).join('\x1f').trim() || undefined;
    const shortStat = parseDiffShortStat(tokens[i + 1] ?? '');

    commits.push({
      sha,
      parentSha,
      subject,
      body,
      authorName,
      authorRelativeDate,
      shortStat,
    });
  }

  return commits;
}

function toDiffFileStatus(char: string): DiffFileStatus {
  switch (char) {
    case 'A':
    case 'M':
    case 'D':
    case 'R':
    case 'C':
    case 'T':
    case 'U':
      return char;
    default:
      return 'M';
  }
}

function execFileBuffer(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer: number }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        maxBuffer: options.maxBuffer,
        encoding: 'buffer',
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function execFileWithInput(
  file: string,
  args: string[],
  input: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        maxBuffer: options.maxBuffer,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      }
    );

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if the child exits early; execFile callback handles the error.
      });
      child.stdin.end(input, 'utf8');
    }
  });
}
