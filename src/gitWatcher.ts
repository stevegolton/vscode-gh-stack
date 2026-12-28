import * as fs from 'fs';
import * as vscode from 'vscode';
import { GhStackService } from './ghStackService';

const DEBOUNCE_MS = 300;
const WORKING_TREE_DEBOUNCE_MS = 200;

interface GitRepositoryLike {
  rootUri: vscode.Uri;
  state: {
    HEAD?: {
      name?: string;
      commit?: string;
    };
    onDidChange: vscode.Event<void>;
  };
}

interface GitApiLike {
  repositories: GitRepositoryLike[];
  onDidOpenRepository: vscode.Event<GitRepositoryLike>;
  onDidCloseRepository: vscode.Event<GitRepositoryLike>;
}

interface GitExtensionExportsLike {
  getAPI(version: number): GitApiLike;
}

export class GitWatcher implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  public readonly onDidChange: vscode.Event<void> = this._onDidChange.event;

  private readonly _onDidChangeWorkingTree = new vscode.EventEmitter<void>();
  public readonly onDidChangeWorkingTree: vscode.Event<void> =
    this._onDidChangeWorkingTree.event;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly lastHeadByRepo = new Map<GitRepositoryLike, string>();
  private fsWatchers: fs.FSWatcher[] = [];
  private repoStateDisposables: vscode.Disposable[] = [];
  private debounceTimer: NodeJS.Timeout | undefined;
  private workingTreeDebounceTimer: NodeJS.Timeout | undefined;
  private watchedWorkspaceRoot: string | undefined;
  private watchedGitDir: string | undefined;
  private watchedCommonDir: string | undefined;
  private disposed = false;

  constructor(private readonly ghStackService: GhStackService) {
    this.disposables.push(
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          this.scheduleChange();
        }
      }),
      vscode.workspace.onDidSaveTextDocument(() => {
        this.scheduleWorkingTreeChange();
      }),
      vscode.workspace.onDidCreateFiles(() => {
        this.scheduleWorkingTreeChange();
      }),
      vscode.workspace.onDidDeleteFiles(() => {
        this.scheduleWorkingTreeChange();
      }),
      vscode.workspace.onDidRenameFiles(() => {
        this.scheduleWorkingTreeChange();
      })
    );

    void this.hookGitExtension();
  }

  /**
   * Ensure directory watchers match the current workspace's resolved git directories.
   */
  public async updateWorkspace(workspaceRoot: string | undefined): Promise<void> {
    if (this.disposed) {
      return;
    }

    if (!workspaceRoot) {
      this.watchedWorkspaceRoot = undefined;
      this.watchedGitDir = undefined;
      this.watchedCommonDir = undefined;
      this.clearFsWatchers();
      return;
    }

    const gitDirs = await this.ghStackService.getGitDirs(workspaceRoot);
    if (this.disposed) {
      return;
    }

    if (!gitDirs) {
      this.watchedWorkspaceRoot = workspaceRoot;
      this.watchedGitDir = undefined;
      this.watchedCommonDir = undefined;
      this.clearFsWatchers();
      return;
    }

    if (
      this.watchedWorkspaceRoot === workspaceRoot &&
      this.watchedGitDir === gitDirs.gitDir &&
      this.watchedCommonDir === gitDirs.commonDir &&
      this.fsWatchers.length > 0
    ) {
      return;
    }

    this.watchedWorkspaceRoot = workspaceRoot;
    this.watchedGitDir = gitDirs.gitDir;
    this.watchedCommonDir = gitDirs.commonDir;
    this.clearFsWatchers();

    this.watchDirectory(gitDirs.gitDir, (filename) => {
      if (filename === 'HEAD') {
        this.scheduleChange();
      }
    });

    this.watchDirectory(gitDirs.commonDir, (filename) => {
      if (filename === 'packed-refs') {
        this.scheduleChange();
        return;
      }

      if (filename === 'gh-stack') {
        void this.ghStackService.hasCatalogChangedExternally(gitDirs.commonDir).then((changed) => {
          if (changed && !this.disposed) {
            this.scheduleChange();
          }
        });
      }
    });
  }

  public dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.workingTreeDebounceTimer) {
      clearTimeout(this.workingTreeDebounceTimer);
      this.workingTreeDebounceTimer = undefined;
    }
    this.clearFsWatchers();
    for (const d of this.repoStateDisposables) {
      d.dispose();
    }
    this.repoStateDisposables = [];
    this.lastHeadByRepo.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
    this._onDidChange.dispose();
    this._onDidChangeWorkingTree.dispose();
  }

  private watchDirectory(dirPath: string, onEvent: (filename: string) => void): void {
    try {
      const watcher = fs.watch(dirPath, (_eventType, filename) => {
        if (this.disposed || !filename) {
          return;
        }
        onEvent(filename.toString());
      });
      watcher.on('error', () => {
        // Ignore transient watcher errors on directory removal/rename.
      });
      this.fsWatchers.push(watcher);
    } catch {
      // Directory may not exist or watching may not be supported; git extension & focus events still work.
    }
  }

  private clearFsWatchers(): void {
    for (const watcher of this.fsWatchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.fsWatchers = [];
  }

  private scheduleChange(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.disposed) {
        this._onDidChange.fire();
      }
    }, DEBOUNCE_MS);
  }

  private scheduleWorkingTreeChange(): void {
    if (this.disposed) {
      return;
    }
    if (this.workingTreeDebounceTimer) {
      clearTimeout(this.workingTreeDebounceTimer);
    }
    this.workingTreeDebounceTimer = setTimeout(() => {
      this.workingTreeDebounceTimer = undefined;
      if (!this.disposed) {
        this._onDidChangeWorkingTree.fire();
      }
    }, WORKING_TREE_DEBOUNCE_MS);
  }

  private async hookGitExtension(): Promise<void> {
    try {
      const gitExt = vscode.extensions.getExtension<GitExtensionExportsLike>('vscode.git');
      if (!gitExt) {
        return;
      }

      const exports = gitExt.isActive ? gitExt.exports : await gitExt.activate();
      if (this.disposed || !exports || typeof exports.getAPI !== 'function') {
        return;
      }

      const api = exports.getAPI(1);
      const getHeadKey = (repo: GitRepositoryLike): string =>
        `${repo.state.HEAD?.name ?? ''}:${repo.state.HEAD?.commit ?? ''}`;

      const bindRepos = (): void => {
        for (const d of this.repoStateDisposables) {
          d.dispose();
        }
        this.lastHeadByRepo.clear();
        this.repoStateDisposables = api.repositories.map((repo) => {
          this.lastHeadByRepo.set(repo, getHeadKey(repo));
          return repo.state.onDidChange(() => {
            const prevHead = this.lastHeadByRepo.get(repo);
            const nextHead = getHeadKey(repo);
            this.lastHeadByRepo.set(repo, nextHead);
            if (prevHead !== nextHead) {
              this.scheduleChange();
            } else {
              this.scheduleWorkingTreeChange();
            }
          });
        });
      };

      bindRepos();
      this.disposables.push(
        api.onDidOpenRepository(() => {
          bindRepos();
          this.scheduleChange();
        }),
        api.onDidCloseRepository(() => {
          bindRepos();
          this.scheduleChange();
        })
      );
    } catch {
      // Built-in git extension is optional; fs watchers and window focus still trigger updates.
    }
  }
}
