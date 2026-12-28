import * as path from 'path';
import { StackDiffFile } from './types';

export interface CompactedDiffDirNode {
  displayName: string;
  fullPath: string;
  dirs: CompactedDiffDirNode[];
  files: StackDiffFile[];
}

export interface CompactedDiffTree {
  dirs: CompactedDiffDirNode[];
  files: StackDiffFile[];
}

interface MutableDirNode {
  displayName: string;
  fullPath: string;
  dirs: Map<string, MutableDirNode>;
  files: StackDiffFile[];
}

/**
 * Build a compacted directory tree from flat repo-relative diff file paths,
 * collapsing single-child directory chains that have no intermediate changed files.
 */
export function buildCompactedDiffTree(files: StackDiffFile[]): CompactedDiffTree {
  const root: MutableDirNode = {
    displayName: '',
    fullPath: '',
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const segments = file.path.split('/').filter(Boolean);
    if (segments.length <= 1) {
      root.files.push(file);
      continue;
    }

    let current = root;
    const dirSegments = segments.slice(0, -1);
    for (let i = 0; i < dirSegments.length; i += 1) {
      const seg = dirSegments[i];
      let child = current.dirs.get(seg);
      if (!child) {
        child = {
          displayName: seg,
          fullPath: dirSegments.slice(0, i + 1).join('/'),
          dirs: new Map(),
          files: [],
        };
        current.dirs.set(seg, child);
      }
      current = child;
    }

    current.files.push(file);
  }

  const finalized = finalizeDirNode(root, true);
  return {
    dirs: finalized.dirs,
    files: finalized.files,
  };
}

function finalizeDirNode(node: MutableDirNode, isRoot: boolean): CompactedDiffDirNode {
  if (!isRoot) {
    while (node.files.length === 0 && node.dirs.size === 1) {
      const onlyChild = node.dirs.values().next().value as MutableDirNode;
      node.displayName = `${node.displayName}/${onlyChild.displayName}`;
      node.fullPath = onlyChild.fullPath;
      node.dirs = onlyChild.dirs;
      node.files = onlyChild.files;
    }
  }

  const dirs = Array.from(node.dirs.values())
    .map((child) => finalizeDirNode(child, false))
    .sort((a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
    );

  const files = [...node.files].sort((a, b) =>
    path.posix
      .basename(a.path)
      .localeCompare(path.posix.basename(b.path), undefined, { sensitivity: 'base' })
  );

  return {
    displayName: node.displayName,
    fullPath: node.fullPath,
    dirs,
    files,
  };
}
