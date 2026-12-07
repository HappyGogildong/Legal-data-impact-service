import { LLM_PURPOSES, ROUTES, targets } from './lib.js';

const ms = value => (value === undefined ? '-' : `${Math.round(value)}`);
const percent = value => (value === undefined ? '-' : `${(value * 100).toFixed(2)}%`);
const kst = epochMs => new Date(epochMs + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
const unix = epochMs => Math.floor(epochMs / 1000);
const table = (header, rows) => [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`,
  ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');

/** 기준 임계만(통과 판정에 쓰는 것). 보고용 count>=0·max>=0 은 뺀다. */
function criteriaResults(metrics) {
  const results = [];
  for (const [key, metric] of Object.entries(metrics)) {
    const samples = metric.values.count ?? (metric.values.passes ?? 0) + (metric.values.fails ?? 0);
    for (const [expression, { ok }] of Object.entries(metric.thresholds ?? {})) {
      if (!/>=0$/.test(expression)) results.push({ key, expression, ok, sampled: samples > 0 });
    }
  }
  return results.sort((a, b) => a.key.localeCompare(b.key) || a.expression.localeCompare(b.expression));
}

export function report(data, { scenario, plan }) {
  const metrics = data.metrics;
  const value = (key, stat) => metrics[key]?.values?.[stat];
  // 표본이 없는 Trend 는 k6 가 0 을 내므로 비어 있음으로 바꾼다
  const trend = (key, stat) => (value(key, 'count') ? value(key, stat) : undefined);
  const endedAt = Date.now();
  const setupAt = data.setup_data?.startedAt ?? endedAt - data.state.testRunDurationMs;
  const scenarioAt = value('scenario_start_ms', 'min') ?? setupAt;
  const span = ((plan.rampSeconds ?? 0) + (plan.holdSeconds ?? 0)) * 1000;
  const reportNo = __ENV.REPORT_NO || '000';
  const date = kst(endedAt).slice(0, 10);
  const criteria = criteriaResults(metrics);
  const breakFailed = criteria.some(({ key, expression, ok }) =>
    !ok && key.startsWith('http_req_failed') && expression === `rate<${targets.breakPoint.errorRate}`);

  const stepRows = plan.steps.map((step, index) => {
    const own = criteria.filter(({ key }) => key.includes(`step:${step},`) || key.endsWith(`step:${step}}`));
    const from = scenarioAt + index * span;
    const to = Math.min(endedAt, from + span);
    const requests = value(`http_reqs{step:${step},target:core}`, 'count');
    return {
      step, passed: own.every(({ ok }) => ok), sampled: requests > 0,
      perSecond: requests && span ? requests / ((to - from) / 1000) : undefined,
      row: [step, span && from < endedAt ? `${unix(from)}–${unix(to)}` : '-', requests ?? 0,
        requests && span ? (requests / ((to - from) / 1000)).toFixed(2) : '-',
        ms(trend(`http_req_duration{step:${step},kind:read}`, 'p(95)')), ms(trend(`http_req_duration{step:${step},kind:read}`, 'p(99)')),
        ms(trend(`analysis_overhead{step:${step}}`, 'p(95)')), percent(value(`http_req_failed{step:${step},target:core}`, 'rate')),
        requests ? (own.every(({ ok }) => ok) ? '통과' : '불통과') : '도달 못 함'],
    };
  });
  const knee = stepRows.find(({ sampled, passed }) => sampled && !passed)?.step;
  // 최대 안정 처리량(MST) — 무릎 전까지 기준을 지킨 마지막 단계의 core 요청/s. 닫힌 모델이라 생각 시간에 따라 달라진다
  const stable = stepRows.filter(({ step, sampled, passed }) => sampled && passed && (knee === undefined || step < knee)).at(-1);
  const verdict = breakFailed ? `중단 — 오류율 ${targets.breakPoint.errorRate * 100}% 초과(한계점)`
    : criteria.every(({ ok }) => ok) ? '통과' : '불통과';

  const coreRequests = value('http_reqs{target:core}', 'count') ?? 0;
  const window = `${Math.ceil((endedAt - setupAt) / 1000) + 15}s`;
  const at = `@ ${unix(endedAt) + 10}`;
  const coreId = __ENV.CORE_CONTAINER_ID || '<core 컨테이너 id>';
  const dbId = __ENV.DB_CONTAINER_ID || '<db 컨테이너 id>';
  const requestsSelector = 'http_server_requests_seconds_count{job="lia-core",uri!~"/actuator.*"}';
  const promRows = [
    ['V1 요청 수(서버)', `\`sum(${requestsSelector} ${at}) - sum(${requestsSelector} @ ${unix(setupAt) - 1})\``, `k6 ${coreRequests} 와 ±1%`],
    ['core CPU 최대(코어)', `\`max_over_time((rate(process_cpu_time_ns_total{job="lia-core"}[30s]) / 1e9)[${window}:5s] ${at})\``, '상한 2'],
    ['core CPU 쓰로틀 비율(로컬)', `\`sum(increase(container_cpu_cfs_throttled_periods_total{id=~"/docker/${coreId}.*"}[${window}] ${at})) / sum(increase(container_cpu_cfs_periods_total{id=~"/docker/${coreId}.*"}[${window}] ${at}))\``, ''],
    ['db CPU 최대(코어, 로컬)', `\`max_over_time(rate(container_cpu_usage_seconds_total{id=~"/docker/${dbId}.*"}[30s])[${window}:5s] ${at})\``, '상한 2'],
    ['Hikari 대기 최대', `\`max_over_time(hikaricp_connections_pending[${window}] ${at})\``, '풀 10'],
    ['Hikari 타임아웃', `\`increase(hikaricp_connections_timeout_total{job="lia-core"}[${window}] ${at})\``, '0'],
    ['GC 정지 최대', `\`max_over_time(jvm_gc_pause_seconds_max{job="lia-core"}[${window}] ${at})\``, ''],
    ['Non-Heap 최대', `\`max_over_time(sum(jvm_memory_used_bytes{job="lia-core",area="nonheap"})[${window}:5s] ${at})\``, ''],
    ['부하 발생기 CPU 최대(AWS)', `\`max_over_time((1 - avg(rate(node_cpu_seconds_total{job="loadgen-node",mode="idle"}[30s])))[${window}:5s] ${at})\``, '0.8 미만 — 넘으면 k6 병목'],
    ['SUT VM CPU 최대(AWS)', `\`max_over_time((1 - avg(rate(node_cpu_seconds_total{job="sut-node",mode="idle"}[30s])))[${window}:5s] ${at})\``, ''],
    ['Tomcat 바쁜 스레드 최대', `\`max_over_time(tomcat_threads_busy_threads[${window}] ${at})\``, '최대 200'],
    ['힙 바닥(시작 2분)', `\`min_over_time(sum(jvm_memory_used_bytes{job="lia-core",area="heap"})[2m:5s] @ ${Math.min(unix(scenarioAt) + 120, unix(endedAt))})\``, ''],
    ['힙 바닥(끝 2분)', `\`min_over_time(sum(jvm_memory_used_bytes{job="lia-core",area="heap"})[2m:5s] @ ${unix(endedAt)})\``, '시작의 1.1배 이하'],
    ['GC 후 생존 데이터(끝)', `\`jvm_gc_live_data_size_bytes{job="lia-core"} @ ${unix(endedAt)}\``, ''],
    ['core 컨테이너 메모리 최대(로컬)', `\`max_over_time(container_memory_working_set_bytes{id=~"/docker/${coreId}.*"}[${window}] ${at})\``, '상한 4g'],
  ].map(([check, query, note]) => [check, query, note, '_기입_']);

  const markdown = `# ${reportNo} — ${scenario} (${date})

> 초안 — k6 \`handleSummary\` 가 만든다. Prometheus 값과 해석은 실행한 사람이 채운다. 기준·환경: [README](../README.md)

| 항목 | 값 |
|---|---|
| 판정 | **${verdict}** |
| 무릎(첫 불통과 단계) | ${knee ?? '없음'} |
| 최대 안정 처리량 | ${stable?.perSecond ? `${stable.perSecond.toFixed(2)} req/s (${stable.step} VU)` : '없음'} |
| 단계(VU) | ${plan.steps.join(' → ')}${span ? ` · 램프 ${plan.rampSeconds}s · 유지 ${plan.holdSeconds}s` : ''} |
| 시작 · 끝(KST) | ${kst(setupAt)} · ${kst(endedAt)} (unix ${unix(setupAt)}–${unix(endedAt)}) |
| 커밋 | ${__ENV.COMMIT || '-'} |
| k6 testid | ${reportNo} |
| 모의 LLM 지연(ms) | ${Object.entries(data.setup_data?.llmMs ?? {}).map(([purpose, delay]) => `${purpose} ${delay}`).join(' · ')} |
| 분석 기대 지연(ms) | ${Object.entries(data.setup_data?.expectedMs ?? {}).map(([analysisClass, delay]) => `${analysisClass} ${delay}`).join(' · ')} |

## 단계별

분석 overhead = 응답 시간 − 그 요청 종류가 기다리는 모의 LLM 지연의 합(200 응답만).

${table(['VU', '구간(unix)', '요청', '요청/s', '읽기 p95', '읽기 p99', '분석 overhead p95', '오류율', '판정'], stepRows.map(({ row }) => row))}

## 기준

${table(['지표', '임계', '결과'], criteria.map(({ key, expression, ok, sampled }) =>
  [`\`${key}\``, `\`${expression}\``, !sampled ? '표본 없음' : ok ? '통과' : '**불통과**']))}

