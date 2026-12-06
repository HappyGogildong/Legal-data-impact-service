// core 가 mock-oauth 에 붙어 떠 있을 때 실행한다: node ops/loadtest/mock-oauth/verify.mjs [coreUrl] [dbContainer] — docs/backend/observability.md §5.3
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const [coreUrl = 'http://localhost:18080', dbContainer = 'lia-loadtest-db-1'] = process.argv.slice(2);

const sql = query => execFileSync('docker', ['exec', dbContainer, 'psql', '-U', 'lia', '-d', 'lia', '-At', '-c', query], { encoding: 'utf8' }).trim();

function client() {
  const cookies = new Map();
  async function request(url, { headers = {}, ...init } = {}) {
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const res = await fetch(new URL(url, coreUrl), { redirect: 'manual', ...init, headers: { ...headers, ...(cookie && { cookie }) } });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (/max-age=0/i.test(line) || value === '') cookies.delete(name); else cookies.set(name, value);
    }
    return res;
  }
  const json = (method, url, body) => request(url, {
    method, body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(cookies.has('XSRF-TOKEN') && { 'x-xsrf-token': cookies.get('XSRF-TOKEN') }) },
  });
  return { request, json, cookies };
}

async function login(subject) {
  const user = client();
  const start = await user.request('/oauth2/authorization/google');
  assert.equal(start.status, 302, 'core redirects to the authorization endpoint');
  const authorizeUrl = new URL(start.headers.get('location'));
  authorizeUrl.searchParams.set('login_hint', subject);
  const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(authorize.status, 302, `mock-oauth authorizes ${subject}`);
  const callback = await user.request(authorize.headers.get('location'));
  assert.equal(callback.status, 302, 'callback redirects');
  assert.match(callback.headers.get('location'), /\/login\/done$/, `login succeeds for ${subject}, not an error landing`);
  assert.ok(user.cookies.has('JSESSIONID'), 'session cookie issued');
  return user;
}

const userIdOf = subject => sql(`select user_id from accounts where provider = 'google' and provider_id = '${subject}'`);

const anonymous = await client().request('/api/v1/account');
assert.equal(anonymous.status, 401, 'anonymous account call is 401');
console.log('anonymous GET /api/v1/account -> 401');

const users = {};
for (const subject of ['user-1', 'user-2']) {
  users[subject] = await login(subject);
  const account = await users[subject].request('/api/v1/account');
  assert.equal(account.status, 200, `${subject} is logged in`);
  console.log(`${subject}: GET /api/v1/account -> ${account.status} ${await account.text()} user_id=${userIdOf(subject)}`);
}
assert.ok(userIdOf('user-1') && userIdOf('user-2'), 'both subjects have accounts');
assert.notEqual(userIdOf('user-1'), userIdOf('user-2'), 'distinct subjects map to distinct accounts');

const before = userIdOf('user-1');
await login('user-1');
assert.equal(userIdOf('user-1'), before, 're-login of the same subject reuses the account');
assert.equal(sql(`select count(*) from accounts where provider = 'google' and provider_id = 'user-1'`), '1');
console.log(`user-1 re-login -> same user_id ${before}`);

const user = users['user-1'];
const csrfMissing = await user.request('/api/v1/consents/profile', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"over14":true}' });
assert.equal(csrfMissing.status, 403, 'a write without the CSRF header is rejected');
assert.ok(user.cookies.has('XSRF-TOKEN'), 'XSRF-TOKEN cookie issued');
const consent = await user.json('PUT', '/api/v1/consents/profile', { over14: true });
assert.equal(consent.status, 200, 'profile consent with CSRF header');
const profile = await user.json('PUT', '/api/v1/profile', { purposes: ['생활·주거'], age: 34, housingType: '전세', regionSido: '서울특별시' });
assert.equal(profile.status, 200, 'profile update with CSRF header');
console.log(`user-1: PUT consent -> ${consent.status}, PUT /api/v1/profile -> ${profile.status} ${await profile.text()}`);

const startedAt = sql('select now()');
// 시행중본(기준선)이 적재된 개정 법령이어야 Layer B 가 돈다 — 「주택법」은 BASELINE_NOT_LOADED
const analysis = await user.json('POST', '/api/v1/analyses', { query: '「공공주택 특별법」 나는 뭐가 달라지나요?' });
const analysisBody = await analysis.text();
assert.equal(analysis.status, 200, `analysis succeeds: ${analysisBody.slice(0, 300)}`);
let personalized = '0';
for (let attempt = 0; attempt < 10 && personalized === '0'; attempt++) {
  await sleep(500);   // llm_calls 는 비동기 기록 대기열로 쓰인다
  personalized = sql(`select count(*) from llm_calls where purpose = 'PERSONALIZED' and called_at >= '${startedAt}'`);
}
console.log(`user-1: POST /api/v1/analyses -> ${analysis.status} unmet=${JSON.stringify(JSON.parse(analysisBody).unmet)}`);
console.log(`llm_calls since ${startedAt}:`);
console.log(sql(`select purpose, count(*), bool_and(succeeded) from llm_calls where called_at >= '${startedAt}' group by 1 order by 1`));
assert.notEqual(personalized, '0', 'a PERSONALIZED llm call is recorded for the logged-in user');
console.log('OK');
