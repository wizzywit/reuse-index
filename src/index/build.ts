import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { Project, ts, type SourceFile } from 'ts-morph';
import { z } from 'zod';
import { buildKeyOf, type Config } from '../config.js';
import { dependencyUnits, findDependency } from '../deps/dependencies.js';
import { createEmbedder, documentText, type Embedder } from '../embed/embedder.js';
import { extractUnits } from '../extract/units.js';
import { repoRelative } from '../root.js';
import { loadWorkspace, type Workspace } from '../scope/workspace.js';
import { openStore, type Store } from '../store/store.js';
import type { Unit } from '../types.js';

export interface BuildError {
  file: string;
  message: string;
}

export interface BuildReport {
  filesScanned: number;
  filesChanged: number;
  filesRemoved: number;
  unitsWritten: number;
  /** Units whose text was new or changed; the rest kept their vector. */
  unitsEmbedded: number;
  /** Files that currently fail to parse; their previous units are kept. */
  errors: BuildError[];
  ms: number;
}

export interface BuildOptions {
  /** Repo-relative paths to rebuild instead of scanning the whole repo. */
  paths?: readonly string[];
  embedder?: Embedder;
  /** Gets a line of text now and then while a long build runs. */
  onProgress?: (line: string) => void;
}

const EMBED_AT_ONCE = 16;
const PROGRESS_MS = 2000;

export const META_FILE_ERRORS = 'fileErrors';
export const META_LAST_REPORT = 'lastReport';

/** Prefix of the key an allowlisted dependency is stored under, in place of a file. */
const DEPENDENCY = 'dep:';

const fileErrorsSchema = z.record(z.string(), z.string());

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

/** `isolatedModules`, because TypeScript fails on JSX next to `import()` in a file without imports. */
function createProject(root: string): Project {
  const tsConfigFilePath = path.join(root, 'tsconfig.json');
  if (existsSync(tsConfigFilePath)) {
    return new Project({ tsConfigFilePath, skipAddingFilesFromTsConfig: true, compilerOptions: { isolatedModules: true } });
  }
  return new Project({ compilerOptions: { allowJs: true, jsx: ts.JsxEmit.ReactJSX, strict: true, isolatedModules: true } });
}

function syntaxError(project: Project, sf: SourceFile): string | null {
  const [first] = project.getProgram().getSyntacticDiagnostics(sf);
  if (!first) return null;
  const text = first.getMessageText();
  const message = typeof text === 'string' ? text : text.getMessageText();
  return `line ${String(first.getLineNumber())}: ${message}`;
}

function scan(config: Config, paths: readonly string[] | undefined): string[] {
  if (paths) {
    const wanted = paths.flatMap((p) => repoRelative(config.root, p) ?? []);
    // Escape so route files like `[...slug].tsx` or `(group)/page.tsx` are matched literally.
    const matching = new Set(fg.sync(wanted.map((p) => fg.escapePath(p)), { cwd: config.root, ignore: config.exclude }));
    return wanted.filter((p) => matching.has(p));
  }
  return fg.sync(config.include, { cwd: config.root, ignore: config.exclude, dot: false }).sort();
}

/** True when the file is one the index covers. */
export function isIndexed(config: Config, file: string): boolean {
  const matches = (patterns: readonly string[]): boolean => patterns.some((p) => path.matchesGlob(file, p));
  return matches(config.include) && !matches(config.exclude);
}

/** Every file the index covers, repo-relative. */
export const filesOf = (config: Config): string[] => scan(config, undefined);

/** How many files were added, changed or deleted since the index was built. */
export function staleFiles(config: Config, store: Store): number {
  const known = store.fileHashes();
  const scanned = scan(config, undefined);
  const changed = scanned.filter((f) => known.get(f) !== sha1(readFileSync(path.join(config.root, f), 'utf8'))).length;
  const present = new Set(scanned);
  return changed + [...known.keys()].filter((f) => !f.startsWith(DEPENDENCY) && !present.has(f)).length;
}

/** The index holds nothing worth committing, so its folder ignores itself. */
function ignoreIndexDir(indexDir: string): void {
  const file = path.join(indexDir, '.gitignore');
  if (!existsSync(file)) writeFileSync(file, '*\n');
}

interface ParsedFile {
  file: string;
  hash: string;
  units: Unit[];
}

/** Parses allowlisted dependencies whose installed version is not indexed yet. */
function parseDependencies(
  config: Config,
  workspace: Workspace,
  known: ReadonlyMap<string, string>,
  errors: Map<string, string>,
): ParsedFile[] {
  return config.allowlistDeps.flatMap((name) => {
    const file = DEPENDENCY + name;
    try {
      const dependency = findDependency(config.root, workspace, name);
      errors.delete(file);
      if (known.get(file) === dependency.hash) return [];
      return [{ file, hash: dependency.hash, units: dependencyUnits(config.root, dependency) }];
    } catch (err) {
      errors.set(file, err instanceof Error ? err.message : String(err));
      return [];
    }
  });
}

