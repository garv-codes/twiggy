import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  createApiApp,
  createDatabase,
  seedDatabase,
} from '../apps/api/dist/index.js';
import { createTwiggyMcpServer } from '../apps/mcp/dist/index.js';

let initPromise;

async function getApp() {
  if (!initPromise) {
    initPromise = (async () => {
      const db = await createDatabase();
      const existing = await db.query('SELECT COUNT(*)::text AS count FROM restaurants');
      if (Number(existing.rows[0]?.count ?? 0) === 0) {
        await seedDatabase(db);
      }

      const root = express();
      root.use(cors());
      root.use(express.json());

      // Mount /mcp with per-request Bearer auth verified against the Commerce API
      root.post('/mcp', async (req, res) => {
        const auth = req.headers.authorization;
        const parts = auth ? auth.split(' ') : [];
        const token =
          parts.length === 2 && parts[0].toLowerCase() === 'bearer'
            ? parts[1].trim()
            : '';

        if (!token) {
          res.status(401).json({
            error: {
              code: 'UNAUTHORIZED',
              message: 'Missing Authorization: Bearer <token> header for /mcp.',
            },
          });
          return;
        }

        const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol ?? 'https')
          .split(',')[0]
          .trim();
        const apiUrl =
          process.env.TWIGGY_API_URL ?? `${proto}://${req.headers.host}`;

        const check = await fetch(`${apiUrl}/api/profile`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!check.ok) {
          res.status(401).json({
            error: {
              code: 'UNAUTHORIZED',
              message: 'Invalid or expired bearer token.',
            },
          });
          return;
        }

        const mcpServer = createTwiggyMcpServer(apiUrl, token);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });

        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (err) {
          console.error('[mcp] request handling error:', err);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal MCP server error' },
              id: null,
            });
          }
        }
      });

      root.get('/mcp', (_req, res) => {
        res.status(405).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Stateless Streamable HTTP MCP server: use POST /mcp.' },
          id: null,
        });
      });

      root.delete('/mcp', (_req, res) => {
        res.status(405).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Session termination not needed in stateless mode.' },
          id: null,
        });
      });

      // Mount Commerce API (/health, /api/*)
      root.use(createApiApp(db));
      return root;
    })();
  }
  return initPromise;
}

export default async function handler(req, res) {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (err) {
    initPromise = undefined;
    console.error('[vercel] handler error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Server initialization failed',
      },
    });
  }
}
