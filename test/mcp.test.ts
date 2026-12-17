import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildIndex } from '../src/index/build.js';
import { createServer } from '../src/mcp/server.js';
import { createService, type Service } from '../src/service/service.js';
import { sampleRepo } from './helpers/repo.js';

const toolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  isError: z.boolean().optional(),
});

let running: { client: Client; service: Service }[] = [];
afterEach(async () => {
  for (const r of running) {
    await r.client.close();
    r.service.dispose();
  }
  running = [];
});

async function connect(built: boolean, serveDims?: number): Promise<Client> {
  const { config } = sampleRepo();
  if (built) await buildIndex(config);
  const service = createService(serveDims === undefined ? config : { ...config, dims: serveDims });
  const server = createServer(service);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  running.push({ client, service });
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = toolResult.parse(await client.callTool({ name, arguments: args }));
  return { isError: result.isError ?? false, text: result.content.map((c) => c.text).join('\n') };
}

describe('mcp server', () => {
  it('lists exactly the five tools', async () => {
    const client = await connect(true);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['acknowledge', 'find_reusable', 'get_symbol', 'index_status', 'reindex']);
  });

  it('tells every agent when to ask, because only Claude Code has the hooks', async () => {
    const instructions = (await connect(true)).getInstructions() ?? '';
    expect(instructions).toContain('find_reusable');
    expect(instructions).toContain('Before you write');
    // Claude Code cuts them after this length; older versions are stricter.
    expect(instructions.length).toBeLessThan(2048);
  });

  it('asks Claude Code to load find_reusable up front, which saves a request, and only that one', async () => {
    const client = await connect(true);
    const { tools } = await client.listTools();
    expect(tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name)).toEqual(['find_reusable']);
    // Claude Code cuts the description of such a tool after this length; older versions are stricter.
    expect(tools.find((t) => t.name === 'find_reusable')?.description?.length).toBeLessThan(2048);
  });

  it('find_reusable validates input', async () => {
    const client = await connect(true);
    const r = await call(client, 'find_reusable', {});
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/intent or code/);
  });

  it('find_reusable returns candidates', async () => {
    const client = await connect(true);
    const r = await call(client, 'find_reusable', { intent: 'humanize duration milliseconds' });
    expect(r.isError).toBe(false);
    const candidates: unknown = JSON.parse(r.text);
    expect(candidates).toHaveProperty([0, 'name'], 'humanizeMs');
  });

  it('find_reusable reports a missing index as a tool error', async () => {
    const client = await connect(false);
    const r = await call(client, 'find_reusable', { intent: 'anything' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/reuse-index build/);
  });

  it('get_symbol returns the unit and errors on unknown ids', async () => {
    const client = await connect(true);
    const ok = await call(client, 'get_symbol', { id: 'packages/utils/src/time.ts#humanizeMs' });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text)).toHaveProperty('code');
    const missing = await call(client, 'get_symbol', { id: 'nope#nope' });
    expect(missing.isError).toBe(true);
  });

  it('reindex builds the index and index_status reports it', async () => {
    const client = await connect(false);
    const report = await call(client, 'reindex');
    expect(JSON.parse(report.text)).toHaveProperty('unitsWritten');
    const status = await call(client, 'index_status');
    const stats: unknown = JSON.parse(status.text);
    expect(stats).toHaveProperty('dims', 64);
    expect(stats).toHaveProperty('lastReport.unitsWritten');
    const found = await call(client, 'find_reusable', { intent: 'humanize duration milliseconds' });
    expect(found.isError).toBe(false);
  });

  it('acknowledge records a decision and explains what is wrong with one', async () => {
    const client = await connect(true);
    const candidate = 'packages/utils/src/time.ts#humanizeMs';
    const done = await call(client, 'acknowledge', { candidate, verdict: 'new', reason: 'Needs seconds, which it drops.' });
    expect(done.isError).toBe(false);
    const thin = await call(client, 'acknowledge', { candidate, verdict: 'new', reason: 'ok' });
    expect(thin.isError).toBe(true);
    expect(thin.text).toMatch(/reason/);
  });

  it('read-only tools report a dims change instead of wiping the index', async () => {
    const client = await connect(true, 32);
    for (const [tool, args] of [
      ['get_symbol', { id: 'packages/utils/src/time.ts#humanizeMs' }],
      ['index_status', {}],
      ['find_reusable', { intent: 'humanize duration milliseconds' }],
    ] as const) {
      const r = await call(client, tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/64 dims.*32.*reuse-index build/);
    }
  });
});
