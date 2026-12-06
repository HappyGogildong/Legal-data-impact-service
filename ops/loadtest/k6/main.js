// 실행: node ops/loadtest/k6/run.mjs <smoke|target|capacity|stampede> — docs/loadtest/README.md
import exec from 'k6/execution';
import { fail, sleep } from 'k6';
import { Gauge } from 'k6/metrics';
import { LLM_PURPOSES, ROUTES, analyze, login, prepare, recordMockCounters, stampedeVus, stepPlan, targets, visit } from './lib.js';
import { report } from './report.js';

const SCENARIO = __ENV.SCENARIO || 'smoke';
const scenarioStart = new Gauge('scenario_start_ms');

function buildOptions() {
  const { criteria, breakPoint } = targets;
  const plan = SCENARIO === 'stampede' ? { steps: [stampedeVus()] } : stepPlan(SCENARIO);
  // 기준이 아닌 임계(count>=0 등)는 handleSummary 에 그 부분 지표를 싣기 위한 것이다
  const thresholds = { 'http_reqs{target:core}': ['count>=0'] };
  for (const route of ROUTES) {
    thresholds[`http_req_duration{name:${route}}`] = ['max>=0'];
    thresholds[`http_reqs{name:${route}}`] = ['count>=0'];
  }
  for (const purpose of LLM_PURPOSES) {
    thresholds[`expected_llm_calls{purpose:${purpose}}`] = ['count>=0'];
    thresholds[`mock_llm_calls{purpose:${purpose}}`] = ['count>=0'];
  }
  plan.steps.forEach((step, index) => {
    thresholds[`http_reqs{step:${step},target:core}`] = ['count>=0'];
    thresholds[`http_req_duration{step:${step},kind:read}`] = [`p(95)<${criteria.readP95Ms}`, `p(99)<${criteria.readP99Ms}`];
    thresholds[`analysis_overhead{step:${step}}`] = [`p(95)<${criteria.analysisOverheadP95Ms}`];
    const failed = [`rate<${criteria.errorRate}`];
    if (SCENARIO === 'capacity') {
      // delayAbortEval 은 시험 시작 기준 — 이 단계 유지 구간이 sustainSeconds 만큼 쌓인 뒤에만 중단을 판정한다
      const holdStart = index * (plan.rampSeconds + plan.holdSeconds) + plan.rampSeconds;
      const sustain = Number(__ENV.SUSTAIN_SECONDS ?? breakPoint.sustainSeconds);
      failed.push({ threshold: `rate<${breakPoint.errorRate}`, abortOnFail: true, delayAbortEval: `${holdStart + sustain}s` });
    }
    thresholds[`http_req_failed{step:${step},target:core}`] = failed;
  });

  const scenarios = SCENARIO === 'stampede'
    ? { stampede: { executor: 'per-vu-iterations', exec: 'stampede', vus: stampedeVus(), iterations: 1, maxDuration: '5m' } }
    : {
      [SCENARIO]: {
        executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', gracefulStop: '30s',
        stages: plan.steps.flatMap(target => [
          { duration: `${plan.rampSeconds}s`, target }, { duration: `${plan.holdSeconds}s`, target }]),
      },
    };
  return { scenarios, thresholds, discardResponseBodies: true, summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max', 'count'] };
}

export const options = buildOptions();

export function setup() {
  const data = prepare();
  // 로그인이 다 끝난 뒤 한 순간에 쏘도록 발사 시각을 정해 둔다
  if (SCENARIO === 'stampede') data.fireAt = Date.now() + 10000 + stampedeVus() * 100;
  return data;
}

export default function (data) {
  if (exec.vu.iterationInScenario === 0) scenarioStart.add(exec.scenario.startTime);
  visit(data);
}

export function stampede(data) {
  scenarioStart.add(exec.scenario.startTime);
  if (!login(`user-${exec.vu.idInTest}`)) fail('login failed');
  sleep(Math.max(0, (data.fireAt - Date.now()) / 1000));
  analyze(data, targets.scenarios.stampede.query, 'layerB');
}

export function teardown() {
  recordMockCounters();
}

export function handleSummary(data) {
  return report(data, { scenario: SCENARIO, plan: SCENARIO === 'stampede' ? { steps: [stampedeVus()] } : stepPlan(SCENARIO) });
}
