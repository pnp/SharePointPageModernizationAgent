import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { registerCreatePageTool } from '../src/tools/create.js';
import { registerUpdatePageTool } from '../src/tools/update.js';

vi.mock('../src/sharepoint/auth.js', () => ({
  getSharePointCookies: async () => 'FedAuth=test-cookie; rtFa=test-cookie',
}));

const request = vi.fn<typeof fetch>();
const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
const server = new McpServer({ name: 'test', version: '1' });
const client = new Client({ name: 'test', version: '1' });
registerCreatePageTool(server);
registerUpdatePageTool(server);

beforeAll(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await server.close();
  logs.mockRestore();
});

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset());
  logs.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

function digest() {
  return Response.json({ d: { GetContextWebInformation: { FormDigestValue: 'test-digest' } } });
}

async function callPageTool(site: string, pageId?: string) {
  const result = await client.callTool({
    name: pageId ? 'update_modern_page' : 'create_modern_page',
    arguments: {
      siteUrl: `https://example.sharepoint.com/sites/${site}`,
      title: 'Connection test',
      pageId,
      canvasLayout: { horizontalSections: [{
        layout: 'oneColumn', columns: [{ webparts: [{ innerHtml: '<p>Connection test</p>' }] }],
      }] },
    },
  });
  const [content] = CallToolResultSchema.parse(result).content;
  if (content.type !== 'text') throw new Error('Expected a text tool result');
  return JSON.parse(content.text);
}

it('reports underlying connection failures in the digest error and stderr without exposing cookies', async () => {
  const cause = new AggregateError([
    Object.assign(new Error('getaddrinfo failed'), { code: 'ENOTFOUND' }),
    Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET', headers: { Cookie: 'test-cookie' } }),
  ]);
  request.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));

  const result = await callPageTool('digest');
  expect(result).toMatchObject({ success: false, warnings: [] });
  expect(result.error).toMatch(/POST .*\/_api\/contextinfo.*no HTTP response/i);
  expect(result.error).toContain('ENOTFOUND');
  expect(result.error).toContain('UND_ERR_SOCKET');
  expect(result.error).toContain('other side closed');
  expect(logs).toHaveBeenCalledWith('[ERROR] create_modern_page failed', { error: result.error });
  expect(JSON.stringify(logs.mock.calls)).not.toContain('test-cookie');
  expect(request).toHaveBeenCalledTimes(1);
});

it('identifies create failures without replaying the POST or exposing proxy credentials', async () => {
  const cause = new Error('proxy https://user:password@proxy.invalid refused', {
    cause: Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' }),
  });
  request.mockResolvedValueOnce(digest()).mockRejectedValueOnce(new TypeError('fetch failed', { cause }));

  const result = await callPageTool('create');
  expect(result.error).toMatch(/\/_api\/sitepages\/pages.*CERT_HAS_EXPIRED/);
  expect(result.error).not.toMatch(/password|test-digest/);
  expect(request).toHaveBeenCalledTimes(2);
});

it('distinguishes HTTP errors from transport failures and keeps the SharePoint message', async () => {
  request.mockResolvedValueOnce(Response.json({
    error: { message: { value: 'Access denied' }, innererror: { trace: 'private trace' } },
  }, { status: 403 }));
  const result = await callPageTool('forbidden');
  expect(result.error).toMatch(/\/_api\/contextinfo.*403.*Access denied/);
  expect(result.error).not.toMatch(/no HTTP response|private trace/);
});

it('retains the HTTP status if the connection closes while reading the response', async () => {
  const response = new Response();
  vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated', {
    cause: new Error('read ECONNRESET'),
  }));
  request.mockResolvedValueOnce(response);
  const result = await callPageTool('partial');
  expect(result.error).toMatch(/contextinfo.*HTTP 200.*reading response.*ECONNRESET/);
});

it('does not mistake a socket port containing 409 for an editing conflict', async () => {
  request.mockResolvedValueOnce(digest()).mockRejectedValueOnce(new TypeError('fetch failed', {
    cause: new Error('connect ECONNREFUSED 127.0.0.1:40901'),
  }));
  const result = await callPageTool('update', '42');
  expect(result.error).toMatch(/SavePage.*ECONNREFUSED/);
  expect(request).toHaveBeenCalledTimes(2);
});

it('still recovers from an HTTP 409 on SavePage', async () => {
  request.mockResolvedValueOnce(digest())
    .mockResolvedValueOnce(new Response('Conflict', { status: 409 }))
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(new Response());
  expect(await callPageTool('conflict', '42')).toMatchObject({ success: true, status: 'draft_updated' });
  expect(request.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'contextinfo', 'SavePage', 'discardPage', 'checkoutPage', 'SavePage',
  ]);
});

it('creates and saves a draft with the cached digest and an empty SavePage response', async () => {
  request.mockResolvedValueOnce(digest())
    .mockResolvedValueOnce(Response.json({ d: { Id: 42 } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await callPageTool('success')).toMatchObject({ success: true, pageId: 42, status: 'draft' });
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2][0]).toMatch(/sitepages\/pages\(42\)\/SavePage$/);
  expect(request.mock.calls[2][1]?.headers).toMatchObject({ 'X-RequestDigest': 'test-digest' });
});
