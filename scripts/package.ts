import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const manifestSchema = z.looseObject({ files: z.array(z.string()) });
const lockSchema = z.looseObject({ packages: z.record(z.string(), z.looseObject({ dev: z.boolean().optional() })) });

const without = (value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/**
 * Puts together the folder that is published. It carries a lockfile, so users get the versions this was tested with;
 * Claude Code installs a plugin's packages only when there is one that matches package.json. npm installs everything
 * such a lockfile lists, so development packages are left out of both.
 */
export function writePackage(root: string, out: string): void {
  const read = (rel: string): unknown => JSON.parse(readFileSync(path.join(root, rel), 'utf8'));
  const manifest = manifestSchema.parse(read('package.json'));
  const lock = lockSchema.parse(read('package-lock.json'));

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const rel of manifest.files) {
    if (!existsSync(path.join(root, rel))) throw new Error(`${rel} is missing`);
    cpSync(path.join(root, rel), path.join(out, rel), { recursive: true, filter: (file) => !/\.(?:map|d\.ts)$/.test(file) });
  }
  const packages = Object.fromEntries(
    Object.entries(lock.packages)
      .filter(([, p]) => p.dev !== true)
      .map(([name, p]) => [name, without(p, ['devDependencies'])]),
  );
  const write = (rel: string, value: unknown): void => {
    writeFileSync(path.join(out, rel), `${JSON.stringify(value, null, 2)}\n`);
  };
  // Without `files`, because the folder holds just what ships and the list would leave the lockfile out.
  write('package.json', without(manifest, ['private', 'files', 'scripts', 'devDependencies']));
  write('npm-shrinkwrap.json', { ...lock, packages });
}

if (process.argv[1] !== undefined && path.basename(process.argv[1]) === 'package.ts') {
  writePackage(process.cwd(), path.join(process.cwd(), 'package'));
}
