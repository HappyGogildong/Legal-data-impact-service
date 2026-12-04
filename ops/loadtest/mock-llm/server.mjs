import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** @typedef {'CLASSIFY'|'PERSONALIZED'|'ACTION_REVISION'|'SUMMARY'|'DIFF'|'EMBED'|'UNRECOGNIZED'} Route  이름 = llm_calls.purpose */
/** @typedef {{fixedMs:number, msPerOutputToken:number, outputTokens:[number,number], errorRate:number, errorStatus:number, retryableErrors:boolean}} Behavior */
/** @typedef {{route:Route, outcome:'ok'|'error'|'rejected', status:number, headers:Record<string,string>, body:object, delayMs:number, inputTokens:number, outputTokens:number, reason?:string}} ReplyPlan */
/** @typedef {{floats:number[], base64:string}} Vector */

const EMBEDDING_DIMENSIONS = 1536;

// CLASSIFY·PERSONALIZED·EMBED 는 P0 실측값, 나머지는 실측 없는 추정값
const DEFAULT_BEHAVIOR = {
  CLASSIFY:        { fixedMs: 300, msPerOutputToken: 10, outputTokens: [120, 170],   errorStatus: 529 },
  PERSONALIZED:    { fixedMs: 300, msPerOutputToken: 8,  outputTokens: [2000, 3400], errorStatus: 529 },
  ACTION_REVISION: { fixedMs: 300, msPerOutputToken: 8,  outputTokens: [800, 1600],  errorStatus: 529 },
  SUMMARY:         { fixedMs: 300, msPerOutputToken: 8,  outputTokens: [1500, 3000], errorStatus: 529 },
  DIFF:            { fixedMs: 300, msPerOutputToken: 8,  outputTokens: [1500, 3000], errorStatus: 529 },
  EMBED:           { fixedMs: 320, msPerOutputToken: 0,  outputTokens: [0, 0],       errorStatus: 500 },
};
const BEHAVIOR_BASE = { errorRate: 0, retryableErrors: false };

const isNonNegativeNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isNonNegativeInteger = value => Number.isInteger(value) && value >= 0;
const BEHAVIOR_FIELDS = {
  fixedMs: isNonNegativeNumber,
  msPerOutputToken: isNonNegativeNumber,
  outputTokens: value => Array.isArray(value) && value.length === 2
    && isNonNegativeInteger(value[0]) && isNonNegativeInteger(value[1]) && value[0] <= value[1],
  errorRate: value => isNonNegativeNumber(value) && value <= 1,
  errorStatus: value => Number.isInteger(value) && value >= 400 && value <= 599,
  retryableErrors: value => typeof value === 'boolean',
};

const ANALYSIS_TASKS = {
  'IMPACT·ACTION': { route: 'PERSONALIZED', command: 'IMPACT' },
  ACTION:          { route: 'ACTION_REVISION', command: 'ACTION' },
  SUMMARY:         { route: 'SUMMARY', command: 'SUMMARY' },
  DIFF:            { route: 'DIFF', command: 'DIFF' },
};
const TASK_MARKER = /^\[TASK\] 차원=(\S+)/m;
const LAW_REF = /^\[CONTEXT\] law_ref=(\S+)/m;
const SOURCE_ID = /^\[(LAW:[^\s|\]]+) \| (?:ARTICLE|AMEND|ADDENDA|BASELINE)\]/m;
const LAW_NAME = /「([^」]+)」/;

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** /__mock/reset 본문 → 전체 표. 병합 순서: 기본값 ← "*" ← 경로. 모르는 경로·필드나 범위 밖 값이면 예외 — 오타가 조용히 무시되지 않게. */
export function resolveBehavior(overrides) {
  overrides ??= {};
  if (!isPlainObject(overrides)) throw new Error('overrides must be an object');
  for (const [key, fields] of Object.entries(overrides)) {
    if (key !== '*' && !(key in DEFAULT_BEHAVIOR)) throw new Error(`unknown route: ${key}`);
    if (!isPlainObject(fields)) throw new Error(`${key} must be an object`);
    for (const [field, value] of Object.entries(fields)) {
      if (!(field in BEHAVIOR_FIELDS)) throw new Error(`unknown field: ${key}.${field}`);
      if (!BEHAVIOR_FIELDS[field](value)) throw new Error(`out of range: ${key}.${field}=${JSON.stringify(value)}`);
    }
  }
  return Object.fromEntries(Object.entries(DEFAULT_BEHAVIOR).map(([route, defaults]) =>
    [route, { ...BEHAVIOR_BASE, ...defaults, ...overrides['*'], ...overrides[route] }]));
}

