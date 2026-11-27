// Третий голос автопереключения StormFinance (stormpay-j2u): Netlify, сеть Amazon — не Cloudflare.
// RESERVE каждую минуту спрашивает GET /.netlify/functions/vote; функция в тот же момент проверяет MAIN.
// По расписанию не запускается: голос считается на запрос, как у Worker, — дешевле и всегда свежий.
// «MAIN мёртв» = не открываются ни TCP 22, ни TCP 443 по IP.
const net = require('node:net');
const crypto = require('node:crypto');

const json = (body, statusCode = 200) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});

function authorized(header, secret) {
  const got = Buffer.from(header || '');
  const want = Buffer.from(`Bearer ${secret}`);
  return Boolean(secret) && got.length === want.length && crypto.timingSafeEqual(got, want);
}

function tcpOpen(host, port, ms = 5000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return json({ error: 'not found' }, 404);
  if (!authorized(event.headers.authorization, process.env.VOTE_SECRET)) return json({ error: 'unauthorized' }, 401);
  const ip = process.env.MAIN_IP;
  const [tcp22, tcp443] = await Promise.all([tcpOpen(ip, 22), tcpOpen(ip, 443)]);
  return json({
    observer: 'netlify',
    ts: Date.now(),
    region: process.env.AWS_REGION || null,
    main: { tcp22, tcp443, dead: !tcp22 && !tcp443 },
  });
};
