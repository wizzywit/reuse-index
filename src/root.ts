import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

// Used by the hook script, which runs on every edit: Node built-ins only.

const ancestors = (dir: string): string[] => {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...ancestors(parent)];
};

/** The repo a folder belongs to: where the config file is, else the git root of a JavaScript project. */
export function findRoot(cwd: string): string | undefined {
  const dirs = ancestors(path.resolve(cwd));
  const configured = dirs.find((d) => existsSync(path.join(d, 'reuse-index.config.json')));
  if (configured !== undefined) return configured;
  const git = dirs.findIndex((d) => existsSync(path.join(d, '.git')));
  const inRepo = git < 0 ? dirs.slice(0, 1) : dirs.slice(0, git + 1);
  return inRepo.some((d) => existsSync(path.join(d, 'package.json'))) ? inRepo.at(-1) : undefined;
}

/** A path with its links resolved, also when the last parts do not exist yet. */
function canonical(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(canonical(parent), path.basename(file));
  }
}

/** Repo-relative path with forward slashes, or undefined for a file outside the repo. */
export function repoRelative(root: string, file: string): string | undefined {
  const rel = path.relative(canonical(path.resolve(root)), canonical(path.resolve(root, file))).split(path.sep).join('/');
  return rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? undefined : rel;
}