/**
 * 제공사 요청 하나 → 완전히 정해진 응답. 제공사 지식은 여기에만 두고 HTTP 껍데기는 기다렸다 쓰기만 한다.
 * requestNumber(route) 는 현재 run 에서 그 경로의 몇 번째 요청인지(1부터) — 오류 주입에 쓴다.
 */
export function planReply({ path, body }, behavior, vectors, random = Math.random, requestNumber = () => 1) {
  if (!isPlainObject(body)) return reject('UNRECOGNIZED', 'body is not a JSON object');
  if (path === '/v1/embeddings') return planEmbedding(body, behavior.EMBED, vectors, requestNumber('EMBED'));
  if (path !== '/v1/messages') return reject('UNRECOGNIZED', `unknown path ${path}`);

  const userText = textOf((body.messages ?? []).filter(message => message?.role === 'user').map(message => message.content));
  const taskName = userText.match(TASK_MARKER)?.[1];
  let route, payload;
  if (taskName !== undefined) {
    const task = ANALYSIS_TASKS[taskName];
    if (!task) return reject('UNRECOGNIZED', `unknown analysis task ${taskName}`);
    route = task.route;
    payload = groundedReply(userText, task);
    if (!payload) return reject(route, 'prompt has no [CONTEXT] law_ref or source id');
  } else if (String(body.model).includes('haiku')) {
    route = 'CLASSIFY';
    payload = classifyDraft(userText.split(/\r?\n/, 1)[0]);
  } else {
    return reject('UNRECOGNIZED', `unknown model ${body.model}`);
  }

  const routeBehavior = behavior[route];
  if (shouldInjectError(routeBehavior.errorRate, requestNumber(route))) return injectedError(route, routeBehavior, anthropicError);

  const [minTokens, maxTokens] = routeBehavior.outputTokens;
  const drawn = minTokens + Math.floor(random() * (maxTokens - minTokens + 1));
  const outputTokens = Number.isInteger(body.max_tokens) ? Math.min(drawn, body.max_tokens) : drawn;
  const inputTokens = estimateTokens(textOf([body.system]) + userText);
  const textBlock = { type: 'text', text: JSON.stringify(payload), citations: null };
  return {
    route, outcome: 'ok', status: 200, headers: {},
    delayMs: routeBehavior.fixedMs + outputTokens * routeBehavior.msPerOutputToken,
    inputTokens, outputTokens,
    body: {
      id: `msg_mock_${randomUUID()}`, type: 'message', role: 'assistant', model: body.model,
      content: body.thinking ? [{ type: 'thinking', thinking: 'mock', signature: 'mock' }, textBlock] : [textBlock],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  };
}

function planEmbedding(body, embedBehavior, vectors, requestNumber) {
  const inputs = typeof body.input === 'string' ? [body.input] : body.input;
  if (!Array.isArray(inputs) || inputs.length === 0 || !inputs.every(input => typeof input === 'string')) {
    return reject('EMBED', 'input must be a string or a non-empty array of strings');
  }
  if (shouldInjectError(embedBehavior.errorRate, requestNumber)) return injectedError('EMBED', embedBehavior, openAiError);

  const base64 = body.encoding_format === 'base64';
  const inputTokens = inputs.reduce((sum, input) => sum + estimateTokens(input), 0);
  return {
    route: 'EMBED', outcome: 'ok', status: 200, headers: {},
    delayMs: embedBehavior.fixedMs, inputTokens, outputTokens: 0,
    body: {
      object: 'list',
      data: inputs.map((input, index) => {
        const vector = vectors[createHash('sha1').update(input).digest().readUInt32BE(0) % vectors.length];
        return { object: 'embedding', index, embedding: base64 ? vector.base64 : vector.floats };
      }),
      model: body.model,
      usage: { prompt_tokens: inputTokens, total_tokens: inputTokens },
    },
  };
}

// 난수가 아니라 요청 번호로 정한다 — 비율이 실행마다 정확한 건수가 되고 재실행이 같다. 백만분율 정수 계산은 경계에서의 부동소수 오차(0.29×100=28.99…)를 피한다
function shouldInjectError(errorRate, requestNumber) {
  const perMillion = Math.round(errorRate * 1_000_000);
  return Math.floor(requestNumber * perMillion / 1_000_000) > Math.floor((requestNumber - 1) * perMillion / 1_000_000);
}

function injectedError(route, routeBehavior, errorBody) {
  return {
    route, outcome: 'error', status: routeBehavior.errorStatus,
    headers: { 'x-should-retry': String(routeBehavior.retryableErrors) },
    body: errorBody('mock injected error'), delayMs: routeBehavior.fixedMs, inputTokens: 0, outputTokens: 0,
  };
}

function reject(route, reason) {
  return {
    route, outcome: 'rejected', status: 400, headers: { 'x-should-retry': 'false' },
    body: anthropicError(reason), delayMs: 0, inputTokens: 0, outputTokens: 0, reason,
  };
}

const anthropicError = message => ({ type: 'error', error: { type: 'api_error', message } });
const openAiError = message => ({ error: { message, type: 'server_error', param: null, code: null } });

/** 문자열·텍스트 블록 배열(또는 그 목록) → 문자열 하나 */
function textOf(contents) {
  return contents.flatMap(content => typeof content === 'string' ? [content]
    : Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text)
    : []).join('\n');
}

