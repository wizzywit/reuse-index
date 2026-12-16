import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createService } from '../src/service/service.js';
import { sampleRepo } from './helpers/repo.js';

describe('callers and tests of a unit', () => {
  const detail = async (files: Record<string, string>, id: string) => {
    const { root, config } = sampleRepo();
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    }
    const s = createService(config);
    await s.reindex();
    const unit = s.symbol(id);
    s.dispose();
    return { callers: unit?.callers, testedBy: unit?.testedBy };
  };
  const SLUG = 'packages/utils/src/strings.ts#slugify';

  it('finds callers in the same file, through barrels, renames and namespaces', async () => {
    const r = await detail(
      {
        'packages/utils/package.json': '{"name":"@sample/utils","main":"src/index.ts"}',
        'packages/utils/src/index.ts': "export { slugify as toUrl } from './strings';\nexport * from './time';\n",
        'packages/utils/src/direct.ts': "import { slugify } from './strings';\nexport const direct = (s: string) => slugify(s);\nexport const unrelated = () => 1;\n",
        'packages/utils/src/renamed.ts': "import { toUrl } from './index';\nexport function renamed(s: string) { return toUrl(s); }\n",
        'packages/utils/src/ns.ts': "import * as strings from './strings';\nexport const viaNamespace = (s: string) => strings.slugify(s);\n",
        'packages/utils/src/other.ts': "const slugify = (s: string) => s;\nexport const notACaller = () => slugify('x');\n",
      },
      SLUG,
    );
    expect(r.callers).toEqual([
      'packages/utils/src/direct.ts#direct',
      'packages/utils/src/ns.ts#viaNamespace',
      'packages/utils/src/renamed.ts#renamed',
      'packages/utils/src/strings.ts#toSlug',
    ]);
    expect(r.testedBy).toEqual([]);
  });

  it('lists test files separately', async () => {
    const r = await detail({}, 'packages/utils/src/time.ts#humanizeMs');
    expect(r.testedBy).toEqual(['packages/utils/src/time.test.ts']);
    expect(r.callers).toEqual([]);
  });

  it('follows a package import to the workspace source', async () => {
    const r = await detail({}, 'packages/ui/src/Avatar.tsx#Avatar');
    expect(r.callers).toEqual(['apps/web/src/pages/Report.tsx#ReportPage']);
  });
});
