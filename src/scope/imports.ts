import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ts } from 'ts-morph';
import { z } from 'zod';
import type { Unit } from '../types.js';
import type { PackageInfo, Workspace } from './workspace.js';

export interface ImportTarget {
  importPath: string;
  /** Name to import, `default` for a default export; null when no import can reach the unit. */
  importName: string | null;
  reachable: boolean;
}

export interface ImportResolver {
  /** How `fromFile` (repo-relative) imports the unit. Without it, same-package paths are relative to the repo root. */
  resolve(unit: Pick<Unit, 'id' | 'file' | 'pkg'>, fromFile?: string): ImportTarget;
}

/** Where an exported name is declared. `local` is the name inside that file. */
interface Origin {
  file: string;
  local: string;
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const ANY_EXTENSION = /(?:\.d)?\.[cm]?[jt]sx?$/;
const BUILD_DIR = /^(?:dist|build|lib|out|es|esm|cjs)(?:\/(?:es|esm|cjs|types))?\//;

type ExportsField = string | null | ExportsField[] | { [key: string]: ExportsField };
const exportsSchema: z.ZodType<ExportsField> = z.lazy(() =>
  z.union([z.string(), z.null(), z.array(exportsSchema), z.record(z.string(), exportsSchema)]),
);
const entrySchema = z.object({
  exports: exportsSchema.optional(),
  source: z.string().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
  module: z.string().optional(),
  main: z.string().optional(),
});

/** Every target path of a conditional export, in declaration order. */
function targetsOf(field: ExportsField): string[] {
  if (field === null) return [];
  if (typeof field === 'string') return [field];
  return (Array.isArray(field) ? field : Object.values(field)).flatMap(targetsOf);
}

function subpathsOf(field: ExportsField): [string, ExportsField][] {
  if (field !== null && typeof field === 'object' && !Array.isArray(field)) {
    const entries = Object.entries(field);
    if (entries.some(([key]) => key.startsWith('.'))) return entries;
  }
  return [['.', field]];
}

/** The text `*` stands for when `value` matches `pattern`, or null. */
function starMatch(pattern: string, value: string): string | null {
  const star = pattern.indexOf('*');
  if (star < 0) return null;
  const head = pattern.slice(0, star);
  const tail = pattern.slice(star + 1);
  if (value.length <= head.length + tail.length || !value.startsWith(head) || !value.endsWith(tail)) return null;
  return value.slice(head.length, value.length - tail.length);
}

/** Paths a published target may have in the source tree, e.g. `dist/a.js` → `src/a`, `a`, `dist/a`. */
function sourceStems(target: string): string[] {
  const stem = target.replace(/^\.\//, '').replace(ANY_EXTENSION, '');
  const inner = stem.replace(BUILD_DIR, '');
  return inner === stem ? [stem] : [`src/${inner}`, inner, stem];
}

export function createImportResolver(root: string, workspace: Workspace): ImportResolver {
  const isFile = (rel: string): boolean => {
    const abs = path.join(root, rel);
    return existsSync(abs) && statSync(abs).isFile();
  };

  const findSource = (stem: string): string | undefined =>
    [...SOURCE_EXTENSIONS.map((e) => stem + e), ...SOURCE_EXTENSIONS.map((e) => path.posix.join(stem, `index${e}`))].find(isFile);

  const resolveRelative = (fromFile: string, specifier: string): string | undefined => {
    if (!specifier.startsWith('.')) return undefined;
    const target = path.posix.join(path.posix.dirname(fromFile), specifier);
    if (ANY_EXTENSION.test(target) && isFile(target)) return target;
    return findSource(target) ?? findSource(target.replace(ANY_EXTENSION, ''));
  };

  const exportsByFile = new Map<string, Map<string, Origin>>();

  /** Exported name → declaration, following relative re-exports. Reads syntax only. */
  const exportsOf = (file: string): Map<string, Origin> => {
    const known = exportsByFile.get(file);
    if (known) return known;
    const result = new Map<string, Origin>();
    // Registered before it is filled, so a re-export cycle sees a partial map instead of recursing.
    exportsByFile.set(file, result);

    const source = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest);
    const imported = new Map<string, { specifier: string; name: string }>();
    for (const s of source.statements) {
      if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
      const specifier = s.moduleSpecifier.text;
      if (s.importClause?.name) imported.set(s.importClause.name.text, { specifier, name: 'default' });
      const bindings = s.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const e of bindings.elements) imported.set(e.name.text, { specifier, name: (e.propertyName ?? e.name).text });
      }
    }

