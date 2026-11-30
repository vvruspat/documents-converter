import express, { type Express, type RequestHandler, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import path from 'node:path';
import { z } from 'zod';
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppConfig } from '../app.js';
import type { ConversionStore } from '../history.js';
import { oauthProvider, publicOrigin, scope } from './oauth.js';
import { TransferFiles } from './files.js';
import { toolServer } from './tools.js';

export function installMcp(
  app: Express,
  api: Router,
  config: AppConfig,
  store: ConversionStore,
  authenticated: (req: express.Request) => boolean,
  requireSession: RequestHandler,
) {
  if (!config.mcpPublicUrl) {
    app.get('/api/mcp/connections', requireSession, (_req, res) => {
      res.json({ url: null, connections: [] });
    });
    app.all('/mcp', (_req, res) => {
      res.status(503).json({ error: 'Задайте MCP_PUBLIC_URL для подключения MCP.' });
    });
    return;
  }
  const issuer = publicOrigin(config.mcpPublicUrl, config.production);
  const resource = new URL('/mcp', issuer);
  const oauth = oauthProvider(store.oauth, resource, config.password, config.sessionSecret, authenticated);
  const bearer = requireBearerAuth({
    verifier: oauth.provider,
    requiredScopes: [scope],
    expectedResource: resource,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
  });
  const files = new TransferFiles(path.resolve(config.dataDir ?? '.local/data', 'mcp-transfers'));
  app.use(['/authorize', '/mcp-consent'], (req, res, next) => {
    if (req.get('host') !== issuer.host) {
      res.status(400).send('Откройте подключение на основном адресе приложения.');
      return;
    }
    next();
  });
  app.use(
    mcpAuthRouter({
      provider: oauth.provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: 'Документы',
      scopesSupported: [scope],
    }),
  );
  app.post(
    '/mcp-consent',
    rateLimit({ windowMs: 15 * 60_000, limit: 10, skipSuccessfulRequests: true }),
    express.urlencoded({ extended: false, limit: '24kb' }),
    oauth.consent,
  );
  app.get('/api/mcp/connections', requireSession, async (_req, res) => {
    res.json({ url: resource.href, connections: await oauth.connections() });
  });
  app.delete('/api/mcp/connections/:id', requireSession, async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: 'Некорректное подключение.' });
      return;
    }
    await oauth.disconnect(id.data);
    res.json({ ok: true });
  });
  app.use(
    '/mcp',
    (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (req.headers.origin && req.headers.origin !== issuer.origin) {
        res.status(403).json({ error: 'Запрос с другого сайта запрещён.' });
        return;
      }
      next();
    },
    bearer,
  );
  // The bridge uses a fixed loopback destination and the same protected business router.
  // Browser session and OAuth management endpoints are deliberately outside that router.
  app.use('/mcp/api', api);
  app.post('/mcp', express.json({ limit: '18mb' }), async (req, res) => {
    const server = toolServer({
      base: `http://127.0.0.1:${req.socket.localPort}/mcp/api`,
      authorization: 'Bearer ' + req.auth!.token,
      grant: String(req.auth!.extra!.grant),
      files,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST').sendStatus(405);
  });
}
