// Наблюдатель автопереключения StormFinance (stormpay-j2u): второй голос из трёх.
// RESERVE каждую минуту спрашивает GET /vote; Worker в тот же момент сам проверяет MAIN из сети Cloudflare.
// Третий голос — функция Netlify (netlify/functions/vote.js), RESERVE спрашивает её напрямую.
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

// DNS StormFinance переводится на RESERVE только при выключенном в Contabo MAIN: иначе часть клиентов попадёт на вторую
// живую копию. Ключ GoDaddy действует на весь аккаунт, поэтому живёт здесь, а не на RESERVE; адрес назначения — RESERVE_IP.
const DOMAIN = 'stormpay.online';
const DNS_NAMES = ['@', 'www', 'api', 'tma'];

async function godaddy(env, method, name, body) {
  const r = await fetch(`https://api.godaddy.com/v1/domains/${DOMAIN}/records/A/${encodeURIComponent(name)}`, {
    method,
    headers: {
      authorization: `sso-key ${env.GODADDY_KEY}:${env.GODADDY_SECRET}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`godaddy ${method} ${name} ${r.status}`);
  return method === 'GET' ? r.json() : null;
}

async function aRecords(env) {
  const lists = await Promise.all(DNS_NAMES.map((name) => godaddy(env, 'GET', name)));
  return Object.fromEntries(DNS_NAMES.map((name, i) => [name, lists[i].map((rec) => rec.data)]));
}

const onReserve = (records, ip) => Object.values(records).every((v) => v.length === 1 && v[0] === ip);

// dry_run проверяет всё (голос, Contabo, чтение GoDaddy) и ничего не меняет — годится и при живом MAIN.
async function switchDns(env, dryRun) {
  // Сначала проверка MAIN: у мёртвого MAIN её соединения висят до таймаута, а Worker держит не больше 6 соединений сразу.
  const main = await probeMain(env);
  const [inst, before] = await Promise.all([
    contaboToken(env).then(async (token) => (await contabo(token, 'GET', `/compute/instances/${env.CONTABO_INSTANCE_ID}`)).data[0]),
    aRecords(env),
  ]);
  const ipOk = inst.ipConfig?.v4?.ip === env.MAIN_IP;
  const refused = !main.dead ? 'main alive' : !ipOk ? 'ip mismatch' : inst.status !== 'stopped' ? 'main not stopped' : null;
  if (dryRun) return json({ switched: false, dry_run: true, would_refuse: refused, status: inst.status, target: env.RESERVE_IP, before, main });
  if (refused) return json({ switched: false, refused, status: inst.status, before, main }, 409);
  const stale = DNS_NAMES.filter((name) => !(before[name].length === 1 && before[name][0] === env.RESERVE_IP));
  await Promise.all(stale.map((name) => godaddy(env, 'PUT', name, [{ data: env.RESERVE_IP, ttl: 600 }])));
  const after = await aRecords(env);
  return json({ switched: onReserve(after, env.RESERVE_IP), before, after });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (request.method === 'GET' && pathname === '/vote') {
      if (!(await authorized(request, env.VOTE_SECRET))) return json({ error: 'unauthorized' }, 401);
      const now = Date.now();
      return json({ observer: 'cloudflare', ts: now, colo: request.cf?.colo ?? null, main: await probeMain(env) });
    }

    if (request.method === 'POST' && (pathname === '/fence' || pathname === '/dns')) {
      if (!(await authorized(request, env.FENCE_SECRET))) return json({ error: 'unauthorized' }, 401);
      const dryRun = new URL(request.url).searchParams.get('dry_run') === '1';
      try {
        return await (pathname === '/fence' ? fence(env, dryRun) : switchDns(env, dryRun));
      } catch (e) {
        return json({ fenced: false, switched: false, error: String(e.message || e) }, 502);
      }
    }

    return json({ error: 'not found' }, 404);
  },
};