    const follow = (specifier: string, name: string): Origin | undefined => {
      const target = resolveRelative(file, specifier);
      return target === undefined ? undefined : exportsOf(target).get(name);
    };
    const local = (name: string): Origin | undefined => {
      const binding = imported.get(name);
      return binding ? follow(binding.specifier, binding.name) : { file, local: name };
    };
    const add = (name: string, origin: Origin | undefined): void => {
      if (origin && !result.has(name)) result.set(name, origin);
    };

    const stars: string[] = [];
    for (const s of source.statements) {
      if (ts.isExportDeclaration(s)) {
        const specifier = s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : undefined;
        if (s.exportClause && ts.isNamedExports(s.exportClause)) {
          for (const e of s.exportClause.elements) {
            const name = (e.propertyName ?? e.name).text;
            add(e.name.text, specifier === undefined ? local(name) : follow(specifier, name));
          }
        } else if (!s.exportClause && specifier !== undefined) {
          stars.push(specifier);
        }
      } else if (ts.isExportAssignment(s)) {
        if (ts.isIdentifier(s.expression)) add('default', local(s.expression.text));
      } else if (ts.canHaveModifiers(s)) {
        const kinds = ts.getModifiers(s)?.map((m) => m.kind) ?? [];
        if (!kinds.includes(ts.SyntaxKind.ExportKeyword)) continue;
        if (ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            if (ts.isIdentifier(d.name)) add(d.name.text, { file, local: d.name.text });
          }
        } else if (
          ts.isFunctionDeclaration(s) ||
          ts.isClassDeclaration(s) ||
          ts.isInterfaceDeclaration(s) ||
          ts.isTypeAliasDeclaration(s) ||
          ts.isEnumDeclaration(s)
        ) {
          const name = s.name?.text ?? 'default';
          add(kinds.includes(ts.SyntaxKind.DefaultKeyword) ? 'default' : name, { file, local: name });
        }
      }
    }
    // Explicit exports win over `export *`, and `export *` never carries the default export.
    for (const specifier of stars) {
      const target = resolveRelative(file, specifier);
      if (target === undefined) continue;
      for (const [name, origin] of exportsOf(target)) if (name !== 'default') add(name, origin);
    }
    return result;
  };

  const exportedName = (entry: string, file: string, local: string): string | undefined =>
    [...exportsOf(entry)].find(([, o]) => o.file === file && o.local === local)?.[0];

  const entryFields = new Map<string, z.infer<typeof entrySchema>>();
  const fieldsOf = (pkg: PackageInfo): z.infer<typeof entrySchema> => {
    const known = entryFields.get(pkg.dir);
    if (known) return known;
    const parsed = entrySchema.safeParse(JSON.parse(readFileSync(path.join(root, pkg.dir, 'package.json'), 'utf8')));
    const fields = parsed.success ? parsed.data : {};
    entryFields.set(pkg.dir, fields);
    return fields;
  };

  const entryFile = (pkg: PackageInfo, targets: readonly string[]): string | undefined => {
    for (const stem of targets.flatMap(sourceStems)) {
      const found = findSource(path.posix.join(pkg.dir, stem));
      if (found !== undefined) return found;
    }
    return undefined;
  };

  const fromOtherPackage = (pkg: PackageInfo, file: string, local: string): ImportTarget => {
    const fields = fieldsOf(pkg);
    const inPackage = file.slice(pkg.dir === '' ? 0 : pkg.dir.length + 1).replace(ANY_EXTENSION, '');
    const at = (subpath: string, entry: string | undefined): ImportTarget | undefined => {
      const name = entry === undefined ? undefined : exportedName(entry, file, local);
      if (name === undefined) return undefined;
      return { importPath: path.posix.join(pkg.name, subpath), importName: name, reachable: true };
    };

    if (fields.exports === undefined) {
      const targets = [fields.source, fields.types, fields.typings, fields.module, fields.main, 'index', 'src/index'];
      const entry = entryFile(pkg, targets.filter((t) => t !== undefined));
      return at('.', entry) ?? at(inPackage, file) ?? { importPath: `${pkg.name}/${inPackage}`, importName: null, reachable: false };
    }

    const subpaths = subpathsOf(fields.exports);
    const blocked = (subpath: string): boolean =>
      subpaths.some(([key, field]) => field === null && (key === subpath || starMatch(key, subpath) !== null));
    for (const [key, field] of subpaths) {
      if (!key.includes('*')) {
        const found = at(key, entryFile(pkg, targetsOf(field)));
        if (found) return found;
        continue;
      }
      for (const stem of targetsOf(field).flatMap(sourceStems)) {
        const star = starMatch(stem, inPackage);
        if (star === null) continue;
        const subpath = key.replace('*', star);
        const found = blocked(subpath) ? undefined : at(subpath, file);
        if (found) return found;
      }
    }
    return { importPath: pkg.name, importName: null, reachable: false };
  };

  const nodeNextByDir = new Map<string, boolean>();
  /** True when the nearest tsconfig.json makes relative imports need a file extension. */
  const needsExtension = (dir: string): boolean => {
    const known = nodeNextByDir.get(dir);
    if (known !== undefined) return known;
    const config = path.join(root, dir, 'tsconfig.json');
    let result = false;
    if (existsSync(config)) {
      const host = { ...ts.sys, readDirectory: () => [] };
      const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(config, (f) => ts.sys.readFile(f)).config, host, path.dirname(config));
      const { module, moduleResolution } = options;
      result =
        moduleResolution === undefined
          ? module !== undefined && module >= ts.ModuleKind.Node16 && module <= ts.ModuleKind.NodeNext
          : moduleResolution === ts.ModuleResolutionKind.Node16 || moduleResolution === ts.ModuleResolutionKind.NodeNext;
    } else if (dir !== '.') {
      result = needsExtension(path.posix.dirname(dir));
    }
    nodeNextByDir.set(dir, result);
    return result;
  };

  const relativePath = (fromFile: string | undefined, file: string): string => {
    const dir = fromFile === undefined ? '.' : path.posix.dirname(fromFile);
    let rel = path.posix.relative(dir, file);
    if (!rel.startsWith('.')) rel = `./${rel}`;
    if (fromFile !== undefined && needsExtension(dir)) {
      return rel.replace(/\.([cm]?)[jt]sx?$/, '.$1js');
    }
    return rel.replace(ANY_EXTENSION, '').replace(/\/index$/, '');
  };

  return {
    resolve(unit, fromFile) {
      const local = unit.id.slice(unit.id.indexOf('#') + 1).split(/[.>]/)[0] ?? '';
      const pkg = workspace.packageOf(unit.file);
      const samePackage = fromFile === undefined ? pkg.dir === '' : workspace.packageOf(fromFile).name === pkg.name;
      if (samePackage) {
        const importName = isFile(unit.file) ? (exportedName(unit.file, unit.file, local) ?? null) : null;
        return { importPath: relativePath(fromFile, unit.file), importName, reachable: importName !== null };
      }
      if (!isFile(unit.file)) return { importPath: pkg.name, importName: null, reachable: false };
      return fromOtherPackage(pkg, unit.file, local);
    },
  };
}