export async function buildIndex(config: Config, options: BuildOptions = {}): Promise<BuildReport> {
  const started = performance.now();
  const embedder = options.embedder ?? (await createEmbedder(config, options.onProgress));
  const store = openStore(config.indexDir, config.dims, { buildKey: buildKeyOf(config) });
  try {
    ignoreIndexDir(config.indexDir);
    const workspace = loadWorkspace(config.root, config.exclude);
    const known = store.fileHashes();
    const fileErrors = new Map(
      Object.entries(fileErrorsSchema.parse(JSON.parse(store.getMeta(META_FILE_ERRORS) ?? '{}'))),
    );

    // A new or reset index has nothing for the other files yet, so a partial build would hide them.
    const paths = known.size === 0 ? undefined : options.paths;
    const scanned = scan(config, paths);
    const scannedSet = new Set(scanned);
    const candidates = paths ? paths.flatMap((p) => repoRelative(config.root, p) ?? []) : [...known.keys()];
    const removed = candidates.filter((f) => known.has(f) && !scannedSet.has(f) && !f.startsWith(DEPENDENCY));
    const allowed = new Set(config.allowlistDeps.map((name) => DEPENDENCY + name));
    const removedDependencies = [...known.keys()].filter((f) => f.startsWith(DEPENDENCY) && !allowed.has(f));
    for (const f of [...fileErrors.keys()]) if (f.startsWith(DEPENDENCY) && !allowed.has(f)) fileErrors.delete(f);

    const changed: { file: string; hash: string }[] = [];
    for (const file of scanned) {
      const hash = sha1(readFileSync(path.join(config.root, file), 'utf8'));
      if (known.get(file) !== hash) changed.push({ file, hash });
    }

    const project = createProject(config.root);
    const sources = changed.map((c) => ({ ...c, sf: project.addSourceFileAtPath(path.join(config.root, c.file)) }));

    const parsed: ParsedFile[] = paths ? [] : parseDependencies(config, workspace, known, fileErrors);
    const brokenHashes: { file: string; hash: string }[] = [];
    for (const { file, hash, sf } of sources) {
      // Lets a daemon answer between files.
      await yieldToEvents();
      try {
        const error = syntaxError(project, sf);
        if (error !== null) throw new Error(error);
        const units = extractUnits(sf, config.root, config.fragments).map((u) => ({ ...u, pkg: workspace.packageOf(u.file).name }));
        parsed.push({ file, hash, units });
        fileErrors.delete(file);
      } catch (err) {
        fileErrors.set(file, err instanceof Error ? err.message : String(err));
        brokenHashes.push({ file, hash });
      }
    }

    // Keyed by text, so a unit that only moved or was renamed by its line range keeps its vector.
    const vectorByText = new Map<string, Float32Array>();
    for (const { file } of parsed) {
      for (const old of store.unitsOfFile(file)) {
        const vector = store.vectorOf(old.id);
        if (vector) vectorByText.set(documentText(old), vector);
      }
    }
    const withSummary = (u: Unit): Unit => {
      const generated = u.origin === 'source' && u.summarySource !== 'jsdoc' ? store.getSummary(u.bodyHash) : undefined;
      return generated === undefined ? u : { ...u, summary: generated, summarySource: 'generated' };
    };
    // Repeats when a summary was applied while embedding, which would otherwise be overwritten.
    let unitsEmbedded = 0;
    for (;;) {
      for (const p of parsed) p.units = p.units.map(withSummary);
      const missing = parsed.flatMap((p) => p.units).filter((u) => !vectorByText.has(documentText(u)));
      if (missing.length === 0) break;
      unitsEmbedded += missing.length;
      let shownAt = performance.now();
      for (let at = 0; at < missing.length; at += EMBED_AT_ONCE) {
        const now = performance.now();
        if (now - shownAt >= PROGRESS_MS) {
          shownAt = now;
          options.onProgress?.(`Indexing: ${at} of ${missing.length}`);
        }
        const some = missing.slice(at, at + EMBED_AT_ONCE);
        const vectors = await embedder.embedDocuments(some.map(documentText));
        some.forEach((u, i) => {
          const vector = vectors[i];
          if (!vector) throw new Error(`no embedding for ${u.id}`);
          vectorByText.set(documentText(u), vector);
        });
      }
    }

    store.transaction(() => {
      for (const file of [...removed, ...removedDependencies]) {
        store.deleteFile(file);
        fileErrors.delete(file);
      }
      for (const { file, hash, units } of parsed) {
        store.deleteFile(file);
        for (const u of units) {
          const v = vectorByText.get(documentText(u));
          if (!v) throw new Error(`no embedding for ${u.id}`);
          store.upsert(u, v, file);
        }
        store.setFileHash(file, hash);
      }
      for (const { file, hash } of brokenHashes) store.setFileHash(file, hash);
    });

    const report: BuildReport = {
      filesScanned: scanned.length,
      filesChanged: changed.length,
      filesRemoved: removed.length,
      unitsWritten: parsed.reduce((n, p) => n + p.units.length, 0),
      unitsEmbedded,
      errors: [...fileErrors].map(([file, message]) => ({ file, message })).sort((a, b) => a.file.localeCompare(b.file)),
      ms: Math.round(performance.now() - started),
    };
    store.setMeta(META_FILE_ERRORS, JSON.stringify(Object.fromEntries(fileErrors)));
    store.setMeta(META_LAST_REPORT, JSON.stringify(report));
    store.setMeta('builtAt', new Date().toISOString());
    return report;
  } finally {
    store.close();
  }
}
