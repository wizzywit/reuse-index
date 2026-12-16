import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { Project, ts, type SourceFile } from 'ts-morph';
import { z } from 'zod';
import { buildKeyOf, type Config } from '../config.js';
import { dependencyUnits, findDependency } from '../deps/dependencies.js';
import { createEmbedder, documentText, type Embedder } from '../embed/embedder.js';
import { extractUnits } from '../extract/units.js';
import { loadWorkspace, type Workspace } from '../scope/workspace.js';
import { openStore } from '../store/store.js';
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
}

export const META_FILE_ERRORS = 'fileErrors';
export const META_LAST_REPORT = 'lastReport';

/** Prefix of the key an allowlisted dependency is stored under, in place of a file. */
const DEPENDENCY = 'dep:';

const fileErrorsSchema = z.record(z.string(), z.string());

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function createProject(root: string): Project {
  const tsConfigFilePath = path.join(root, 'tsconfig.json');
  if (existsSync(tsConfigFilePath)) {
    return new Project({ tsConfigFilePath, skipAddingFilesFromTsConfig: true });
  }
  return new Project({ compilerOptions: { allowJs: true, jsx: ts.JsxEmit.ReactJSX, strict: true } });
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
    const wanted = paths.map((p) => p.split(path.sep).join('/'));
    // Escape so route files like `[...slug].tsx` or `(group)/page.tsx` are matched literally.
    const matching = new Set(fg.sync(wanted.map((p) => fg.escapePath(p)), { cwd: config.root, ignore: config.exclude }));
    return wanted.filter((p) => matching.has(p));
  }
  return fg.sync(config.include, { cwd: config.root, ignore: config.exclude, dot: false }).sort();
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
  const embedder = options.embedder ?? (await createEmbedder(config));
  const store = openStore(config.indexDir, config.dims, { buildKey: buildKeyOf(config) });
  try {
    const workspace = loadWorkspace(config.root, config.exclude);
    const known = store.fileHashes();
    const fileErrors = new Map(
      Object.entries(fileErrorsSchema.parse(JSON.parse(store.getMeta(META_FILE_ERRORS) ?? '{}'))),
    );

    const scanned = scan(config, options.paths);
    const scannedSet = new Set(scanned);
    const candidates = options.paths ? options.paths.map((p) => p.split(path.sep).join('/')) : [...known.keys()];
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

    const parsed: ParsedFile[] = options.paths ? [] : parseDependencies(config, workspace, known, fileErrors);
    const brokenHashes: { file: string; hash: string }[] = [];
    for (const { file, hash, sf } of sources) {
      try {
        const error = syntaxError(project, sf);
        if (error !== null) throw new Error(error);
        const units = extractUnits(sf, config.root, config.fragments).map((u): Unit => {
          const generated = u.summarySource === 'jsdoc' ? undefined : store.getSummary(u.bodyHash);
          return {
            ...u,
            pkg: workspace.packageOf(u.file).name,
            ...(generated !== undefined && { summary: generated, summarySource: 'generated' }),
          };
        });
        parsed.push({ file, hash, units });
        fileErrors.delete(file);
      } catch (err) {
        fileErrors.set(file, err instanceof Error ? err.message : String(err));
        brokenHashes.push({ file, hash });
      }
    }

    const allUnits = parsed.flatMap((p) => p.units);
    // Keyed by text, so a unit that only moved or was renamed by its line range keeps its vector.
    const vectorByText = new Map<string, Float32Array>();
    for (const { file } of parsed) {
      for (const old of store.unitsOfFile(file)) {
        const vector = store.vectorOf(old.id);
        if (vector) vectorByText.set(documentText(old), vector);
      }
    }
    const missing = allUnits.filter((u) => !vectorByText.has(documentText(u)));
    const vectors = await embedder.embedDocuments(missing.map(documentText));
    missing.forEach((u, i) => {
      const vector = vectors[i];
      if (vector) vectorByText.set(documentText(u), vector);
    });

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
      unitsWritten: allUnits.length,
      unitsEmbedded: missing.length,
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
