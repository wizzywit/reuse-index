import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseQueries, runRecall } from './recall.js';

const [root, queriesFile] = process.argv.slice(2);
if (root === undefined || queriesFile === undefined) {
  process.stderr.write('usage: npx tsx eval/run-recall.ts <repoRoot> <queries.json>\n');
  process.exit(2);
}
const queries = parseQueries(JSON.parse(readFileSync(path.resolve(queriesFile), 'utf8')));
const result = await runRecall(path.resolve(root), queries);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
