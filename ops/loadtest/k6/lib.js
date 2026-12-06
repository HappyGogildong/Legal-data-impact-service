import http from 'k6/http';
import exec from 'k6/execution';
import { check, fail, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

export const targets = JSON.parse(open('./targets.json'));
const queries = JSON.parse(open('./queries.json'));
const CORE = __ENV.CORE_URL || 'http://localhost:18080';
const MOCK = __ENV.MOCK_URL || 'http://localhost:18090';

export const LLM_PURPOSES = ['CLASSIFY', 'EMBED', 'PERSONALIZED', 'ACTION_REVISION', 'SUMMARY', 'DIFF'];
// Spring 의 uri 라벨과 같은 이름 — 경로별 지연을 서버 지표와 나란히 본다
export const ROUTES = [
  '/api/v1/data-status', '/api/v1/laws', '/api/v1/laws/trending', '/api/v1/laws/{lawId}/{effectiveDate}',
  '/api/v1/laws/{lawId}/{effectiveDate}/views', '/api/v1/analyses', '/api/v1/bookmarks/{lawId}',
  '/api/v1/subscriptions/{lawId}', '/api/v1/history', '/api/v1/notifications',
  '/oauth2/authorization/{registrationId}', '/login/oauth2/code/{registrationId}',
];

const analysisOverhead = new Trend('analysis_overhead', true);
const expectedLlmCalls = new Counter('expected_llm_calls');
const mockLlmCalls = new Counter('mock_llm_calls');

/** 단계 계획 — SCENARIO 의 기본값을 STEPS·RAMP_SECONDS·HOLD_SECONDS 로 줄여 시험할 수 있다. */
export function stepPlan(name) {
  const plan = targets.scenarios[name];
  if (!plan?.steps) fail(`unknown stepped scenario: ${name}`);
  return {
    steps: __ENV.STEPS ? __ENV.STEPS.split(',').map(Number) : plan.steps,
    rampSeconds: Number(__ENV.RAMP_SECONDS ?? plan.rampSeconds),
    holdSeconds: Number(__ENV.HOLD_SECONDS ?? plan.holdSeconds),
  };
}

export const stampedeVus = () => Number(__ENV.STAMPEDE_VUS ?? targets.scenarios.stampede.vus);

let plan;
function currentStep() {
  if (exec.scenario.name === 'stampede') return String(stampedeVus());
  plan ??= stepPlan(exec.scenario.name);
  const span = (plan.rampSeconds + plan.holdSeconds) * 1000;
  const index = Math.min(plan.steps.length - 1, Math.floor((Date.now() - exec.scenario.startTime) / span));
  return String(plan.steps[index]);
}

function core(method, path, { name, kind, body = null, headers = {}, tags = {}, expectedStatuses } = {}) {
  return http.request(method, CORE + path, body, {
    headers, redirects: 0,
    tags: { name, kind, target: 'core', step: currentStep(), ...tags },
    ...(expectedStatuses && { responseCallback: http.expectedStatuses(...expectedStatuses) }),
  });
}

const uniform = ([low, high]) => low + Math.random() * (high - low);

function weightedPick(weights) {
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
  let roll = Math.random() * total;
  for (const [key, weight] of Object.entries(weights)) if ((roll -= weight) < 0) return key;
  return Object.keys(weights).at(-1);
}

/** 법령 목록(시행예정 전부)과 순위 1/r 누적 가중치 — 목록 앞쪽(곧 시행)일수록 자주 본다. 모의 LLM 지연도 여기서 고정한다. */
export function prepare() {
  const startedAt = Date.now();
  const override = __ENV.MOCK_LLM ? JSON.parse(__ENV.MOCK_LLM) : {};
  const reset = http.post(`${MOCK}/__mock/reset`, JSON.stringify({ ...targets.mockLlm, ...override }), { responseType: 'text', tags: { target: 'mock' } });
  if (reset.status !== 200) fail(`mock reset failed: ${reset.status} ${reset.body}`);
  const behavior = http.get(`${MOCK}/__mock/counters`, { responseType: 'text', tags: { target: 'mock' } }).json('behavior');
  const llmMs = {};
  for (const [purpose, route] of Object.entries(behavior)) {
    if (route.outputTokens[0] !== route.outputTokens[1]) fail(`mock ${purpose} latency must be fixed: outputTokens=${route.outputTokens}`);
    llmMs[purpose] = route.fixedMs + route.outputTokens[0] * route.msPerOutputToken;
  }
  const expectedMs = Object.fromEntries(Object.entries(targets.analysisClasses)
    .map(([analysisClass, purposes]) => [analysisClass, purposes.reduce((sum, purpose) => sum + llmMs[purpose], 0)]));

  const laws = [];
  let cursor = '';
  do {
    const page = http.get(`${CORE}/api/v1/laws?limit=50${cursor && `&cursor=${cursor}`}`,
      { responseType: 'text', tags: { name: '/api/v1/laws', kind: 'setup', target: 'core', step: 'setup' } });
    if (page.status !== 200) fail(`law list failed: ${page.status}`);
    laws.push(...page.json('items').map(({ lawId, effectiveDate }) => ({ lawId, effectiveDate })));
    cursor = page.json('nextCursor') ?? '';
  } while (cursor);
  let cumulative = 0;
  const lawWeights = laws.map((_, rank) => (cumulative += 1 / (rank + 1)));
  return { startedAt, laws, lawWeights, llmMs, expectedMs };
}

function pickLaw({ laws, lawWeights }) {
  const roll = Math.random() * lawWeights.at(-1);
  let low = 0, high = lawWeights.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lawWeights[middle] < roll) low = middle + 1; else high = middle;
  }
  return laws[low];
}

