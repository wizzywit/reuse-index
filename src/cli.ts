import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { buildIndex, META_LAST_REPORT } from './index/build.js';
import { openStore, storeExists } from './store/store.js';

export type Writer = (text: string) => void;

const USAGE = `usage: reuse-index <command> [--root <dir>]

commands:
  build    index the repo (incremental)
  status   show index stats and files that failed to parse`;

const json = (value: unknown): string => JSON.stringify(value, null, 2);

export async function runCli(argv: readonly string[], out: Writer): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: { root: { type: 'string' } },
  });
  const [command] = positionals;
  const root = path.resolve(typeof values.root === 'string' ? values.root : process.cwd());

  switch (command) {
    case 'build': {
      out(json(await buildIndex(loadConfig(root))));
      return 0;
    }
    case 'status': {
      const config = loadConfig(root);
      if (!storeExists(config.indexDir)) {
        out(json({ indexed: false, hint: 'run reuse-index build' }));
        return 1;
      }
      const store = openStore(config.indexDir, config.dims);
      try {
        const last = store.getMeta(META_LAST_REPORT);
        out(json({ ...store.stats(), lastReport: last === null ? null : (JSON.parse(last) as unknown) }));
      } finally {
        store.close();
      }
      return 0;
    }
    default:
      out(USAGE);
      return 2;
  }
}
