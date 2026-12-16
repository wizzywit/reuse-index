import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { Node, Project, ts, type Signature, type Symbol as MorphSymbol } from 'ts-morph';
import { z } from 'zod';
import { normalizeType, typeFingerprint } from '../extract/fingerprint.js';
import { bodyHash } from '../extract/hash.js';
import { entrySchema, subpathsOf, targetsOf } from '../scope/exports-field.js';
import type { Workspace } from '../scope/workspace.js';
import type { Unit, UnitKind } from '../types.js';

/** A dependency found on disk, before its types are parsed. */
export interface InstalledDependency {
  name: string;
  /** Entry `.d.ts`, absolute. */
  typesFile: string;
  /** Changes when another version is installed. */
  hash: string;
}

/** Why a dependency cannot be indexed, in a few words. */
export class DependencyError extends Error {}

const DECLARATION = /\.d\.[cm]?ts$/;
const SUMMARY_LIMIT = 600;
const CODE_LIMIT = 2000;
const manifestSchema = entrySchema.extend({ version: z.string().optional() });
type Manifest = z.infer<typeof manifestSchema>;

function readManifest(dir: string): Manifest {
  return manifestSchema.parse(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')));
}

/** Where a package is installed: next to a package that declares it, else at the repo root. */
function installDir(root: string, workspace: Workspace, name: string, declaredAs = name): string | undefined {
  const owners = workspace.packages.filter((p) => p.deps.has(declaredAs)).map((p) => p.dir);
  return [...owners, ''].map((dir) => path.join(root, dir, 'node_modules', name)).find((dir) => existsSync(path.join(dir, 'package.json')));
}

function typesEntry(dir: string, manifest: Manifest): string | undefined {
  const main = manifest.exports === undefined ? undefined : subpathsOf(manifest.exports).find(([key]) => key === '.')?.[1];
  const entries = main === undefined ? [] : targetsOf(main);
  const declared = entries.filter((t) => DECLARATION.test(t));
  const beside = [...entries, manifest.main].flatMap((t) => (t === undefined || DECLARATION.test(t) ? [] : [t.replace(/(?:\.([cm]?)js)?$/, '.d.$1ts')]));
  return [manifest.types, manifest.typings, ...declared, ...beside, 'index.d.ts']
    .filter((t) => t !== undefined)
    .flatMap((t) => (DECLARATION.test(t) ? [t] : [`${t}.d.ts`, path.join(t, 'index.d.ts')]))
    .map((t) => path.join(dir, t))
    .find((f) => existsSync(f));
}

export function findDependency(root: string, workspace: Workspace, name: string): InstalledDependency {
  const dir = installDir(root, workspace, name);
  if (dir === undefined) throw new DependencyError('not installed');
  const manifest = readManifest(dir);
  const hashOf = (...versions: (string | undefined)[]): string => createHash('sha1').update(JSON.stringify([name, ...versions])).digest('hex');

  const own = typesEntry(dir, manifest);
  if (own !== undefined) return { name, typesFile: own, hash: hashOf(manifest.version) };

  const typesDir = installDir(root, workspace, `@types/${name.replace(/^@/, '').replace('/', '__')}`, name);
  const types = typesDir === undefined ? undefined : readManifest(typesDir);
  const separate = typesDir === undefined || types === undefined ? undefined : typesEntry(typesDir, types);
  if (separate === undefined) throw new DependencyError('has no type declarations');
  return { name, typesFile: separate, hash: hashOf(manifest.version, types?.version) };
}

interface Docs {
  summary: string;
  deprecated: boolean;
}

function docsOf(symbol: MorphSymbol, project: Project): Docs {
  const checker = project.getTypeChecker().compilerObject;
  const tags = symbol.compilerSymbol.getJsDocTags(checker);
  const tag = (name: string): string | undefined => {
    const text = tags.find((t) => t.name === name)?.text;
    return text && ts.displayPartsToString(text);
  };
  const description = ts.displayPartsToString(symbol.compilerSymbol.getDocumentationComment(checker));
  const text = [description, tag('summary'), tag('description')].find((t) => t !== undefined && t.trim() !== '') ?? '';
  // The first paragraph says what it does; the rest is usually examples.
  const summary = (text.trim().split(/\n\s*\n/)[0] ?? '').replace(/\s+/g, ' ').slice(0, SUMMARY_LIMIT);
  return { summary, deprecated: tags.some((t) => t.name === 'deprecated') };
}

function kindOf(name: string, returns: string): UnitKind {
  if (/^use[A-Z]/.test(name)) return 'hook';
  return /^[A-Z]/.test(name) && returns === 'jsx' ? 'component' : 'function';
}

function fingerprintOf(signature: Signature, at: Node): { fingerprint: string; returns: string } {
  const params = signature.getParameters().map((p) => {
    const declaration = p.getValueDeclaration();
    const optional = Node.isParameterDeclaration(declaration) && declaration.isOptional();
    return { type: normalizeType(p.getTypeAtLocation(at), 0, { dropUndefined: optional }), optional };
  });
  const returns = normalizeType(signature.getReturnType());
  return { fingerprint: typeFingerprint(params, returns), returns };
}

/** Exported name and symbol of everything a module offers, with `export =` read as its properties plus the value itself as `default`. */
function moduleExports(project: Project, typesFile: string): [string, MorphSymbol][] {
  // The real path, because pnpm puts a package's own dependencies next to where its link points.
  const file = project.addSourceFileAtPath(realpathSync(typesFile));
  const equals = file.getSymbol()?.getExport('export=');
  const main = equals && (equals.getAliasedSymbol() ?? equals);
  const symbols = main ? main.getTypeAtLocation(file).getProperties() : file.getExportSymbols();
  const named = symbols.map((s): [string, MorphSymbol] => [s.getName(), s.getAliasedSymbol() ?? s]);
  return [...named, ...(main ? [['default', main] satisfies [string, MorphSymbol]] : [])]
    .sort(([a], [b]) => Number(a === 'default') - Number(b === 'default'));
}

/** One unit per callable or constructable export. Types and constants are left out: they are not what gets rewritten. */
export function dependencyUnits(root: string, dependency: InstalledDependency): Unit[] {
  const project = new Project({
    compilerOptions: {
      strict: true,
      skipLibCheck: true,
      types: [],
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
  });
  const seen = new Set<ts.Symbol>();
  const units: Unit[] = [];
  for (const [exportName, symbol] of moduleExports(project, dependency.typesFile)) {
    if (seen.has(symbol.compilerSymbol) || !/^[A-Za-z$][\w$]*$/.test(exportName)) continue;
    seen.add(symbol.compilerSymbol);
    const declared = symbol.getValueDeclaration() ?? symbol.getDeclarations()[0];
    if (!declared) continue;
    const type = symbol.getTypeAtLocation(declared);
    const [call] = type.getCallSignatures();
    const isClass = !call && type.getConstructSignatures().length > 0;
    if (!call && !isClass) continue;

    const declaration = call ? (call.getDeclaration() as Node) : declared;
    const name = exportName === 'default' ? (symbol.getName() === 'default' ? dependency.name : symbol.getName()) : exportName;
    const text = declaration.getText().replace(/^export\s+(?:default\s+)?(?:declare\s+)?/, '').replace(/;$/, '');
    const { fingerprint, returns } = call ? fingerprintOf(call, declaration) : { fingerprint: '', returns: '' };
    const docs = docsOf(symbol, project);
    const code = text.slice(0, CODE_LIMIT);
    units.push({
      id: `${dependency.name}#${exportName}`,
      name,
      kind: isClass ? 'class' : kindOf(name, returns),
      file: path.relative(realpathSync(root), declaration.getSourceFile().getFilePath()).split(path.sep).join('/'),
      startLine: declaration.getStartLineNumber(),
      endLine: declaration.getEndLineNumber(),
      exported: true,
      pkg: dependency.name,
      signature: isClass ? `class ${name}` : text.slice(0, 300),
      typeFingerprint: fingerprint,
      summary: docs.summary,
      summarySource: docs.summary === '' ? 'none' : 'jsdoc',
      deprecated: docs.deprecated,
      replacement: null,
      code,
      bodyHash: bodyHash(code),
      fragment: null,
      origin: 'dependency',
      reactShape: null,
    });
  }
  return units;
}
