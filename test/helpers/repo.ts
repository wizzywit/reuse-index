import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../../src/config.js';
import { FIXTURE } from './project.js';

/** A writable copy of the sample repo, configured for the lexical hash embedder (floor 0.3). */
export function sampleRepo(): { root: string; config: Config } {
  const root = path.join(mkdtempSync(path.join(tmpdir(), 'reuse-repo-')), 'repo');
  cpSync(FIXTURE, root, { recursive: true });
  writeFileSync(path.join(root, 'reuse-index.config.json'), JSON.stringify({ model: 'hash', dims: 64, floorScore: 0.3 }));
  return { root, config: loadConfig(root) };
}
