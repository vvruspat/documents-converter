import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Request, Response } from 'express';
import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull as Client } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { passwordMatches } from '../auth.js';

export const scope = 'documents';
const secret = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const missingGrant = () => new InvalidGrantError('Grant expired, invalid or already used');
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
export function publicOrigin(value: string, production: boolean) {
  const url = new URL(value);
  if (
    url.href !== url.origin + '/' ||
    !(url.protocol === 'https:' || (!production && url.protocol === 'http:' && loopback.has(url.hostname)))
  )
    throw new Error('MCP_PUBLIC_URL must be an HTTPS origin (local HTTP is supported for development)');
  return url;
}

export class OAuthStore {
  readonly clients: string;
  readonly grants: string;
  readonly used: string;
  constructor(
    readonly db: Pool,
    ns: string,
  ) {
    this.clients = ns + '.mcp_clients';
    this.grants = ns + '.mcp_grants';
    this.used = ns + '.mcp_used_refresh';
  }
  ddl() {
    return `CREATE TABLE IF NOT EXISTS ${this.clients} (id text PRIMARY KEY, metadata jsonb NOT NULL);
      CREATE TABLE IF NOT EXISTS ${this.grants} (
        id uuid PRIMARY KEY, client text NOT NULL REFERENCES ${this.clients}, owner text NOT NULL, resource text NOT NULL,
        redirect text NOT NULL, challenge text NOT NULL, code text UNIQUE, access text UNIQUE, refresh text UNIQUE,
        created timestamptz NOT NULL DEFAULT now(), expires timestamptz NOT NULL, access_expires timestamptz);
      CREATE TABLE IF NOT EXISTS ${this.used} (hash text PRIMARY KEY, grant_id uuid NOT NULL REFERENCES ${this.grants} ON DELETE CASCADE);`;
  }
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

export function oauthProvider(
  store: OAuthStore,
  resource: URL,
  password: string,
  sessionSecret: string,
  authenticated: (req: Request) => boolean,
) {
  const { db, clients, grants, used } = store;
  const signingKey = sessionSecret || secret();
  const hmac = (value: string) => createHmac('sha256', signingKey).update(value).digest('base64url');
  const owner = hmac('mcp-owner\0' + password);
  const cookie = 'dc_mcp_consent';
  const cookieOptions = {
    secure: resource.protocol === 'https:',
    httpOnly: true,
    sameSite: 'strict' as const,
    path: '/mcp-consent',
  };
  const checkResource = (url?: URL) => {
    if (url && url.href !== resource.href) throw new InvalidTargetError('Unknown MCP resource');
  };
  const checkScopes = (scopes?: string[]) => {
    if (scopes?.some((s) => s !== scope)) throw new InvalidScopeError('Unknown MCP scope');
  };
  const credentials = (client: Client) =>
    client.token_endpoint_auth_method === 'none'
      ? client
      : { ...client, client_secret: hmac('mcp-client\0' + client.client_id) };
  const tokenPair = () => ({
    access_token: secret(),
    refresh_token: secret(),
    token_type: 'Bearer',
    expires_in: 3600,
    scope,
  });
  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        const { rows } = await db.query(`SELECT metadata FROM ${clients} WHERE id=$1`, [id]);
        return rows[0] && credentials(rows[0].metadata);
      },
      async registerClient(metadata) {
        if (
          !metadata.redirect_uris.length ||
          metadata.redirect_uris.length > 16 ||
          metadata.redirect_uris.some((raw) => {
            const url = new URL(raw);
            return (
              url.hash ||
              url.username ||
              url.password ||
              !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback.has(url.hostname)))
            );
          })
        )
          throw new InvalidClientMetadataError('Use an HTTPS or local loopback HTTP callback');
        if (
          !['none', 'client_secret_post'].includes(
            metadata.token_endpoint_auth_method ?? 'client_secret_post',
          )
        )
          throw new InvalidClientMetadataError('Unsupported token endpoint authentication method');
        const client = {
          ...metadata,
          client_secret: undefined,
          client_id: randomUUID(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        await db.query(`INSERT INTO ${clients} VALUES ($1,$2)`, [client.client_id, client]);
        return credentials(client);
      },
    },
    async authorize(client, params, res) {
      checkResource(params.resource);
      checkScopes(params.scopes);
      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge))
        throw new InvalidRequestError('Invalid S256 challenge');
      const nonce = secret();
      const pending = Buffer.from(
        JSON.stringify({
          id: randomUUID(),
          client: client.client_id,
          state: params.state,
          redirect: params.redirectUri,
          challenge: params.codeChallenge,
          until: Date.now() + 10 * 60_000,
        }),
      ).toString('base64url');
      res.cookie(cookie, nonce, { ...cookieOptions, maxAge: 10 * 60_000 });
      const proof = hmac([owner, resource.href, nonce, pending].join('.'));
      const name = client.client_name || 'MCP-клиент';
      res.set({
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' " +
          new URL(params.redirectUri).origin +
          "; frame-ancestors 'none'; base-uri 'none'",
      });
      res.type('html')
        .send(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Подключение к Документам</title><style>body{font:17px/1.5 system-ui;max-width:34rem;margin:8vh auto;padding:1.5rem;color:#182332}input,button{font:inherit;padding:.55rem}input{display:block;margin:.5rem 0 1rem}code{overflow-wrap:anywhere}</style>
        <h1>Подключение к Документам</h1><p>Клиент <strong>${escapeHtml(name)}</strong> запрашивает доступ ко всем проектам. Он сможет читать, загружать, изменять и удалять документы, запускать платное распознавание и менять настройки моделей.</p>
        <p>Адрес возврата<br><code>${escapeHtml(params.redirectUri)}</code></p>
        <form method="post" action="/mcp-consent"><input type="hidden" name="pending" value="${pending}"><input type="hidden" name="proof" value="${proof}">
        ${authenticated(res.req) ? '' : '<label>Пароль приложения<input type="password" name="password" autocomplete="current-password" required></label>'}
        <button name="decision" value="allow">Разрешить доступ</button> <button name="decision" value="deny" formnovalidate>Отказать</button></form></html>`);
    },
    async challengeForAuthorizationCode(client, code) {
      const { rows } = await db.query(
        `SELECT challenge FROM ${grants} WHERE code=$1 AND client=$2 AND owner=$3 AND expires>now() AND resource=$4`,
        [digest(code), client.client_id, owner, resource.href],
      );
      if (!rows.length) throw missingGrant();
      return rows[0].challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, target) {
      checkResource(target);
      const pair = tokenPair();
      const result = await db.query(
        `UPDATE ${grants} SET code=NULL, access=$1, refresh=$2,
        access_expires=now()+interval '1 hour', expires=now()+interval '30 days'
        WHERE code=$3 AND client=$4 AND redirect=$5 AND expires>now() AND owner=$6 AND resource=$7`,
        [
          digest(pair.access_token),
          digest(pair.refresh_token),
          digest(code),
          client.client_id,
          redirect,
          owner,
          resource.href,
        ],
      );
      if (!result.rowCount) throw missingGrant();
      return pair;
    },
    async exchangeRefreshToken(client, token, scopes, target) {
      checkResource(target);
      checkScopes(scopes);
      const pair = tokenPair();
      const hash = digest(token);
      const conn = await db.connect();
      try {
        await conn.query('BEGIN');
        const rotated = await conn.query(
          `UPDATE ${grants} SET access=$1, refresh=$2, access_expires=LEAST(expires,now()+interval '1 hour')
          WHERE refresh=$3 AND client=$4 AND owner=$5 AND resource=$6 AND expires>now() RETURNING id,extract(epoch from access_expires-now()) AS lifetime`,
          [
            digest(pair.access_token),
            digest(pair.refresh_token),
            hash,
            client.client_id,
            owner,
            resource.href,
          ],
        );
        if (rotated.rowCount) {
          await conn.query(`INSERT INTO ${used} VALUES ($1,$2)`, [hash, rotated.rows[0].id]);
          pair.expires_in = Math.floor(Number(rotated.rows[0].lifetime));
        } else {
          await conn.query(
            `DELETE FROM ${grants} WHERE client=$1 AND id IN (SELECT grant_id FROM ${used} WHERE hash=$2)`,
            [client.client_id, hash],
          );
        }
        await conn.query('COMMIT');
        if (!rotated.rowCount) throw missingGrant();
        return pair;
      } catch (error) {
        await conn.query('ROLLBACK');
        throw error;
      } finally {
        conn.release();
      }
    },
    async verifyAccessToken(token) {
      const { rows } = await db.query(
        `SELECT id,client,access_expires FROM ${grants} WHERE access=$1 AND owner=$2 AND resource=$3 AND access_expires>now()`,
        [digest(token), owner, resource.href],
      );
      if (!rows.length) throw new InvalidTokenError('Access token expired or revoked');
      return {
        token,
        clientId: rows[0].client,
        scopes: [scope],
        resource,
        expiresAt: rows[0].access_expires.getTime() / 1000,
        extra: { grant: rows[0].id },
      };
    },
    async revokeToken(client, request) {
      await db.query(`DELETE FROM ${grants} WHERE client=$1 AND (access=$2 OR refresh=$2)`, [
        client.client_id,
        digest(request.token),
      ]);
    },
  };
  async function consent(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store');
    const { pending, proof, decision } = req.body ?? {};
    const nonce = req.cookies[cookie];
    if (
      req.get('origin') !== resource.origin ||
      typeof nonce !== 'string' ||
      typeof pending !== 'string' ||
      typeof proof !== 'string' ||
      !passwordMatches(proof, hmac([owner, resource.href, nonce, pending].join('.')))
    ) {
      res.status(403).send('Запустите подключение заново.');
      return;
    }
    const data = JSON.parse(Buffer.from(pending, 'base64url').toString());
    if (data.until <= Date.now() || !['allow', 'deny'].includes(decision)) {
      res.status(400).send('Запустите подключение заново.');
      return;
    }
    const callback = new URL(data.redirect);
    if (decision === 'allow') {
      if (
        !authenticated(req) &&
        !(typeof req.body.password === 'string' && passwordMatches(req.body.password, password))
      ) {
        res.status(401).send('Неверный пароль. Вернитесь назад и повторите ввод.');
        return;
      }
      const code = secret();
      await db.query(`DELETE FROM ${grants} WHERE expires<=now()`);
      const inserted = await db.query(
        `INSERT INTO ${grants} (id,client,owner,resource,redirect,challenge,code,expires)
        VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '5 minutes') ON CONFLICT DO NOTHING`,
        [data.id, data.client, owner, resource.href, data.redirect, data.challenge, digest(code)],
      );
      if (!inserted.rowCount) {
        res.status(400).send('Запрос уже обработан.');
        return;
      }
      callback.searchParams.set('code', code);
    } else callback.searchParams.set('error', 'access_denied');
    if (data.state) callback.searchParams.set('state', data.state);
    res.clearCookie(cookie, cookieOptions).redirect(303, callback.href);
  }
  async function connections() {
    return (
      await db.query(
        `SELECT g.id,c.metadata->>'client_name' AS name,g.redirect,g.created,g.expires
      FROM ${grants} g JOIN ${clients} c ON c.id=g.client WHERE owner=$1 AND resource=$2 AND expires>now() ORDER BY created DESC`,
        [owner, resource.href],
      )
    ).rows;
  }
  async function disconnect(id: string) {
    await db.query(`DELETE FROM ${grants} WHERE id=$1 AND owner=$2 AND resource=$3`, [
      id,
      owner,
      resource.href,
    ]);
  }
  return { provider, consent, connections, disconnect };
}
