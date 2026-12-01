import type { NextRequest } from 'next/server';

// The browser only talks to the dashboard origin; this handler forwards /api/* to the HookFlow API.
// The session cookie therefore belongs to the dashboard origin and no CORS is needed.
export const dynamic = 'force-dynamic';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'content-encoding',
]);

async function forward(req: NextRequest, path: string[]): Promise<Response> {
  const base = process.env.API_URL ?? 'http://localhost:3000';
  const target = `${base}/${path.join('/')}${req.nextUrl.search}`;
  const headers = new Headers();
  for (const name of ['cookie', 'content-type', 'idempotency-key']) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? await req.arrayBuffer() : undefined,
      redirect: 'manual',
      cache: 'no-store',
    });
    const out = new Headers();
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name) && name !== 'set-cookie') out.set(name, value);
    });
    for (const cookie of upstream.headers.getSetCookie()) out.append('set-cookie', cookie);
    return new Response(upstream.status === 204 ? null : upstream.body, {
      status: upstream.status,
      headers: out,
    });
  } catch {
    return Response.json(
      { title: 'API unreachable', status: 502, detail: 'The HookFlow API did not respond' },
      { status: 502, headers: { 'content-type': 'application/problem+json' } },
    );
  }
}

type Ctx = { params: Promise<{ path: string[] }> };
const handler = async (req: NextRequest, ctx: Ctx): Promise<Response> =>
  forward(req, (await ctx.params).path);

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
