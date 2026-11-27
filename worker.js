// Наблюдатель автопереключения StormFinance (stormpay-j2u): второй голос из трёх.
// RESERVE каждую минуту спрашивает GET /vote; Worker в тот же момент сам проверяет MAIN из сети Cloudflare.
// GitHub Actions сдаёт свой голос через POST /gh-vote, он хранится в KV (лимит бесплатных записей KV —
// 1000 в сутки, поэтому голос Cloudflare не пишется в KV, а считается на запрос).
// «MAIN мёртв» = не открываются ни TCP 22, ни TCP 443 по IP: падение одного сайта не повод выключать весь сервер.
import { connect } from 'cloudflare:sockets';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function authorized(request, secret) {
  const got = new TextEncoder().encode(request.headers.get('authorization') || '');
  const want = new TextEncoder().encode(`Bearer ${secret}`);
  return Boolean(secret) && got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want);
}

async function tcpOpen(hostname, port, ms = 5000) {
  let socket;
  try {
    socket = connect({ hostname, port });
    await Promise.race([socket.opened, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
    return true;
  } catch {
    return false;
  } finally {
    socket?.close().catch(() => {});
  }
}

async function httpStatus(url, ms = 8000) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(ms), cf: { cacheTtl: 0 } });
    return r.status;
  } catch {
    return 0;
  }
}

async function probeMain(env) {
  const [tcp22, tcp443, site, api] = await Promise.all([
    tcpOpen(env.MAIN_IP, 22),
    tcpOpen(env.MAIN_IP, 443),
    // Только для отчёта: после переключения DNS эти адреса смотрят уже на RESERVE.
    httpStatus('https://stormpay.online/'),
    httpStatus('https://api.stormpay.online/auth/v1/health'),
  ]);
  return { tcp22, tcp443, site, api, dead: !tcp22 && !tcp443 };
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (request.method === 'GET' && pathname === '/vote') {
      if (!(await authorized(request, env.VOTE_SECRET))) return json({ error: 'unauthorized' }, 401);
      const [main, gh] = await Promise.all([probeMain(env), env.VOTES.get('gh', 'json')]);
      const now = Date.now();
      return json({
        observer: 'cloudflare',
        ts: now,
        colo: request.cf?.colo ?? null,
        main,
        gh: gh ? { ...gh, age_s: Math.round((now - gh.ts) / 1000) } : null,
      });
    }

    if (request.method === 'POST' && pathname === '/gh-vote') {
      if (!(await authorized(request, env.GH_SECRET))) return json({ error: 'unauthorized' }, 401);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'bad json' }, 400);
      }
      const keys = ['dead', 'tcp22', 'tcp443'];
      if (!body || keys.some((k) => typeof body[k] !== 'boolean')) return json({ error: 'bad vote' }, 400);
      const vote = Object.fromEntries(keys.map((k) => [k, body[k]]));
      await env.VOTES.put('gh', JSON.stringify({ ...vote, ts: Date.now() }));
      return json({ ok: true });
    }

    return json({ error: 'not found' }, 404);
  },
};
