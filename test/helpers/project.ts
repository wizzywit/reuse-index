import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Project, ts, type SourceFile } from 'ts-morph';

export const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/sample-repo');

/** An in-memory source file for unit tests of extraction and fingerprints. */
export function memoryFile(code: string, name = 'src/mem.tsx'): SourceFile {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { strict: true, jsx: ts.JsxEmit.ReactJSX },
  });
  return project.createSourceFile(name, code);
}

export function fixtureFile(relPath: string): SourceFile {
  const project = new Project({
    tsConfigFilePath: path.join(FIXTURE, 'tsconfig.json'),
    skipAddingFilesFromTsConfig: true,
  });
  return project.addSourceFileAtPath(path.join(FIXTURE, relPath));
}
