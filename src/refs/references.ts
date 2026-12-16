import { readFileSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import type { Config } from '../config.js';
import { filesOf } from '../index/build.js';
import { createImportResolver, topLevelName } from '../scope/imports.js';
import { loadWorkspace } from '../scope/workspace.js';
import type { Store } from '../store/store.js';
import type { Unit } from '../types.js';

export interface References {
  /** Ids of the units that use it, or the file when the use is outside any unit. */
  callers: string[];
  /** Test files that import it. */
  testedBy: string[];
}

const TESTS = ['**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts}', '**/__tests__/**/*.{ts,tsx,js,jsx,mts,cts}'];
const NOT_TESTS = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/.next/**'];

const escape = (name: string): string => name.replace(/[$.]/g, '\\$&');

const uses = (code: string, name: string): boolean =>
  new RegExp(`(?<![\\w$.])${escape(name)}(?![\\w$])`).test(code);

/**
 * Who imports a unit, read from the files as they are now. Matching is by import and name, so a use through a
 * variable or a re-export outside the repo is missed.
 */
export function referencesTo(config: Config, store: Store, unit: Unit): References {
  if (unit.origin !== 'source') return { callers: [], testedBy: [] };
  const resolver = createImportResolver(config.root, loadWorkspace(config.root, config.exclude));
  const name = topLevelName(unit.id);
  const callers = new Set<string>();
  const testedBy = new Set<string>();

  const addUses = (file: string, locals: readonly string[]): void => {
    const own = unit.fragment?.parentId ?? unit.id;
    const using = store.unitsOfFile(file).filter((u) => !u.fragment && u.id !== own && locals.some((l) => uses(u.code, l)));
    // A class is listed by the methods that use it when there are any.
    const precise = using.filter((u) => !using.some((other) => other.id.startsWith(`${u.id}.`)));
    for (const u of precise) if (!u.id.startsWith(`${own}.`)) callers.add(u.id);
    if (precise.length === 0 && file !== unit.file) callers.add(file);
  };

  addUses(unit.file, [name]);
  const tests = new Set(fg.sync(TESTS, { cwd: config.root, ignore: NOT_TESTS }));
  const texts = [...new Set([...filesOf(config), ...tests])]
    .filter((file) => file !== unit.file)
    .map((file) => ({ file, text: readFileSync(path.join(config.root, file), 'utf8') }));

  // Parsing every file takes seconds in a large repo, so only those that mention one of its names are read further.
  const names = new Set([name]);
  for (let before = 0; before !== names.size; ) {
    before = names.size;
    const renamed = new RegExp(`(?<![\\w$])(?:${[...names].map(escape).join('|')})\\s+as\\s+([\\w$]+)`, 'g');
    for (const { text } of texts) for (const [, alias] of text.matchAll(renamed)) if (alias !== undefined) names.add(alias);
  }
  // A default export can be imported under any name.
  const anyName = names.has('default') || resolver.resolve(unit, unit.file).importName === 'default';

  for (const { file, text } of texts) {
    if (!anyName && ![...names].some((n) => text.includes(n))) continue;
    const locals = resolver.localNames(file, text, { file: unit.file, local: name });
    if (locals.length === 0) continue;
    if (tests.has(file)) testedBy.add(file);
    else addUses(file, locals);
  }
  return { callers: [...callers].sort(), testedBy: [...testedBy].sort() };
}
