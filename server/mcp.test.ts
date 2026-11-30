import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createApp } from './app.js';
import { ConversionStore } from './history.js';
import { createSession } from './auth.js';

test('a remote harness discovers OAuth, obtains consent, uses application tools, refreshes and loses revoked access', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to an isolated PostgreSQL test database.');
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = 'mcp_test_' + randomUUID().replaceAll('-', '');
  const directory = await mkdtemp(path.join(tmpdir(), 'dc-mcp-'));
  await db.query(`CREATE SCHEMA "${schema}"`);
  const store = new ConversionStore({ connectionString: process.env.TEST_DATABASE_URL!, schema, directory });
  const http = createServer().listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const password = 'test-password',
    sessionSecret = 'a-test-secret-for-the-local-mcp-server';
  const app = createApp({
    apiKey: '',
    model: 'test/vision',
    production: false,
    password,
    sessionSecret,
    mcpPublicUrl: origin,
    dataDir: directory,
    historyStore: store,
  });
  http.on('request', app);
  const cookie = 'dc_session=' + createSession(sessionSecret, password);
  t.after(async () => {
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    await store.close();
    await db.query(`DROP SCHEMA "${schema}" CASCADE`);
    await db.end();
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([store.ready(), app.locals.registryQueue.ready]);
  const endpoint = new URL('/mcp', origin);
  const challenge = await fetch(endpoint, { headers: { cookie } });
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate')!, /oauth-protected-resource\/mcp/);
  assert.equal((await fetch(origin + '/api/mcp/connections')).status, 401);

  let info: OAuthClientInformationMixed | undefined,
    tokens: OAuthTokens | undefined,
    authorization: URL | undefined,
    verifier = '';
  const callback = 'http://127.0.0.1:12345/callback';
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: {
      client_name: 'Test harness',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
    },
    state: () => 'test-state',
    clientInformation: () => info,
    saveClientInformation: (v) => {
      info = v;
    },
    tokens: () => tokens,
    saveTokens: (v) => {
      tokens = v;
    },
    codeVerifier: () => verifier,
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    redirectToAuthorization: (url) => {
      authorization = url;
    },
  };
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider: provider });
  const client = new Client({ name: 'test-harness', version: '1' });
  await assert.rejects(() => client.connect(transport));
  assert.ok(authorization);
  const consent = async (decision: string) => {
    const form = await fetch(authorization!);
    assert.equal(form.status, 200);
    // Chrome sends Origin: null on same-site form submissions under no-referrer.
    assert.equal(form.headers.get('referrer-policy'), 'same-origin');
    const html = await form.text();
    assert.match(html, /Test harness/);
    const inputs = new URLSearchParams({ password, decision });
    for (const name of ['pending', 'proof'])
      inputs.set(name, new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]);
    const res = await fetch(origin + '/mcp-consent', {
      method: 'POST',
      body: inputs,
      redirect: 'manual',
      headers: { origin, cookie: form.headers.getSetCookie()[0].split(';')[0] },
    });
    assert.equal(res.status, 303);
    const redirect = new URL(res.headers.get('location')!);
    assert.equal(redirect.searchParams.get('state'), 'test-state');
    return redirect;
  };
  assert.equal((await consent('deny')).searchParams.get('error'), 'access_denied');
  const code = (await consent('allow')).searchParams.get('code')!;
  const tokenRequest = async (data: Record<string, string>) =>
    fetch(origin + '/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: info!.client_id, ...data }),
    });
  const exchange = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: callback,
    code_verifier: verifier,
    resource: endpoint.href,
  };
  assert.equal((await tokenRequest({ ...exchange, code_verifier: 'wrong' })).status, 400);
  assert.equal((await tokenRequest({ ...exchange, resource: origin + '/other' })).status, 400);
  assert.equal((await tokenRequest({ ...exchange, redirect_uri: origin + '/other' })).status, 400);
  await transport.finishAuth(code);
  assert.equal((await tokenRequest(exchange)).status, 400);
  await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: provider }));
  t.after(() => client.close());
  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  assert.equal(names.length, new Set(names).size);
  for (const group of [
    'recognize_table',
    'edit_project_entry',
    'create_registry',
    'ask_catalog',
    'get_scan_layout',
    'export_package',
    'set_models',
  ])
    assert.ok(names.includes(group));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  assert.equal((await call('get_models')).recognition, 'test/vision');
  assert.deepEqual((await call('list_history')).items, []);
  assert.deepEqual((await call('list_registries')).items, []);
  await call('create_catalog_set', {
    project: 'Контроль',
    name: 'Материалы',
    requirements: [{ kind: 'Паспорт', number: '320', organization: 'Завод', batch: '' }],
  });
  const [set] = await call('list_catalog_sets', { project: 'Контроль' });
  assert.equal(
    (await call('assess_catalog_set', { project: 'Контроль', id: set.id }))[0].status,
    'Отсутствует',
  );
  const project = await call('create_project', { name: 'Контроль MCP' });
  const pack = project.rows.find((r: { kind: string }) => r.kind === 'pack');
  const edit = await call('edit_project_entry', {
    id: project.id,
    version: project.version,
    kind: 'work',
    values: { name: 'Монтаж' },
    links: { pack: [pack.id] },
  });
  const stale = await client.callTool({
    name: 'edit_project_entry',
    arguments: { id: project.id, version: project.version, kind: 'work', values: { name: 'устарело' } },
  });
  assert.equal(stale.isError, true);
  assert.equal((await call('project_readiness', { id: project.id }))[0].steps[0].work.id, edit.row.id);
  let uploaded = await call('upload_file_chunk', { base64: 'YWJj' });
  uploaded = await call('upload_file_chunk', { fileId: uploaded.fileId, offset: 3, base64: 'ZGVm' });
  assert.deepEqual(
    await call('upload_file_chunk', { fileId: uploaded.fileId, offset: 3, base64: 'ZGVm' }),
    uploaded,
  );
  await call('save_project', {
    id: project.id,
    version: edit.version,
    files: [
      { entry: edit.row.id, file: { name: 'original.txt', mimeType: 'text/plain', content: uploaded } },
    ],
  });
  const original = await call('get_project_file', { id: project.id, entry: edit.row.id });
  const part = await call('read_file_chunk', { fileId: original.fileId, length: 3 });
  assert.equal(part.base64, 'YWJj');
  assert.equal(
    (await call('read_file_chunk', { fileId: original.fileId, offset: part.nextOffset })).base64,
    'ZGVm',
  );
  const xlsx = await call('export_excel', {
    documents: [
      {
        name: 'Файл',
        document: {
          title: '',
          context: [],
          warnings: [],
          tables: [{ title: 'Лист', columns: ['№'], rows: [['01']], uncertainCells: [] }],
        },
      },
    ],
  });
  assert.equal((await call('read_file_chunk', { fileId: xlsx.fileId, length: 2 })).base64, 'UEs=');
  const old = tokens!;
  const refreshed = await tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: old.refresh_token!,
    resource: endpoint.href,
  });
  assert.equal(refreshed.status, 200);
  tokens = await refreshed.json();
  const check = (token: string) =>
    fetch(origin + '/mcp/api/config', { headers: { authorization: 'Bearer ' + token } });
  assert.equal((await check(old.access_token)).status, 401);
  assert.equal((await check(tokens!.access_token)).status, 200);
  const grants = await (await fetch(origin + '/api/mcp/connections', { headers: { cookie } })).json();
  assert.equal(grants.connections.length, 1);
  assert.equal(
    (
      await fetch(origin + '/api/mcp/connections/' + grants.connections[0].id, {
        method: 'DELETE',
        headers: { cookie, origin },
      })
    ).status,
    200,
  );
  assert.equal((await check(tokens!.access_token)).status, 401);
  assert.equal(
    (await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens!.refresh_token! })).status,
    400,
  );
});
