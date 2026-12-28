export interface GhStackPr {
  number: number;
  url: string;
  state: 'OPEN' | 'MERGED' | 'QUEUED';
}

export interface GhStackBranch {
  name: string;
  head?: string;
  base: string;
  isCurrent: boolean;
  isMerged: boolean;
  isQueued: boolean;
  needsRebase: boolean;
  pr?: GhStackPr;
}

export interface GhStackViewJson {
  trunk: string;
  currentBranch: string;
  branches: GhStackBranch[];
}

export interface GhStackCatalogPullRequest {
  number: number;
  id?: string;
  url: string;
  merged?: boolean;
}

export interface GhStackCatalogBranch {
  branch: string;
  head: string;
  base: string;
  pullRequest?: GhStackCatalogPullRequest;
}

export interface GhStackCatalogStack {
  id: string;
  number: number;
  trunk: {
    branch: string;
    head: string;
  };
  branches: GhStackCatalogBranch[];
}

export interface GhStackCatalog {
  schemaVersion: number;
  repository?: string;
  stacks: GhStackCatalogStack[];
}

export interface GitDirs {
  gitDir: string;
  commonDir: string;
}

export type BranchOrder = 'topToBottom' | 'bottomToTop';

export type StatusBarMode = 'whenInStack' | 'always' | 'never';

export type DiffFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

export interface StackDiffFile {
  status: DiffFileStatus;
  path: string;
  oldPath?: string;
}

export interface DiffShortStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface StackCommit {
  sha: string;
  parentSha?: string;
  subject: string;
  body?: string;
  authorName: string;
  authorRelativeDate: string;
  shortStat?: DiffShortStat;
}

export interface CommitDiffResult {
  commit: StackCommit;
  repoRoot: string;
  files: StackDiffFile[];
  unavailableReason?: string;
}

export interface BranchDiffResult {
  branchName: string;
  prevLabel: string;
  repoRoot?: string;
  leftCommit?: string;
  rightCommit?: string;
  isWorkingTree: boolean;
  files: StackDiffFile[];
  commits?: StackCommit[];
  shortStat?: DiffShortStat;
  unavailableReason?: string;
}

export type StackState =
  | {
      kind: 'active';
      stackNumber?: number;
      stackId?: string;
      repository?: string;
      trunk: string;
      currentBranch: string;
      branches: GhStackBranch[];
    }
  | {
      kind: 'onTrunk';
      trunk: string;
      isDetached?: boolean;
      isTrunkOverride?: boolean;
    }
  | {
      kind: 'standaloneBranch';
      branchName: string;
      trunk?: string;
      isDetached?: boolean;
      isTrunkOverride?: boolean;
    }
  | {
      kind: 'ambiguous';
      currentBranch?: string;
      matchingStackNumbers: number[];
      message: string;
    }
  | {
      kind: 'notGitRepo';
    }
  | {
      kind: 'error';
      message: string;
      exitCode?: number;
    };
