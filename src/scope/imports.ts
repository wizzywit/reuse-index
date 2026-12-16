import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { ts } from 'ts-morph';
import type { z } from 'zod';
import type { Unit } from '../types.js';
import { entrySchema, subpathsOf, targetsOf, type ExportsField } from './exports-field.js';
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
  /** The names a file uses for a declaration it imports, e.g. `slug` or `strings.slugify`. */
  localNames(file: string, code: string, declaration: Origin): string[];
}

/** What a file exports. `complete` is false when a re-export could not be followed, so names may be missing. */
interface FileExports {
  names: Map<string, Origin>;
  complete: boolean;
}

/** Where an exported name is declared. `local` is the name inside that file. */
export interface Origin {
  file: string;
  local: string;
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const DEFAULT_OPTIONS: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
const ANY_EXTENSION = /(?:\.d)?\.[cm]?[jt]sx?$/;
const BUILD_DIR = /^(?:dist|build|lib|out|es|esm|cjs)(?:\/(?:es|esm|cjs|types))?\//;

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

/** The module `require('…')` names, or undefined for any other expression. */
function requiredModule(e: ts.Expression | undefined): string | undefined {
  if (!e || !ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || e.expression.text !== 'require') return undefined;
  const [first] = e.arguments;
  return first && ts.isStringLiteral(first) ? first.text : undefined;
}

/** Local name → what it is imported as; `*` for a whole module. Covers `import` and `const … = require(…)`. */
export function importsIn(source: ts.SourceFile): Map<string, { specifier: string; name: string }> {
  const imported = new Map<string, { specifier: string; name: string }>();
  for (const s of source.statements) {
    if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)) {
      const specifier = s.moduleSpecifier.text;
      if (s.importClause?.name) imported.set(s.importClause.name.text, { specifier, name: 'default' });
      const bindings = s.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) imported.set(bindings.name.text, { specifier, name: '*' });
      if (bindings && ts.isNamedImports(bindings)) {
        for (const e of bindings.elements) imported.set(e.name.text, { specifier, name: (e.propertyName ?? e.name).text });
      }
    } else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        const specifier = requiredModule(d.initializer);
        if (specifier === undefined) continue;
        if (ts.isIdentifier(d.name)) {
          imported.set(d.name.text, { specifier, name: 'default' });
          continue;
        }
        for (const e of d.name.elements) {
          if (!ts.isBindingElement(e) || !ts.isIdentifier(e.name)) continue;
          const name = e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName.text : e.name.text;
          imported.set(e.name.text, { specifier, name });
        }
      }
    }
  }
  return imported;
}

/** The name assigned by `exports.name =` or `module.exports.name =`, `default` for `module.exports =`. */
function commonJsTarget(e: ts.Expression): string | undefined {
  const text = e.getText();
  if (text === 'module.exports') return 'default';
  return /^(?:module\.)?exports\.([\w$]+)$/.exec(text)?.[1];
}

const mainsOf = (f: z.infer<typeof entrySchema>): string[] =>
  [f.source, f.types, f.typings, f.module, f.main, 'index', 'src/index'].filter((t) => t !== undefined);

/** Name of the top-level declaration a unit id points into. */
export const topLevelName = (id: string): string => id.slice(id.indexOf('#') + 1).split(/[.>]/)[0] ?? '';