function pickQuery() {
  const kind = weightedPick(targets.queryMix);
  const pool = queries[kind];
  const item = pool[Math.floor(Math.random() * pool.length)];
  return { kind, query: typeof item === 'string' ? item : item.query };
}

export function analyze(data, query, analysisClass) {
  const res = core('POST', '/api/v1/analyses', {
    name: '/api/v1/analyses', kind: 'analysis', tags: { class: analysisClass },
    body: JSON.stringify({ query }), headers: { 'Content-Type': 'application/json' },
  });
  check(res, { 'analysis 200': r => r.status === 200 });
  const step = currentStep();
  if (res.status === 200) analysisOverhead.add(res.timings.duration - data.expectedMs[analysisClass], { class: analysisClass, step });
  for (const purpose of targets.analysisClasses[analysisClass]) expectedLlmCalls.add(1, { purpose, step });
  return res;
}

function analyzePicked(data, loggedIn) {
  const { kind, query } = pickQuery();
  return analyze(data, query, kind === 'named' ? (loggedIn ? 'layerB' : 'named') : 'discovery');
}

const ok = (res, label) => check(res, { [`${label} 2xx`]: r => r.status >= 200 && r.status < 300 });

/** 실제 OAuth2 흐름(observability.md §5.3). 쿠키는 VU 마다 따로인 k6 기본 쿠키 통에 쌓인다. */
export function login(subject) {
  const start = core('GET', '/oauth2/authorization/google', { name: '/oauth2/authorization/{registrationId}', kind: 'login' });
  if (start.status !== 302) return false;
  const authorize = http.get(`${start.headers.Location}&login_hint=${subject}`,
    { redirects: 0, tags: { name: 'mock-oauth /oauth/authorize', kind: 'login', target: 'oauth', step: currentStep() } });
  if (authorize.status !== 302) return false;
  const callback = http.get(authorize.headers.Location,
    { redirects: 0, tags: { name: '/login/oauth2/code/{registrationId}', kind: 'login', target: 'core', step: currentStep() } });
  return check(callback, { 'login lands on /login/done': r => r.status === 302 && /\/login\/done$/.test(r.headers.Location) });
}

/** XSRF-TOKEN 쿠키는 첫 쓰기가 403 을 받을 때 생긴다 — 그 403 은 기대한 응답이라 실패율에 넣지 않는다. */
function csrfHeaders(data) {
  const tokenOf = () => http.cookieJar().cookiesForURL(CORE)['XSRF-TOKEN']?.[0];
  if (!tokenOf()) {
    core('PUT', `/api/v1/bookmarks/${pickLaw(data).lawId}`,
      { name: 'csrf warm-up', kind: 'login', expectedStatuses: [403] });
  }
  return { 'X-XSRF-TOKEN': tokenOf() ?? '', 'Content-Type': 'application/json' };
}

