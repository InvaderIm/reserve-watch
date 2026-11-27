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
    // 4 с, не больше TCP-проверки: RESERVE ждёт ответ /vote 8 с, иначе при мёртвом MAIN голос — «нет ответа».
    httpStatus('https://stormpay.online/', 4000),
    httpStatus('https://api.stormpay.online/auth/v1/health', 4000),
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
    // Contabo отвечает 400 на пустое тело при content-type JSON (actions/stop, actions/start).
    body: method === 'POST' ? '{}' : undefined,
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

// Записи домена ведёт Cloudflare DNS (TTL 60 с, без прокси). Адрес в записях — «аренда»: StormFinance основной там,
// куда указывает домен; бот и фоновые задачи на другом сервере не работают.
// На RESERVE — только при выключенном в Contabo MAIN, иначе часть клиентов попадёт на вторую живую копию.
// На MAIN — только при живом и включённом MAIN; что запись на RESERVE уже остановлена, обеспечивает вызывающий.
const DOMAIN = 'stormpay.online';
const DNS_NAMES = [DOMAIN, `www.${DOMAIN}`, `api.${DOMAIN}`, `tma.${DOMAIN}`];
const DNS_TTL = 60;

async function cf(env, method, path, body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}${path}`, {
    method,
    headers: { authorization: `Bearer ${env.CF_DNS_TOKEN}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.success) throw new Error(`cloudflare ${method} ${path.split('?')[0]} ${r.status}`);
  return data.result;
}

async function aRecords(env) {
  const all = await cf(env, 'GET', `/dns_records?type=A&per_page=100`);
  return Object.fromEntries(DNS_NAMES.map((name) => [name, all.filter((rec) => rec.name === name)]));
}

const ips = (records) => Object.fromEntries(Object.entries(records).map(([name, list]) => [name, list.map((rec) => rec.content)]));
const pointsTo = (records, ip) => Object.values(records).every((list) => list.length === 1 && list[0].content === ip);

// dry_run проверяет всё (голос, Contabo, чтение записей) и ничего не меняет.
async function switchDns(env, to, dryRun) {
  const target = to === 'main' ? env.MAIN_IP : env.RESERVE_IP;
  // Сначала проверка MAIN: у мёртвого MAIN её соединения висят до таймаута, а Worker держит не больше 6 соединений сразу.
  const main = await probeMain(env);
  const [inst, before] = await Promise.all([
    contaboToken(env).then(async (token) => (await contabo(token, 'GET', `/compute/instances/${env.CONTABO_INSTANCE_ID}`)).data[0]),
    aRecords(env),
  ]);
  const ipOk = inst.ipConfig?.v4?.ip === env.MAIN_IP;
  const refused = !ipOk
    ? 'ip mismatch'
    : to === 'main'
      ? main.dead ? 'main dead' : inst.status !== 'running' ? 'main not running' : null
      : !main.dead ? 'main alive' : inst.status !== 'stopped' ? 'main not stopped' : null;
  const report = { to, target, status: inst.status, before: ips(before), main };
  if (dryRun) return json({ switched: false, dry_run: true, would_refuse: refused, ...report });
  if (refused) return json({ switched: false, refused, ...report }, 409);
  const stale = Object.values(before).flat().filter((rec) => rec.content !== target || rec.ttl !== DNS_TTL || rec.proxied);
  await Promise.all(stale.map((rec) => cf(env, 'PATCH', `/dns_records/${rec.id}`, { content: target, ttl: DNS_TTL, proxied: false })));
  const after = await aRecords(env);
  return json({ switched: pointsTo(after, target), ...report, after: ips(after) });
}

// Cron раз в 10 минут: MAIN, выключенный при переключении, включается сам — иначе возврат на MAIN не начнётся.
// Только когда аренда у RESERVE (все A-записи на RESERVE_IP) и MAIN в Contabo выключен. На включившемся MAIN
// StormFinance не стартует, пока домен указывает на RESERVE (stormfinance-hold, проверка аренды в rates-api).
async function powerOn(env, dryRun) {
  const [records, token] = await Promise.all([aRecords(env), contaboToken(env)]);
  const inst = (await contabo(token, 'GET', `/compute/instances/${env.CONTABO_INSTANCE_ID}`)).data[0];
  const refused = !pointsTo(records, env.RESERVE_IP)
    ? 'lease not on reserve'
    : inst.ipConfig?.v4?.ip !== env.MAIN_IP ? 'ip mismatch' : inst.status !== 'stopped' ? 'main not stopped' : null;
  const report = { status: inst.status, records: ips(records) };
  if (refused || dryRun) return { started: false, refused, dry_run: dryRun, ...report };
  await contabo(token, 'POST', `/compute/instances/${env.CONTABO_INSTANCE_ID}/actions/start`);
  return { started: true, ...report };
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (request.method === 'GET' && pathname === '/vote') {
      if (!(await authorized(request, env.VOTE_SECRET))) return json({ error: 'unauthorized' }, 401);
      const now = Date.now();
      return json({ observer: 'cloudflare', ts: now, colo: request.cf?.colo ?? null, main: await probeMain(env) });
    }

    // /fence и /dns?to=reserve — ключ RESERVE; /dns?to=main — отдельный ключ MAIN (возврат ведёт сам MAIN).
    if (request.method === 'POST' && (pathname === '/fence' || pathname === '/dns')) {
      const params = new URL(request.url).searchParams;
      const to = pathname === '/dns' ? params.get('to') || 'reserve' : null;
      if (to && to !== 'reserve' && to !== 'main') return json({ error: 'bad target' }, 400);
      if (!(await authorized(request, to === 'main' ? env.MAIN_SECRET : env.FENCE_SECRET))) return json({ error: 'unauthorized' }, 401);
      const dryRun = params.get('dry_run') === '1';
      try {
        return await (pathname === '/fence' ? fence(env, dryRun) : switchDns(env, to, dryRun));
      } catch (e) {
        return json({ fenced: false, switched: false, error: String(e.message || e) }, 502);
      }
    }

    // Только проверка того, что сделал бы cron (ключ RESERVE); включает MAIN только расписание.
    if (request.method === 'POST' && pathname === '/poweron') {
      if (!(await authorized(request, env.FENCE_SECRET))) return json({ error: 'unauthorized' }, 401);
      try {
        return json(await powerOn(env, true));
      } catch (e) {
        return json({ started: false, error: String(e.message || e) }, 502);
      }
    }

    return json({ error: 'not found' }, 404);
  },

  async scheduled(event, env) {
    console.log(JSON.stringify(await powerOn(env, false)));
  },
};
