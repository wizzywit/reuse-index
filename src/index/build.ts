import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { Project, ts, type SourceFile } from 'ts-morph';
import { z } from 'zod';
import type { Config } from '../config.js';
import { createEmbedder, documentText, type Embedder } from '../embed/embedder.js';
import { extractUnits } from '../extract/units.js';
import { loadWorkspace } from '../scope/workspace.js';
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

export async function buildIndex(config: Config, options: BuildOptions = {}): Promise<BuildReport> {
  const started = performance.now();
  const embedder = options.embedder ?? (await createEmbedder(config));
  const store = openStore(config.indexDir, config.dims);
  try {
    const workspace = loadWorkspace(config.root);
    const known = store.fileHashes();
    const fileErrors = new Map(
      Object.entries(fileErrorsSchema.parse(JSON.parse(store.getMeta(META_FILE_ERRORS) ?? '{}'))),
    );

    const scanned = scan(config, options.paths);
    const scannedSet = new Set(scanned);
    const candidates = options.paths ? options.paths.map((p) => p.split(path.sep).join('/')) : [...known.keys()];
    const removed = candidates.filter((f) => known.has(f) && !scannedSet.has(f));

    const changed: { file: string; hash: string }[] = [];
    for (const file of scanned) {
      const hash = sha1(readFileSync(path.join(config.root, file), 'utf8'));
      if (known.get(file) !== hash) changed.push({ file, hash });
    }

    const project = createProject(config.root);
    const sources = changed.map((c) => ({ ...c, sf: project.addSourceFileAtPath(path.join(config.root, c.file)) }));

    const parsed: { file: string; hash: string; units: Unit[] }[] = [];
    const brokenHashes: { file: string; hash: string }[] = [];
    for (const { file, hash, sf } of sources) {
      try {
        const error = syntaxError(project, sf);
        if (error !== null) throw new Error(error);
        const units = extractUnits(sf, config.root).map((u) => ({
          ...u,
          pkg: workspace.packageOf(u.file).name,
          importPath: workspace.importPathOf(u.file),
        }));
        parsed.push({ file, hash, units });
        fileErrors.delete(file);
      } catch (err) {
        fileErrors.set(file, err instanceof Error ? err.message : String(err));
        brokenHashes.push({ file, hash });
      }
    }

    const allUnits = parsed.flatMap((p) => p.units);
    const vectors = await embedder.embedDocuments(allUnits.map(documentText));
    const vectorOf = new Map(allUnits.map((u, i) => [u.id, vectors[i]]));

    store.transaction(() => {
      for (const file of removed) {
        store.deleteFile(file);
        fileErrors.delete(file);
      }
      for (const { file, hash, units } of parsed) {
        store.deleteFile(file);
        for (const u of units) {
          const v = vectorOf.get(u.id);
          if (!v) throw new Error(`no embedding for ${u.id}`);
          store.upsert(u, v);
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
