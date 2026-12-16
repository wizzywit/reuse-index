import { readFileSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { ts } from 'ts-morph';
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

/** Other names a file gives to things at its top level, e.g. `const a = b`, `const o = { b }` and `const { b } = ns`. */
function aliasesIn(file: string, code: string): { alias: string; target: string }[] {
  const dotted = (e: ts.Expression): string | undefined => {
    if (ts.isIdentifier(e)) return e.text;
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) return dotted(e.expression);
    const object = ts.isPropertyAccessExpression(e) ? dotted(e.expression) : undefined;
    return object !== undefined && ts.isPropertyAccessExpression(e) ? `${object}.${e.name.text}` : undefined;
  };
  const read = (alias: string, value: ts.Expression): { alias: string; target: string }[] => {
    const inner = ts.isAsExpression(value) || ts.isSatisfiesExpression(value) ? value.expression : value;
    if (ts.isObjectLiteralExpression(inner)) {
      return inner.properties.flatMap((p) => {
        if (ts.isShorthandPropertyAssignment(p)) return [{ alias: `${alias}.${p.name.text}`, target: p.name.text }];
        return ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) ? read(`${alias}.${p.name.text}`, p.initializer) : [];
      });
    }
    const target = dotted(inner);
    return target === undefined ? [] : [{ alias, target }];
  };
  return ts
    .createSourceFile(file, code, ts.ScriptTarget.Latest)
    .statements.filter((s) => ts.isVariableStatement(s))
    .flatMap((s) => [...s.declarationList.declarations])
    .flatMap((d) => {
      if (!d.initializer) return [];
      if (ts.isIdentifier(d.name)) return read(d.name.text, d.initializer);
      const object = ts.isObjectBindingPattern(d.name) ? dotted(d.initializer) : undefined;
      if (object === undefined || !ts.isObjectBindingPattern(d.name)) return [];
      return d.name.elements.flatMap((e) => {
        const key = e.propertyName ?? e.name;
        return ts.isIdentifier(e.name) && ts.isIdentifier(key) ? [{ alias: e.name.text, target: `${object}.${key.text}` }] : [];
      });
    });
}

/**
 * Who imports a unit, read from the files as they are now. Matching is by import and name, and follows other names
 * given at the top level of a file. A use through a function's result or a re-export outside the repo is missed.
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

  const tests = new Set(fg.sync(TESTS, { cwd: config.root, ignore: NOT_TESTS }));
  const texts = new Map([...new Set([unit.file, ...filesOf(config), ...tests])].map((file) => [file, readFileSync(path.join(config.root, file), 'utf8')]));

  /** What each file calls the unit. */
  const localsOf = new Map<string, Set<string>>();
  /** A name some file has for the unit at its top level. `member` is the rest of the path when that is an object. */
  const found: { file: string; local: string; member: string }[] = [];
  const addLocals = (file: string, code: string, locals: readonly string[]): void => {
    const known = localsOf.get(file) ?? new Set<string>();
    localsOf.set(file, known);
    const fresh = locals.filter((l) => !known.has(l));
    if (fresh.length === 0) return;
    for (const l of fresh) known.add(l);
    const aliases = aliasesIn(file, code).filter((a) => fresh.includes(a.target));
    for (const { alias } of aliases) {
      const [local = alias, ...rest] = alias.split('.');
      found.push({ file, local, member: rest.map((part) => `.${part}`).join('') });
    }
    addLocals(file, code, aliases.map((a) => a.alias));
  };
  found.push({ file: unit.file, local: name, member: '' });
  addLocals(unit.file, texts.get(unit.file) ?? '', [name]);

  for (const { file: declaredIn, local, member } of found) {
    // Parsing every file takes seconds in a large repo, so only those that mention one of its names are read further.
    const names = new Set([local]);
    for (let before = 0; before !== names.size; ) {
      before = names.size;
      const renamed = new RegExp(`(?<![\\w$])(?:${[...names].map(escape).join('|')})\\s+as\\s+([\\w$]+)`, 'g');
      for (const text of texts.values()) for (const [, alias] of text.matchAll(renamed)) if (alias !== undefined) names.add(alias);
    }
    // A default export can be imported under any name.
    const anyName = names.has('default') || resolver.resolve({ ...unit, id: `${declaredIn}#${local}`, file: declaredIn }, declaredIn).importName === 'default';
    for (const [file, text] of texts) {
      if (file === declaredIn || (!anyName && ![...names].some((n) => text.includes(n)))) continue;
      const locals = resolver.localNames(file, text, { file: declaredIn, local });
      if (locals.length > 0) addLocals(file, text, locals.map((l) => l + member));
    }
  }

  for (const [file, locals] of localsOf) {
    if (tests.has(file)) testedBy.add(file);
    else addUses(file, [...locals]);
  }
  return { callers: [...callers].sort(), testedBy: [...testedBy].sort() };
}
