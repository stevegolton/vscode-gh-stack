import * as vscode from 'vscode';
import { GhStackService } from './ghStackService';
import { DiffFileStatus } from './types';

export const GH_STACK_GIT_SCHEME = 'gh-stack-git';
export const GH_STACK_FILE_SCHEME = 'gh-stack-file';

/**
 * Build a virtual document URI for a file at a specific git commit.
 */
export function buildGitDocUri(
  cwd: string,
  commit: string,
  repoRelativePath: string
): vscode.Uri {
  const normalizedPath = '/' + repoRelativePath.replace(/^\/+/, '');
  const query = new URLSearchParams({
    cwd,
    ref: commit,
    path: repoRelativePath,
  }).toString();

  return vscode.Uri.from({
    scheme: GH_STACK_GIT_SCHEME,
    path: normalizedPath,
    query,
  });
}

/**
 * Build a virtual resource URI for decorating changed file items in the TreeView.
 */
export function buildDecoratedFileUri(
  repoRelativePath: string,
  status: DiffFileStatus
): vscode.Uri {
  const normalizedPath = '/' + repoRelativePath.replace(/^\/+/, '');
  return vscode.Uri.from({
    scheme: GH_STACK_FILE_SCHEME,
    path: normalizedPath,
    query: `status=${status}`,
  });
}

export class GhStackGitContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly ghStackService: GhStackService) {}

  public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    const cwd = params.get('cwd') || '';
    const ref = params.get('ref') || '';
    const repoRelativePath = params.get('path') || '';

    if (!cwd || !ref || !repoRelativePath) {
      return '';
    }

    try {
      return await this.ghStackService.getFileContentAtCommit(cwd, ref, repoRelativePath);
    } catch {
      return '';
    }
  }
}

export class GhStackFileDecorationProvider implements vscode.FileDecorationProvider {
  public provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== GH_STACK_FILE_SCHEME) {
      return undefined;
    }

    const params = new URLSearchParams(uri.query);
    const status = params.get('status') as DiffFileStatus | null;
    if (!status) {
      return undefined;
    }

    switch (status) {
      case 'A':
        return new vscode.FileDecoration(
          'A',
          'Added',
          new vscode.ThemeColor('gitDecoration.addedResourceForeground')
        );
      case 'M':
        return new vscode.FileDecoration(
          'M',
          'Modified',
          new vscode.ThemeColor('gitDecoration.modifiedResourceForeground')
        );
      case 'D':
        return new vscode.FileDecoration(
          'D',
          'Deleted',
          new vscode.ThemeColor('gitDecoration.deletedResourceForeground')
        );
      case 'R':
        return new vscode.FileDecoration(
          'R',
          'Renamed',
          new vscode.ThemeColor('gitDecoration.renamedResourceForeground')
        );
      case 'C':
        return new vscode.FileDecoration(
          'C',
          'Copied',
          new vscode.ThemeColor('gitDecoration.addedResourceForeground')
        );
      case 'T':
        return new vscode.FileDecoration(
          'T',
          'Type Changed',
          new vscode.ThemeColor('gitDecoration.modifiedResourceForeground')
        );
      case 'U':
        return new vscode.FileDecoration(
          'U',
          'Unmerged',
          new vscode.ThemeColor('gitDecoration.conflictingResourceForeground')
        );
      default:
        return undefined;
    }
  }
}