## 경로별(전 구간, ms)

${table(['경로', '요청', 'p50', 'p95', 'p99', 'max'], ROUTES.map(route => [`\`${route}\``,
    value(`http_reqs{name:${route}}`, 'count') ?? 0, ...['med', 'p(95)', 'p(99)', 'max'].map(stat => ms(trend(`http_req_duration{name:${route}}`, stat)))]))}

## LLM 호출(V4)

k6 가 요청 종류로 계산한 기대 호출 수와 mock 이 받은 호출 수(재시도 제외). DB 쪽은
\`select purpose, count(*) from llm_calls where called_at >= to_timestamp(${unix(setupAt)}) group by 1\`.

${table(['purpose', 'k6 기대', 'mock 수신', 'llm_calls 행'], LLM_PURPOSES.map(purpose => [purpose,
    value(`expected_llm_calls{purpose:${purpose}}`, 'count') ?? 0, value(`mock_llm_calls{purpose:${purpose}}`, 'count') ?? 0, '_기입_']))}

## Prometheus(측정 후 기입)

단계 하나만 보려면 위 표의 구간으로 \`@\`·범위를 바꾼다.

${table(['검사', '쿼리', '기준', '값'], promRows)}

AWS 실행은 RDS CPU·연결 수·여유 메모리·IOPS 와 SUT 의 CPU 크레딧을 Grafana \`LIA · 부하 테스트\` 의 CloudWatch 패널에서, 쿼리별 실행시간·잠금 대기를 RDS Performance Insights(\`lia-loadtest-db\`) 상위 SQL·대기 이벤트에서 같은 구간으로 읽어 적는다.

## 해석

_먼저 막힌 자원, 무릎·한계점의 근거, 반복 실행 간 편차를 적는다._
`;
  const base = `${__ENV.REPORT_DIR || '.'}/${reportNo}-${scenario}-${date}`;
  return { [`${base}.md`]: markdown, [`${base}.json`]: JSON.stringify(data, null, 1), stdout: `${markdown}\n` };
}