function classifyDraft(query) {
  const lawName = query.match(LAW_NAME)?.[1];
  const shared = { isLawQuery: true, articleNo: null, conditions: [], domains: [], intentSummary: 'mock' };
  return lawName
    ? { ...shared, primaryType: 'IMPACT', types: ['IMPACT', 'ACTION'], targetKind: 'REFERENCE', lawName, keywords: [] }
    : { ...shared, primaryType: 'LOOKUP', types: ['LOOKUP'], targetKind: 'DISCOVERY', lawName: null, keywords: ['mock'] };
}

/** 모든 근거 검사를 통과하는 응답 — claims·impacts·actions 가 프롬프트에 주입된 첫 근거 id 를 인용한다. 근거 id 가 없으면 null */
function groundedReply(userText, { route, command }) {
  const lawRef = userText.match(LAW_REF)?.[1];
  const sourceId = userText.match(SOURCE_ID)?.[1];
  if (!lawRef || !sourceId) return null;
  const personalized = route === 'PERSONALIZED' || route === 'ACTION_REVISION';
  const action = { what: 'mock action', deadline: null, basis: [sourceId] };
  const reply = {
    lawRef, command, summary: 'mock',
    claims: [{ statement: 'mock', citations: [sourceId], confidence: 0.9 }],
    impacts: [{ aspect: 'mock', direction: '영향 있음', detail: 'mock', citations: [sourceId] }],
    actions: [personalized ? { ...action, situationNote: null } : action],
    effectiveInfo: null, uncertainties: [], disclaimer: 'mock',
  };
  if (route === 'PERSONALIZED') reply.situationQuestions = [{ text: 'mock?', basis: sourceId, answerType: 'YES_NO', options: [] }];
  if (route === 'ACTION_REVISION') reply.situationQuestions = [];
  return reply;
}

