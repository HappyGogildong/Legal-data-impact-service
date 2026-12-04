import test from 'node:test';
import assert from 'node:assert/strict';
import { loadVectors, planReply, resolveBehavior } from './server.mjs';

const FORMAT_BLOCK = '\r\nYour response should be in JSON format.\r\nDo not include any explanations, only provide a RFC8259 compliant JSON response.';
const SOURCE_ID = 'LAW:000900@2026-10-29:art:18';
const CONTEXT = `[CONTEXT] law_ref=LAW:000900@2026-10-29\n[${SOURCE_ID} | ARTICLE] 제18조(학생의 징계) 학교의 장은 ...\n`;
const PROFILE = '\n[PROFILE] (이 사용자의 자기신고 정보 — 근거가 아니므로 인용하지 않는다)\n- 거주: 전세\n';
const PERSONALIZED_PROMPT = `${CONTEXT}${PROFILE}\n[QUESTION] 나는 뭐가 달라지나요?\n\n[TASK] 차원=IMPACT·ACTION — 위 근거만으로, PROFILE 의 사용자에게 ...${FORMAT_BLOCK}`;
const ACTION_PROMPT = `${CONTEXT}${PROFILE}\n[SITUATION] (사용자가 확인한 상황 — 근거가 아니므로 인용하지 않는다)\n- 계약 갱신 예정?: 예\n\n[TASK] 차원=ACTION — 위 근거만으로, ... situationQuestions 는 비운다.${FORMAT_BLOCK}`;

const vectorLine = seed => `[${Array.from({ length: 1536 }, (_, index) => ((seed * 7 + index) % 13) / 13 - 0.5).join(',')}]`;
const VECTORS = loadVectors(`${vectorLine(1)}\n${vectorLine(2)}\r\n${vectorLine(3)}\n`);
const QUIET = resolveBehavior({ '*': { fixedMs: 0, msPerOutputToken: 0 } });

const haiku = query => ({ path: '/v1/messages', body: {
  model: 'claude-haiku-4-5-20251001', max_tokens: 1024, system: '너는 한국 법령 서비스의 질의 분석기다.',
  messages: [{ role: 'user', content: [{ type: 'text', text: query + FORMAT_BLOCK }] }],
} });
const opus = (text, extra = {}) => ({ path: '/v1/messages', body: {
  model: 'claude-opus-5-5', max_tokens: 16000, messages: [{ role: 'user', content: text }], ...extra,
} });
const payloadOf = plan => JSON.parse(plan.body.content.at(-1).text);

test('a query quoting 「law name」 classifies as REFERENCE with that exact name', () => {
  const plan = planReply(haiku('「주택임대차보호법」 시행되면 나는 뭐가 달라지나요?'), QUIET, VECTORS);
  assert.equal(plan.route, 'CLASSIFY');
  assert.equal(plan.status, 200);
  assert.deepEqual(payloadOf(plan), {
    isLawQuery: true, articleNo: null, conditions: [], domains: [], intentSummary: 'mock',
    primaryType: 'IMPACT', types: ['IMPACT', 'ACTION'], targetKind: 'REFERENCE', lawName: '주택임대차보호법', keywords: [],
  });
});

test('a plain query classifies as DISCOVERY', () => {
  const draft = payloadOf(planReply(haiku('전세 사는 사람한테 영향 있는 법 찾아줘'), QUIET, VECTORS));
  assert.equal(draft.targetKind, 'DISCOVERY');
  assert.equal(draft.lawName, null);
  assert.deepEqual(draft.types, ['LOOKUP']);
});

test('the Haiku reply echoes the model and reports the drawn tokens that also set the delay', () => {
  const behavior = resolveBehavior({ CLASSIFY: { fixedMs: 100, msPerOutputToken: 2, outputTokens: [10, 20] } });
  const plan = planReply(haiku('「민법」'), behavior, VECTORS, () => 0.5);
  assert.equal(plan.body.model, 'claude-haiku-4-5-20251001');
  assert.equal(plan.body.usage.output_tokens, 15);
  assert.equal(plan.outputTokens, 15);
  assert.equal(plan.delayMs, 100 + 15 * 2);
  assert.equal(plan.body.usage.input_tokens, plan.inputTokens);
  assert.ok(plan.inputTokens > 0);
});

test('output tokens are clamped to max_tokens', () => {
  const plan = planReply(opus(PERSONALIZED_PROMPT, { max_tokens: 50 }), QUIET, VECTORS, () => 0.99);
  assert.equal(plan.body.usage.output_tokens, 50);
});

test('PERSONALIZED cites only an id injected in the prompt and asks situation questions', () => {
  const plan = planReply(opus(PERSONALIZED_PROMPT), QUIET, VECTORS);
  assert.equal(plan.route, 'PERSONALIZED');
  const reply = payloadOf(plan);
  const cited = [...reply.claims.flatMap(claim => claim.citations), ...reply.impacts.flatMap(impact => impact.citations),
    ...reply.actions.flatMap(action => action.basis), ...reply.situationQuestions.map(question => question.basis)];
  assert.ok(cited.length > 0);
  for (const id of cited) assert.ok(PERSONALIZED_PROMPT.includes(`[${id} | ARTICLE]`), `${id} is injected`);
  assert.equal(reply.lawRef, 'LAW:000900@2026-10-29');
  assert.equal(reply.command, 'IMPACT');
  assert.ok(reply.situationQuestions.length > 0);
});

