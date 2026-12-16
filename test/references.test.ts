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

  it('follows a unit through variables, objects and destructuring', async () => {
    const r = await detail(
      {
        'packages/utils/src/aliases.ts':
          "import { slugify } from './strings';\nimport * as strings from './strings';\nconst local = slugify;\nexport const exported = local;\nexport const helpers = { slugify, url: slugify, other: 1 };\nconst { slugify: picked } = strings;\nexport const viaLocal = (s: string) => local(s);\nexport const viaPicked = (s: string) => picked(s);\nexport const unrelated = (s: string) => s;\n",
        'packages/utils/src/far.ts':
          "import { exported, helpers } from './aliases';\nimport * as all from './aliases';\nexport const viaExported = (s: string) => exported(s);\nexport const viaObject = (s: string) => helpers.url(s);\nexport const viaBoth = (s: string) => all.helpers.slugify(s);\nexport const notIt = () => helpers.other;\n",
        'packages/utils/src/far.test.ts': "import { exported } from './aliases';\nexported('x');\n",
      },
      SLUG,
    );
    expect(r.callers).toEqual([
      'packages/utils/src/aliases.ts#viaLocal',
      'packages/utils/src/aliases.ts#viaPicked',
      'packages/utils/src/far.ts#viaBoth',
      'packages/utils/src/far.ts#viaExported',
      'packages/utils/src/far.ts#viaObject',
      'packages/utils/src/strings.ts#toSlug',
    ]);
    expect(r.testedBy).toEqual(['packages/utils/src/far.test.ts']);
  });

  it('ends when variables refer to each other', async () => {
    const r = await detail(
      { 'packages/utils/src/loop.ts': "import { slugify } from './strings';\nexport var a = b;\nexport var b = a ?? slugify;\nexport var c = slugify;\nexport var d = c;\nexport const viaD = () => d('x');\n" },
      SLUG,
    );
    expect(r.callers).toContain('packages/utils/src/loop.ts#viaD');
  });
});
