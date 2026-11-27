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

// Ключи Contabo живут только здесь, а не на RESERVE: Worker выключает MAIN, только если сам видит его мёртвым
// и адрес сервера в Contabo совпадает с MAIN_IP. Взломанный RESERVE не может выключить живой MAIN.
async function contaboToken(env) {
  const r = await fetch('https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: env.CONTABO_CLIENT_ID,
      client_secret: env.CONTABO_CLIENT_SECRET,
      username: env.CONTABO_API_USER,
      password: env.CONTABO_API_PASSWORD,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`contabo auth ${r.status}`);
  return (await r.json()).access_token;
}

async function contabo(token, method, path) {
  const r = await fetch(`https://api.contabo.com/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'x-request-id': crypto.randomUUID(), 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`contabo ${method} ${path} ${r.status}`);
  return r.json();
}

async function fence(env, dryRun) {
  const main = await probeMain(env);
  if (!main.dead) return json({ fenced: false, refused: 'main alive', main }, 409);
  const token = await contaboToken(env);
  const instance = async () => (await contabo(token, 'GET', `/compute/instances/${env.CONTABO_INSTANCE_ID}`)).data[0];
  let inst = await instance();
  if (inst.ipConfig?.v4?.ip !== env.MAIN_IP) return json({ fenced: false, refused: 'ip mismatch', status: inst.status }, 409);
  if (inst.status === 'stopped') return json({ fenced: true, status: inst.status, main });
  if (dryRun) return json({ fenced: false, dry_run: true, would_stop: true, status: inst.status, main });
  await contabo(token, 'POST', `/compute/instances/${env.CONTABO_INSTANCE_ID}/actions/stop`);
  for (let i = 0; i < 6 && inst.status !== 'stopped'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    inst = await instance();
  }
  // RESERVE повторяет запрос, пока не получит fenced: true.
  return json({ fenced: inst.status === 'stopped', status: inst.status, main });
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

    if (request.method === 'POST' && pathname === '/fence') {
      if (!(await authorized(request, env.FENCE_SECRET))) return json({ error: 'unauthorized' }, 401);
      const dryRun = new URL(request.url).searchParams.get('dry_run') === '1';
      try {
        return await fence(env, dryRun);
      } catch (e) {
        return json({ fenced: false, error: String(e.message || e) }, 502);
      }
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
