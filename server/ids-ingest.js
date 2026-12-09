import { createServer } from 'node:http';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { z } from 'zod';
import { dirname, basename, isAbsolute } from 'node:path';
import { idsEventInput } from './security-center.js';

export const externalIdsEventInput = z.discriminatedUnion('source', [
  idsEventInput.extend({ source: z.literal('waf'), kind: z.literal('waf_match'), route: z.literal('/waf') }),
  idsEventInput.extend({ source: z.literal('nginx'), kind: z.literal('rate_limit'),
    route: z.enum(['/nginx/api', '/nginx/webhooks', '/nginx/connections']), rule_ids: z.array(z.number()).length(0) }),
]);

// No TCP port or public Express route: only permitted local users can submit.
export async function startIdsIngest({ path, record, logger = console, directory = '/run/keynest-ids' }) {
  if (!path) return null;
  if (process.platform === 'win32' || !isAbsolute(path) || dirname(path) !== directory || !/^[a-z0-9-]+\.sock$/.test(basename(path)))
    throw new Error('IDS_SOCKET must be inside /run/keynest-ids/ on Linux.');
  try {
    const old = await lstat(path);
    if (!old.isSocket() || old.uid !== process.getuid()) throw new Error('Unsafe existing IDS socket.');
    await unlink(path);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'POST' || req.url !== '/events' || req.headers['content-type'] !== 'application/json') {
      res.writeHead(404).end('{"ok":false}'); return;
    }
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) { res.writeHead(413).end('{"ok":false}'); req.destroy(); return; }
        chunks.push(chunk);
      }
      const events = z.array(externalIdsEventInput).min(1).max(100)
        .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      await record(events);
      res.end('{"ok":true}');
    } catch (error) {
      const invalid = error instanceof z.ZodError || error instanceof SyntaxError;
      res.writeHead(invalid ? 400 : 503).end('{"ok":false}');
      if (!invalid) logger.error('IDS log ingestion deferred; check storage and security migrations 061/062.');
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  await chmod(path, 0o660);
  return { async close() { await new Promise(resolve => server.close(resolve)); await unlink(path).catch(() => {}); } };
}
