#!/usr/bin/env node
/**
 * MOJAQ MCP server (read-only).
 *
 * Exposes your MOJAQ-monitored app to an AI assistant (Claude Desktop, Claude
 * Code, Cursor, ...) as a set of read-only tools. The AI can ask what broke,
 * search errors and logs, look at deploys and uptime, and correlate across all
 * of them — but it can never mutate anything.
 *
 * Config (env):
 *   MOJAQ_API_KEY   (required)  your MOJAQ API key
 *   MOJAQ_API_URL   (optional)  default https://api.mojaq.com
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_URL = (process.env.MOJAQ_API_URL || 'https://api.mojaq.com').replace(/\/+$/, '');
const API_KEY = process.env.MOJAQ_API_KEY;

// Note: we intentionally do NOT exit when MOJAQ_API_KEY is unset. The server must
// still start and answer introspection (initialize / tools/list) so MCP clients and
// registries can list its tools without credentials. The key is required only when a
// tool is actually invoked (checked in apiGet below).

async function apiGet(path, params = {}) {
  if (!API_KEY) {
    throw new Error('MOJAQ_API_KEY is not set. Add it to this server\'s "env" in your MCP client config — get a key at https://mojaq.com/app/api-keys');
  }
  const url = new URL(API_URL + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    headers: { 'x-api-key': API_KEY, 'user-agent': 'mcp-server-mojaq/1.0' },
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`MOJAQ API ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const ok = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (e) {
    return fail(e);
  }
};

const server = new McpServer({ name: 'mojaq', version: '1.0.0' });

server.tool(
  'project_summary',
  'High-level snapshot of the MOJAQ-monitored app: uptime monitors and their status, open incidents, recent deploys, recent root-cause hints, heartbeat count and 24h log volume. Start here.',
  wrap(() => apiGet('/v1/summary')),
);

server.tool(
  'get_timeline',
  'Unified chronological feed of everything that happened across all tools: deploys, incidents, feature-flag changes and AI root-cause hints. Use this to answer "what changed / what happened recently".',
  { since_hours: z.number().int().min(1).max(720).optional().describe('Look-back window in hours (default 168 = 7 days)'), limit: z.number().int().min(1).max(200).optional() },
  wrap(({ since_hours, limit }) => apiGet('/v1/timeline', { since_hours, limit })),
);

server.tool(
  'explain_recent_regression',
  'Return the timeline for the last N hours (default 2) so you can reason about what likely caused a recent regression: which deploy, flag change or incident lines up with the problem.',
  { since_hours: z.number().int().min(1).max(72).optional() },
  wrap(({ since_hours }) => apiGet('/v1/timeline', { since_hours: since_hours ?? 2, limit: 100 })),
);

server.tool(
  'query_logs',
  'Search the app logs (EU-stored). Filter by free-text, level and service over a time window.',
  {
    q: z.string().optional().describe('Free-text to match in the log message'),
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).optional(),
    service: z.string().optional(),
    since_minutes: z.number().int().min(1).max(10080).optional().describe('Look-back in minutes (default 60)'),
    limit: z.number().int().min(1).max(500).optional(),
  },
  wrap(({ q, level, service, since_minutes, limit }) => apiGet('/v1/logs/query', { q, level, service, since_minutes, limit })),
);

server.tool(
  'get_deploys',
  'List recent deployments recorded in MOJAQ (version, environment, commit, time).',
  wrap(() => apiGet('/v1/deploys')),
);

server.tool(
  'uptime_status',
  'List the uptime monitors and their current status.',
  wrap(() => apiGet('/v1/monitors')),
);

server.tool(
  'search_errors',
  'List recent error-tracking events (Sentry-compatible) for the app.',
  wrap(() => apiGet('/v1/errors/events')),
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('mcp-server-mojaq: ready (read-only) against ' + API_URL);
