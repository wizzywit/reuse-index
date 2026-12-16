import { readFileSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { z } from 'zod';

export const ROOT_PACKAGE = '<root>';

export interface PackageInfo {
  name: string;
  /** Repo-relative directory, '' for the repo root. */
  dir: string;
  deps: ReadonlySet<string>;
}

export interface Workspace {
  packages: readonly PackageInfo[];
  /** The deepest package whose directory contains the file. */
  packageOf(file: string): PackageInfo;
  /** True for the file's own package and packages it declares as a dependency. */
  canImport(fromFile: string, targetPkg: string): boolean;
  importPathOf(file: string): string;
}

const depMap = z.record(z.string(), z.string()).optional();
const packageJson = z.object({
  name: z.string().optional(),
  dependencies: depMap,
  devDependencies: depMap,
  peerDependencies: depMap,
});

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function readPackage(root: string, rel: string): PackageInfo {
  const json = packageJson.parse(JSON.parse(readFileSync(path.join(root, rel), 'utf8')));
  const deps = new Set([
    ...Object.keys(json.dependencies ?? {}),
    ...Object.keys(json.devDependencies ?? {}),
    ...Object.keys(json.peerDependencies ?? {}),
  ]);
  const dir = toPosix(path.dirname(rel));
  return { name: json.name ?? ROOT_PACKAGE, dir: dir === '.' ? '' : dir, deps };
}

function contains(dir: string, file: string): boolean {
  return dir === '' || file === dir || file.startsWith(`${dir}/`);
}

export function loadWorkspace(root: string): Workspace {
  const files = fg.sync('**/package.json', { cwd: root, ignore: ['**/node_modules/**'], dot: false });
  const packages = files.map((rel) => readPackage(root, rel)).sort((a, b) => b.dir.length - a.dir.length);
  const fallback: PackageInfo = { name: ROOT_PACKAGE, dir: '', deps: new Set() };
  const rootPackage = packages.find((p) => p.dir === '') ?? fallback;

  const packageOf = (file: string): PackageInfo => packages.find((p) => contains(p.dir, file)) ?? fallback;

  return {
    packages,
    packageOf,
    canImport(fromFile, targetPkg) {
      const from = packageOf(fromFile);
      return from.name === targetPkg || from.deps.has(targetPkg);
    },
    importPathOf(file) {
      const pkg = packageOf(file);
      const withoutExt = file.replace(/\.(?:[cm]?[jt]sx?)$/, '');
      if (pkg === rootPackage || pkg.dir === '') return withoutExt;
      return `${pkg.name}/${withoutExt.slice(pkg.dir.length + 1)}`;
    },
  };
}