const personaOrder = Object.keys(targets.personas);
/** 37 은 100 과 서로소라 VU 번호를 0~99 에 고르게 흩는다 — VU 10명이어도 30:40:30 이 3:4:3 으로 나온다. */
function personaOf(vuId) {
  let slot = ((vuId - 1) * 37) % 100;
  for (const name of personaOrder) if ((slot -= targets.personas[name].weight) < 0) return name;
  return personaOrder.at(-1);
}

/** k6 는 반복마다 쿠키 통을 비운다 — 로그인 세션을 VU 에 들고 있다가 반복 시작마다 되돌린다. */
let session = null;
const saveSession = () => {
  session = Object.fromEntries(Object.entries(http.cookieJar().cookiesForURL(CORE)).map(([name, values]) => [name, values[0]]));
};

const flows = {
  browse(data, think) {
    ok(core('GET', '/api/v1/data-status', { name: '/api/v1/data-status', kind: 'read' }), 'data-status'); think();
    ok(core('GET', '/api/v1/laws/trending', { name: '/api/v1/laws/trending', kind: 'read' }), 'trending'); think();
    ok(core('GET', '/api/v1/laws', { name: '/api/v1/laws', kind: 'read' }), 'laws'); think();
    const law = pickLaw(data);
    ok(core('GET', `/api/v1/laws/${law.lawId}/${law.effectiveDate}`, { name: '/api/v1/laws/{lawId}/{effectiveDate}', kind: 'read' }), 'law detail'); think();
    ok(core('POST', `/api/v1/laws/${law.lawId}/${law.effectiveDate}/views`, { name: '/api/v1/laws/{lawId}/{effectiveDate}/views', kind: 'read' }), 'view signal'); think();
  },
  anonymousAnalysis(data, think) {
    const law = pickLaw(data);
    ok(core('GET', `/api/v1/laws/${law.lawId}/${law.effectiveDate}`, { name: '/api/v1/laws/{lawId}/{effectiveDate}', kind: 'read' }), 'law detail'); think();
    const count = 1 + Math.floor(Math.random() * 2);
    for (let i = 0; i < count; i++) { analyzePicked(data, false); think(); }
  },
  loggedIn(data, think) {
    if (session) {
      const jar = http.cookieJar();
      for (const [name, value] of Object.entries(session)) jar.set(CORE, name, value);
    } else {
      if (!login(`user-${((exec.vu.idInTest - 1) % targets.users.total) + 1}`)) return think();
      saveSession();
    }
    analyzePicked(data, true); think();
    const headers = csrfHeaders(data);
    saveSession();
    ok(core('PUT', `/api/v1/bookmarks/${pickLaw(data).lawId}`, { name: '/api/v1/bookmarks/{lawId}', kind: 'read', headers }), 'bookmark'); think();
    const notifyBefore = [0, 1, 7, 30][Math.floor(Math.random() * 4)];
    ok(core('PUT', `/api/v1/subscriptions/${pickLaw(data).lawId}`,
      { name: '/api/v1/subscriptions/{lawId}', kind: 'read', headers, body: JSON.stringify({ notifyBefore }) }), 'subscription'); think();
    ok(core('GET', '/api/v1/history', { name: '/api/v1/history', kind: 'read' }), 'history'); think();
    ok(core('GET', '/api/v1/notifications', { name: '/api/v1/notifications', kind: 'read' }), 'notifications'); think();
  },
};

export function visit(data) {
  const persona = personaOf(exec.vu.idInTest);
  const range = targets.personas[persona].thinkSeconds;
  // 첫 반복을 흩어 모든 VU 가 같은 순간에 도착하지 않게 한다
  if (exec.vu.iterationInScenario === 0) sleep(Math.random() * range[1]);
  flows[persona](data, () => sleep(uniform(range)));
}

/** 끝에 mock 이 받은 호출 수(재시도 제외)를 지표로 남겨 보고서가 expected_llm_calls 와 나란히 놓게 한다(V4). */
export function recordMockCounters() {
  const routes = http.get(`${MOCK}/__mock/counters`, { responseType: 'text', tags: { target: 'mock' } }).json('routes') ?? {};
  for (const purpose of LLM_PURPOSES) {
    const counters = routes[purpose];
    mockLlmCalls.add(counters ? counters.requests - counters.retries : 0, { purpose });
  }
}