export function createImportResolver(root: string, workspace: Workspace): ImportResolver {
  const isFile = (rel: string): boolean => {
    const abs = path.join(root, rel);
    return existsSync(abs) && statSync(abs).isFile();
  };

  const findSource = (stem: string): string | undefined =>
    [...SOURCE_EXTENSIONS.map((e) => stem + e), ...SOURCE_EXTENSIONS.map((e) => path.posix.join(stem, `index${e}`))].find(isFile);

  const realRoot = existsSync(root) ? realpathSync(root) : root;
  const optionsByDir = new Map<string, ts.CompilerOptions>();
  /** Compiler options of the nearest tsconfig.json or jsconfig.json. */
  const optionsFor = (dir: string): ts.CompilerOptions => {
    const known = optionsByDir.get(dir);
    if (known) return known;
    const config = ['tsconfig.json', 'jsconfig.json'].map((f) => path.join(root, dir, f)).find((f) => existsSync(f));
    let result = DEFAULT_OPTIONS;
    if (config !== undefined) {
      const host = { ...ts.sys, readDirectory: () => [] };
      const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(config, (f) => ts.sys.readFile(f)).config, host, path.dirname(config), undefined, config);
      result = options.module === undefined && options.moduleResolution === undefined ? { ...options, ...DEFAULT_OPTIONS } : options;
    } else if (dir !== '.') {
      result = optionsFor(path.posix.dirname(dir));
    }
    optionsByDir.set(dir, result);
    return result;
  };

  /** A path alias or package name, as TypeScript resolves it. Null when it lies outside the repo's source. */
  const resolveBare = (fromFile: string, specifier: string): string | null | undefined => {
    const options = optionsFor(path.posix.dirname(fromFile));
    const found = ts.resolveModuleName(specifier, path.join(realRoot, fromFile), options, ts.sys).resolvedModule?.resolvedFileName;
    if (found === undefined) return undefined;
    const rel = path.relative(realRoot, realpathSync(found)).split(path.sep).join('/');
    return rel.startsWith('..') || rel.includes('node_modules/') ? null : rel;
  };

  /** A workspace package by name, read from its source even when it is not linked or built. */
  const resolveWorkspace = (specifier: string): string | undefined => {
    const pkg = workspace.packages.find((p) => p.name === specifier || specifier.startsWith(`${p.name}/`));
    if (!pkg) return undefined;
    const subpath = specifier.slice(pkg.name.length + 1);
    const { exports } = fieldsOf(pkg);
    const declared = exports === undefined ? undefined : subpathsOf(exports).find(([key]) => key === (subpath === '' ? '.' : `./${subpath}`));
    if (declared) return entryFile(pkg, targetsOf(declared[1]));
    if (subpath === '') return entryFile(pkg, mainsOf(fieldsOf(pkg)));
    return findSource(path.posix.join(pkg.dir, subpath.replace(ANY_EXTENSION, '')));
  };

  const resolveSpecifier = (fromFile: string, specifier: string): string | null | undefined => {
    if (!specifier.startsWith('.')) return resolveWorkspace(specifier) ?? resolveBare(fromFile, specifier);
    const target = path.posix.join(path.posix.dirname(fromFile), specifier);
    if (ANY_EXTENSION.test(target) && isFile(target)) return target;
    return findSource(target) ?? findSource(target.replace(ANY_EXTENSION, ''));
  };

  const exportsByFile = new Map<string, FileExports>();

  /** Follows ES and CommonJS re-exports. Reads syntax only. */
  const exportsOf = (file: string): FileExports => {
    const known = exportsByFile.get(file);
    if (known) return known;
    const result: FileExports = { names: new Map(), complete: true };
    // Registered before it is filled, so a re-export cycle sees a partial map instead of recursing.
    exportsByFile.set(file, result);

    const source = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const imported = importsIn(source);

    /** The exports behind a specifier; undefined, and noted as incomplete, when it cannot be followed. */
    const open = (specifier: string): FileExports | undefined => {
      const target = resolveSpecifier(file, specifier);
      if (target === null) return undefined;
      if (target === undefined) {
        result.complete = false;
        return undefined;
      }
      const found = exportsOf(target);
      if (!found.complete) result.complete = false;
      return found;
    };
    const follow = (specifier: string, name: string): Origin | undefined => open(specifier)?.names.get(name);
    const local = (name: string): Origin | undefined => {
      const binding = imported.get(name);
      return binding ? follow(binding.specifier, binding.name) : { file, local: name };
    };
    const add = (name: string, origin: Origin | undefined): void => {
      if (origin && !result.names.has(name)) result.names.set(name, origin);
    };

    // Explicit exports win over `export *`, so these are read last.
    const stars: { specifier: string; withDefault: boolean }[] = [];

    const addCommonJs = (name: string, value: ts.Expression): void => {
      const required = requiredModule(value);
      if (name === 'default' && required !== undefined) {
        stars.push({ specifier: required, withDefault: true });
      } else if (name === 'default' && ts.isObjectLiteralExpression(value)) {
        for (const p of value.properties) {
          if (ts.isShorthandPropertyAssignment(p)) add(p.name.text, local(p.name.text));
          else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
            add(p.name.text, local(ts.isIdentifier(p.initializer) ? p.initializer.text : p.name.text));
          } else if (ts.isSpreadAssignment(p)) {
            const specifier = requiredModule(p.expression);
            if (specifier === undefined) result.complete = false;
            else stars.push({ specifier, withDefault: false });
          }
        }
      } else if (ts.isIdentifier(value)) {
        add(name, local(value.text));
      } else {
        add(name, { file, local: name });
        if (ts.isCallExpression(value)) result.complete = false;
      }
    };

    for (const s of source.statements) {
      if (ts.isExportDeclaration(s)) {
        const specifier = s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : undefined;
        if (s.exportClause && ts.isNamedExports(s.exportClause)) {
          for (const e of s.exportClause.elements) {
            const name = (e.propertyName ?? e.name).text;
            add(e.name.text, specifier === undefined ? local(name) : follow(specifier, name));
          }
        } else if (!s.exportClause && specifier !== undefined) {
          stars.push({ specifier, withDefault: false });
        }
      } else if (ts.isExportAssignment(s)) {
        if (ts.isIdentifier(s.expression)) add('default', local(s.expression.text));
      } else if (ts.isExpressionStatement(s)) {
        const e = s.expression;
        if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
        const name = commonJsTarget(e.left);
        if (name !== undefined) addCommonJs(name, e.right);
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
    for (const { specifier, withDefault } of stars) {
      for (const [name, origin] of open(specifier)?.names ?? []) if (withDefault || name !== 'default') add(name, origin);
    }
    return result;
  };

  /** The name a file exports its own declaration under. */
  const ownName = (file: string, local: string): string | undefined => {
    const { names, complete } = exportsOf(file);
    for (const [name, origin] of names) if (origin.file === file && origin.local === local) return name;
    return complete ? undefined : local;
  };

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

  interface PublicApi {
    /** `file#local` → how to import it, for every entry point without a pattern. */
    targets: Map<string, ImportTarget>;
    patterns: [string, ExportsField][];
    isBlocked(subpath: string): boolean;
    /** An entry point with a re-export that could not be followed. */
    incomplete: string | undefined;
    /** Without an `exports` field every file of the package can be imported. */
    allowsDeepImports: boolean;
  }
  const apiByPackage = new Map<string, PublicApi>();
  const publicApi = (pkg: PackageInfo): PublicApi => {
    const known = apiByPackage.get(pkg.dir);
    if (known) return known;
    const fields = fieldsOf(pkg);
    const subpaths: [string, ExportsField][] = fields.exports === undefined ? [['.', mainsOf(fields)]] : subpathsOf(fields.exports);
    const api: PublicApi = {
      targets: new Map(),
      patterns: subpaths.filter(([key]) => key.includes('*')),
      isBlocked: (subpath) => subpaths.some(([key, field]) => field === null && (key === subpath || starMatch(key, subpath) !== null)),
      incomplete: undefined,
      allowsDeepImports: fields.exports === undefined,
    };
    for (const [key, field] of subpaths) {
      const entry = key.includes('*') ? undefined : entryFile(pkg, targetsOf(field));
      if (entry === undefined) continue;
      const importPath = path.posix.join(pkg.name, key);
      const { names, complete } = exportsOf(entry);
      for (const [importName, o] of names) {
        const id = `${o.file}#${o.local}`;
        if (!api.targets.has(id)) api.targets.set(id, { importPath, importName, reachable: true });
      }
      if (!complete) api.incomplete ??= importPath;
    }
    apiByPackage.set(pkg.dir, api);
    return api;
  };

  const fromOtherPackage = (pkg: PackageInfo, file: string, local: string): ImportTarget => {
    const api = publicApi(pkg);
    const found = api.targets.get(`${file}#${local}`);
    if (found) return found;

    const name = ownName(file, local);
    const inPackage = file.slice(pkg.dir === '' ? 0 : pkg.dir.length + 1);
    const stem = inPackage.replace(ANY_EXTENSION, '');
    if (api.allowsDeepImports) return { importPath: `${pkg.name}/${stem}`, importName: name ?? null, reachable: name !== undefined };
    if (name === undefined) return { importPath: pkg.name, importName: null, reachable: false };

    for (const [key, field] of api.patterns) {
      for (const target of targetsOf(field)) {
        // A target such as `./dist/*` leaves the extension to the importer.
        const open = target.endsWith('*');
        const extension = !open ? '' : BUILD_DIR.test(target.replace(/^\.\//, '')) ? '.js' : path.posix.extname(inPackage);
        const star = sourceStems(target).map((s) => starMatch(s, stem)).find((m) => m !== null);
        if (star === undefined) continue;
        const subpath = key.replace('*', star + extension);
        if (!api.isBlocked(subpath)) return { importPath: path.posix.join(pkg.name, subpath), importName: name, reachable: true };
      }
    }
    // Better to suggest an import that may need a fix than to call exported code private.
    if (api.incomplete !== undefined) return { importPath: api.incomplete, importName: name, reachable: true };
    return { importPath: pkg.name, importName: null, reachable: false };
  };

  /** True when relative imports in this directory need a file extension. */
  const needsExtension = (dir: string): boolean => {
    const { module, moduleResolution } = optionsFor(dir);
    if (moduleResolution !== undefined) {
      return moduleResolution === ts.ModuleResolutionKind.Node16 || moduleResolution === ts.ModuleResolutionKind.NodeNext;
    }
    return module !== undefined && module >= ts.ModuleKind.Node16 && module <= ts.ModuleKind.NodeNext;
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
    localNames(file, code, declaration) {
      const isIt = (o: Origin | undefined): boolean => o?.file === declaration.file && o.local === declaration.local;
      const found: string[] = [];
      for (const [local, { specifier, name }] of importsIn(ts.createSourceFile(file, code, ts.ScriptTarget.Latest))) {
        const target = resolveSpecifier(file, specifier);
        if (typeof target !== 'string') continue;
        const { names } = exportsOf(target);
        if (isIt(names.get(name))) found.push(local);
        // `import * as x`, or `const x = require(…)` of a module that exports an object.
        else for (const [exported, origin] of names) if (isIt(origin)) found.push(...(name === '*' || name === 'default' ? [`${local}.${exported}`] : []));
      }
      return found;
    },

    resolve(unit, fromFile) {
      const local = topLevelName(unit.id);
      const pkg = workspace.packageOf(unit.file);
      const samePackage = fromFile === undefined ? pkg.dir === '' : workspace.packageOf(fromFile).name === pkg.name;
      if (samePackage) {
        const importName = isFile(unit.file) ? (ownName(unit.file, local) ?? null) : null;
        return { importPath: relativePath(fromFile, unit.file), importName, reachable: importName !== null };
      }
      if (!isFile(unit.file)) return { importPath: pkg.name, importName: null, reachable: false };
      return fromOtherPackage(pkg, unit.file, local);
    },
  };
}