function estimateTokens(text) { return Math.ceil(Buffer.byteLength(text) / 3); }   // ponytail: 토크나이저가 아닌 바이트 근사 — 정합성 비교는 mock 값 == 기록값만 필요

/** vectors.txt 각 줄은 pgvector 텍스트 "[f,…]". 비었거나 1536차원이 아니면 예외 — 발견 후보 0건 상태로 뜨지 않게 */
export function loadVectors(text) {
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== '');
  if (lines.length === 0) throw new Error('vectors.txt is empty; run export-vectors.sql first');
  return lines.map((line, lineIndex) => {
    const floats = line.trim().replace(/^\[|\]$/g, '').split(',').map(Number);
    if (floats.length !== EMBEDDING_DIMENSIONS || !floats.every(Number.isFinite)) {
      throw new Error(`vectors.txt line ${lineIndex + 1}: expected ${EMBEDDING_DIMENSIONS} numbers, got ${floats.length}`);
    }
    const bytes = Buffer.alloc(EMBEDDING_DIMENSIONS * 4);
    floats.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
    return { floats, base64: bytes.toString('base64') };
  });
}

const newRun = (behavior, run) => ({ run, startedAt: new Date().toISOString(), behavior, routes: {} });
const newCounters = () => ({ requests: 0, retries: 0, inFlight: 0, peakInFlight: 0, ok: 0, error: 0, rejected: 0, abandoned: 0, inputTokens: 0, outputTokens: 0 });

let currentRun = newRun(resolveBehavior({}), 0);

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { return undefined; }
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function handle(req, res, vectors) {
  // 요청은 도착한 run 에 집계된다. reset 은 run 을 교체할 뿐 고치지 않아 진행 중 요청이 새 run 에 섞이지 않는다
  const run = currentRun;
  const path = new URL(req.url, 'http://mock').pathname;
  const body = await readJson(req);
  if (path === '/__mock/counters') return sendJson(res, 200, run);
  if (path === '/__mock/reset') {
    try { currentRun = newRun(resolveBehavior(body), run.run + 1); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    return sendJson(res, 200, currentRun);
  }

  const plan = planReply({ path, body }, run.behavior, vectors, Math.random, route => (run.routes[route]?.requests ?? 0) + 1);
  const counters = run.routes[plan.route] ??= newCounters();
  counters.requests++;
  counters.inFlight++;
  counters.peakInFlight = Math.max(counters.peakInFlight, counters.inFlight);
  if (Number(req.headers['x-stainless-retry-count'] ?? 0) > 0) counters.retries++;
  if (plan.reason) console.error(`rejected ${req.method} ${path}: ${plan.reason}`);
  res.once('close', () => {
    counters.inFlight--;
    if (!res.writableFinished) return void counters.abandoned++;   // 클라이언트가 먼저 끊음(타임아웃) — 이 토큰은 기록되지 않는다
    counters[plan.outcome]++;
    counters.inputTokens += plan.inputTokens;
    counters.outputTokens += plan.outputTokens;
  });
  setTimeout(() => res.destroyed || sendJson(res, plan.status, plan.body, plan.headers), plan.delayMs);
}

if (import.meta.main) {
  const vectors = loadVectors(readFileSync(new URL('./vectors.txt', import.meta.url), 'utf8'));
  const server = http.createServer((req, res) => handle(req, res, vectors));
  server.keepAliveTimeout = 300_000;   // OkHttp 유휴 커넥션 풀(5분)보다 길게 — 끊긴 소켓으로 인한 재시도가 카운트를 흐리지 않게
  server.headersTimeout = 301_000;
  const port = Number(process.env.PORT ?? 8090);
  server.listen(port, () => console.log(`mock-llm on :${port} with ${vectors.length} vectors`));
}
