import { Project, ts } from 'ts-morph';
import type { FragmentLimits } from './fragments.js';
import { extractUnits, type ExtractedUnit } from './units.js';

let project: Project | undefined;

/** Units of code that is not a whole file, such as a draft; types that come from elsewhere stay unknown. */
export function unitsOfSnippet(code: string, file = '', limits: FragmentLimits | null = null): ExtractedUnit[] {
  // Shared between calls: a new project parses the TypeScript lib files again, about 100 ms each time.
  project ??= new Project({
    useInMemoryFileSystem: true,
    // Code without its imports is a script to TypeScript, which then fails on JSX next to `import()`.
    compilerOptions: { strict: true, jsx: ts.JsxEmit.ReactJSX, isolatedModules: true },
  });
  // `<T>(x: T) => x` is JSX in a .tsx file and a function in a .ts file.
  const source = project.createSourceFile(/\.[cm]?ts$/.test(file) ? '/snippet.ts' : '/snippet.tsx', code, { overwrite: true });
  return extractUnits(source, '/', limits);
}