test('ACTION_REVISION asks no situation questions', () => {
  const plan = planReply(opus(ACTION_PROMPT), QUIET, VECTORS);
  assert.equal(plan.route, 'ACTION_REVISION');
  const reply = payloadOf(plan);
  assert.equal(reply.command, 'ACTION');
  assert.deepEqual(reply.situationQuestions ?? [], []);
  assert.deepEqual(reply.actions[0].basis, [SOURCE_ID]);
});

test('a thinking request gets a thinking block before the text', () => {
  const plan = planReply(opus(PERSONALIZED_PROMPT, { thinking: { type: 'adaptive' } }), QUIET, VECTORS);
  assert.deepEqual(plan.body.content.map(block => block.type), ['thinking', 'text']);
  assert.equal(plan.body.model, 'claude-opus-5-5');
  assert.deepEqual(planReply(opus(PERSONALIZED_PROMPT), QUIET, VECTORS).body.content.map(block => block.type), ['text']);
});

test('an analysis prompt without a source id is rejected with 400', () => {
  const prompt = PERSONALIZED_PROMPT.replace(`[${SOURCE_ID} | ARTICLE]`, '조문');
  const plan = planReply(opus(prompt), QUIET, VECTORS);
  assert.equal(plan.outcome, 'rejected');
  assert.equal(plan.status, 400);
  assert.equal(plan.headers['x-should-retry'], 'false');
});

test('an unknown model, task or path is rejected', () => {
  const unknownModel = opus('그냥 질문');
  assert.equal(planReply(unknownModel, QUIET, VECTORS).outcome, 'rejected');
  const unknownTask = opus(PERSONALIZED_PROMPT.replace('차원=IMPACT·ACTION', '차원=LOOKUP'));
  assert.equal(planReply(unknownTask, QUIET, VECTORS).outcome, 'rejected');
  const unknownPath = planReply({ path: '/v1/complete', body: {} }, QUIET, VECTORS);
  assert.equal(unknownPath.outcome, 'rejected');
  assert.equal(unknownPath.status, 400);
});

test('base64 embeddings decode to 1536 little-endian float32 values of one stored vector, the same one per text', () => {
  const embed = (input, encoding_format) => planReply({ path: '/v1/embeddings', body: { model: 'text-embedding-3-small', input, encoding_format } }, QUIET, VECTORS);
  const plan = embed(['전세 사는 사람한테 영향 있는 법 찾아줘'], 'base64');
  assert.equal(plan.route, 'EMBED');
  assert.equal(plan.body.usage.prompt_tokens, plan.inputTokens);
  const bytes = Buffer.from(plan.body.data[0].embedding, 'base64');
  assert.equal(bytes.length, 1536 * 4);
  const decoded = Array.from({ length: 1536 }, (_, index) => bytes.readFloatLE(index * 4));
  const match = VECTORS.find(vector => vector.floats.every((value, index) => Math.fround(value) === decoded[index]));
  assert.ok(match, 'decodes to a loaded vector');

  const floatPlan = embed(['전세 사는 사람한테 영향 있는 법 찾아줘']);
  assert.deepEqual(floatPlan.body.data[0].embedding, match.floats);
  assert.deepEqual(embed('전세 사는 사람한테 영향 있는 법 찾아줘', 'base64').body.data[0].embedding, plan.body.data[0].embedding);
});

test('errorRate 0.05 injects exactly one error per 20 requests, without retry by default', () => {
  const runTwenty = behavior => Array.from({ length: 20 }, (_, index) =>
    planReply(haiku('「민법」'), behavior, VECTORS, Math.random, () => index + 1)).filter(plan => plan.outcome === 'error');
  const errors = runTwenty(resolveBehavior({ '*': { errorRate: 0.05 } }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 529);
  assert.equal(errors[0].headers['x-should-retry'], 'false');
  assert.equal(errors[0].outputTokens, 0);

  const retryable = runTwenty(resolveBehavior({ '*': { errorRate: 0.05, retryableErrors: true } }));
  assert.equal(retryable.length, 1);
  assert.equal(retryable[0].headers['x-should-retry'], 'true');
});

test('route overrides win over "*" and unknown keys throw', () => {
  const behavior = resolveBehavior({ '*': { fixedMs: 1 }, PERSONALIZED: { fixedMs: 2 } });
  assert.equal(behavior.CLASSIFY.fixedMs, 1);
  assert.equal(behavior.PERSONALIZED.fixedMs, 2);
  assert.equal(behavior.EMBED.errorRate, 0);
  assert.throws(() => resolveBehavior({ PERSONALISED: { fixedMs: 1 } }), /unknown route/);
  assert.throws(() => resolveBehavior({ CLASSIFY: { latency: 1 } }), /unknown field/);
  assert.throws(() => resolveBehavior({ CLASSIFY: { errorRate: 2 } }), /out of range/);
});

test('loadVectors refuses an empty file or a wrong dimension', () => {
  assert.throws(() => loadVectors('\n'), /empty/);
  assert.throws(() => loadVectors('[0.1,0.2]'), /expected 1536/);
});
