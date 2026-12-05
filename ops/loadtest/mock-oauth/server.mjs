import http from 'node:http';

/** @typedef {{status:number, headers?:Record<string,string>, body?:object}} Reply */

// 저장소 없이 subject 를 code·access token 에 그대로 싣는다 — 재시작·재시도해도 같은 subject 는 같은 계정이 된다
const SUBJECT = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_LIFETIME_SECONDS = 3600;

const invalid = (status, error) => ({ status, body: { error } });

/** 요청 하나 → 응답. 이 서버의 프로토콜 지식은 여기에만 있다. */
export function planOAuth({ method, url, authorization, form }) {
  const { pathname, searchParams } = new URL(url, 'http://mock');

  if (method === 'GET' && pathname === '/oauth/authorize') {
    const subject = searchParams.get('login_hint');
    const redirectUri = searchParams.get('redirect_uri');
    if (!SUBJECT.test(subject ?? '')) return invalid(400, 'login_hint must match [A-Za-z0-9_-]{1,64}');
    if (!URL.canParse(redirectUri ?? '')) return invalid(400, 'invalid redirect_uri');
    const location = new URL(redirectUri);
    location.searchParams.set('code', subject);
    if (searchParams.has('state')) location.searchParams.set('state', searchParams.get('state'));
    return { status: 302, headers: { location: location.href } };
  }

  if (method === 'POST' && pathname === '/oauth/token') {
    const params = new URLSearchParams(form);
    if (params.get('grant_type') !== 'authorization_code') return invalid(400, 'unsupported_grant_type');
    if (!SUBJECT.test(params.get('code') ?? '')) return invalid(400, 'invalid_grant');
    return { status: 200, body: { access_token: params.get('code'), token_type: 'Bearer', expires_in: TOKEN_LIFETIME_SECONDS } };
  }

  if (method === 'GET' && pathname === '/oauth/userinfo') {
    const subject = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
    if (!SUBJECT.test(subject ?? '')) return invalid(401, 'invalid_token');
    return { status: 200, body: { sub: subject, email: `${subject}@loadtest.invalid` } };
  }

  return invalid(404, 'not_found');
}

async function readText(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function handle(req, res) {
  const reply = planOAuth({ method: req.method, url: req.url, authorization: req.headers.authorization, form: await readText(req) });
  if (reply.status >= 400) console.error(`${reply.status} ${req.method} ${req.url}: ${reply.body.error}`);
  const headers = reply.body ? { 'content-type': 'application/json', ...reply.headers } : reply.headers;
  res.writeHead(reply.status, headers).end(reply.body ? JSON.stringify(reply.body) : undefined);
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8091);
  http.createServer(handle).listen(port, () => console.log(`mock-oauth on :${port}`));
}
