// 부하 테스트 대시보드 생성기 — node ops/loadtest/grafana/dashboard.mjs > ops/loadtest/grafana/lia-loadtest.json
// CloudWatch 패널의 SUT_INSTANCE_ID 는 loadgen-setup.sh 가 채운다.
const PROM = { type: 'prometheus', uid: 'prometheus' };
const CW = { type: 'cloudwatch', uid: 'cloudwatch' };
const T = 'testid=~"$testid"';
const CORE = 'job="lia-core"';
const RATE = '[$__rate_interval]';

let id = 0;
let y = 0;
const panels = [];

function row(title) {
  panels.push({ id: ++id, type: 'row', title, collapsed: false, gridPos: { x: 0, y: y++, w: 24, h: 1 }, panels: [] });
}

/** 한 줄에 놓을 패널들 — w 합이 24 */
function line(...specs) {
  let x = 0;
  const h = Math.max(...specs.map(spec => spec.h ?? 8));
  for (const spec of specs) {
    panels.push(panel(spec, x, h));
    x += spec.w;
  }
  y += h;
}

function panel({ title, w, unit = 'none', prom, cw, threshold, softMax, min, desc }, x, h) {
  const targets = prom
    ? prom.map(([expr, legendFormat], index) => ({ refId: String.fromCharCode(65 + index), datasource: PROM, expr, legendFormat }))
    : cw.map((query, index) => ({
      refId: String.fromCharCode(65 + index), datasource: CW, region: 'ap-northeast-2', queryMode: 'Metrics',
      metricQueryType: 0, metricEditorMode: 0, matchExact: true, statistic: 'Average', period: '60', id: '', expression: '',
      ...query,
    }));
  const custom = { lineWidth: 2, fillOpacity: 5, ...(softMax !== undefined && { axisSoftMax: softMax }) };
  const defaults = { unit, custom, ...(min !== undefined && { min }) };
  if (threshold !== undefined) {
    defaults.thresholds = { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: threshold }] };
    custom.thresholdsStyle = { mode: 'line' };
  }
  return {
    id: ++id, type: 'timeseries', title, datasource: prom ? PROM : CW, gridPos: { x, y, w, h }, targets,
    fieldConfig: { defaults, overrides: [] }, ...(desc && { description: desc }),
    options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi', sort: 'desc' } },
  };
}

const rds = metricName => ({ namespace: 'AWS/RDS', metricName, dimensions: { DBInstanceIdentifier: 'lia-loadtest-db' }, label: metricName });
const ec2 = (metricName, statistic = 'Average') =>
  ({ namespace: 'AWS/EC2', metricName, statistic, dimensions: { InstanceId: 'SUT_INSTANCE_ID' }, label: metricName });
const nodeCpu = job => `1 - avg(rate(node_cpu_seconds_total{job="${job}",mode="idle"}${RATE}))`;
const nodeMemory = job => `1 - node_memory_MemAvailable_bytes{job="${job}"} / node_memory_MemTotal_bytes{job="${job}"}`;
const coreErrorRate = `(sum(rate(k6_http_reqs_total{${T},target="core",expected_response="false"}${RATE})) or 0 * sum(rate(k6_http_reqs_total{${T},target="core"}${RATE}))) / sum(rate(k6_http_reqs_total{${T},target="core"}${RATE}))`;

row('k6 — 사용자 쪽에서 본 결과');
line(
  { title: 'VU', w: 6, prom: [[`max(k6_vus{${T}})`, 'VU']] },
  { title: 'core 요청/s', w: 6, unit: 'reqps', prom: [[`sum(rate(k6_http_reqs_total{${T},target="core"}${RATE}))`, 'req/s']],
    desc: '최대 안정 처리량(MST) = 기준을 지킨 마지막 단계의 이 값. 보고서 첫 표에 적힌다.' },
  { title: '오류율 (기준 1%, 한계점 5%)', w: 6, unit: 'percentunit', min: 0, softMax: 0.05, threshold: 0.01, prom: [[coreErrorRate, '오류율']] },
  { title: '실패 — 상태별', w: 6, unit: 'reqps',
    prom: [[`sum by (status) (rate(k6_http_reqs_total{${T},target="core",expected_response="false"}${RATE}))`, '{{status}}']],
    desc: 'status 0 은 응답을 받지 못한 요청(시간 초과·연결 실패).' },
);
line(
  { title: '읽기 API p95 — 경로별 (기준 500ms)', w: 9, h: 9, unit: 's', threshold: 0.5,
    prom: [[`max by (name) (k6_http_req_duration_p95{${T},kind="read"})`, '{{name}}']],
    desc: 'k6 원격 쓰기는 태그 조합마다 p95 를 따로 낸다. 경로별 최댓값이라 전체 p95 보다 보수적이다. 판정은 보고서의 k6 요약값으로 한다.' },
  { title: '분석 서버 몫 p95·p99 (응답 − mock LLM 지연, 기준 500ms)', w: 9, h: 9, unit: 's', threshold: 0.5,
    prom: [[`max(k6_analysis_overhead_p95{${T}})`, 'p95'], [`max(k6_analysis_overhead_p99{${T}})`, 'p99']] },
  { title: 'Checks 통과율', w: 6, h: 9, unit: 'percentunit', min: 0, prom: [[`avg(k6_checks_rate{${T}})`, 'checks']],
    desc: '상태 코드로 못 잡는 실패(로그인 착지 주소 등)까지 포함한다.' },
);
line(
  { title: 'k6 vs 서버 p95 — $path', w: 12, unit: 's',
    prom: [[`max(k6_http_req_duration_p95{${T},name="$path"})`, 'k6(클라이언트)'],
      [`histogram_quantile(0.95, sum by (le) (rate(http_server_requests_seconds_bucket{${CORE},uri="$path"}${RATE})))`, '서버(Spring)']],
    desc: '차이 = 네트워크 + caddy + Tomcat 큐 대기. 서버 값은 히스토그램 버킷 경계로 근사된다.' },
  { title: '부하 발생기 CPU·메모리 (k6 포화 확인)', w: 12, unit: 'percentunit', min: 0, threshold: 0.8,
    prom: [[nodeCpu('loadgen-node'), 'CPU'], [nodeMemory('loadgen-node'), '메모리']],
    desc: '80% 를 넘긴 구간은 k6 가 병목일 수 있어 그 구간의 결과를 믿지 않는다.' },
);

row('core — 애플리케이션');
line(
  { title: 'CPU — core 프로세스(코어) · SUT VM(%)', w: 8, unit: 'none',
    prom: [[`rate(process_cpu_time_ns_total{${CORE}}${RATE}) / 1e9`, 'core 프로세스(코어, 상한 2)'], [`2 * (${nodeCpu('sut-node')})`, 'SUT VM 전체(코어)']] },
  { title: '메모리 — 힙 · Non-Heap', w: 8, unit: 'bytes',
    prom: [[`sum(jvm_memory_used_bytes{${CORE},area="heap"})`, 'heap(-Xmx512m)'], [`sum(jvm_memory_used_bytes{${CORE},area="nonheap"})`, 'non-heap']] },
  { title: 'GC 정지 — 최대 · 평균 · 초당 횟수', w: 8, unit: 's',
    prom: [[`max(jvm_gc_pause_seconds_max{${CORE}})`, '최대'],
      [`sum(rate(jvm_gc_pause_seconds_sum{${CORE}}${RATE})) / sum(rate(jvm_gc_pause_seconds_count{${CORE}}${RATE}))`, '평균'],
      [`sum(rate(jvm_gc_pause_seconds_count{${CORE}}${RATE}))`, '횟수/s']],
    desc: '히스토그램이 없어 p95 는 낼 수 없다. 최대값이 p99 악화 구간과 겹치는지 본다. 횟수/s 는 단위가 다르다.' },
);
line(
  { title: '서버 p95 — uri 별', w: 10, h: 9, unit: 's',
    prom: [[`histogram_quantile(0.95, sum by (le, uri) (rate(http_server_requests_seconds_bucket{${CORE},uri!~"/actuator.*"}${RATE})))`, '{{uri}}']] },
  { title: '서버 요청/s — 상태별', w: 7, h: 9, unit: 'reqps',
    prom: [[`sum by (status) (rate(http_server_requests_seconds_count{${CORE},uri!~"/actuator.*"}${RATE}))`, '{{status}}']] },
  { title: 'Tomcat · JVM 스레드', w: 7, h: 9,
    prom: [[`tomcat_threads_busy_threads{${CORE}}`, 'Tomcat busy'], [`tomcat_threads_config_max_threads{${CORE}}`, 'Tomcat max'],
      [`jvm_threads_live_threads{${CORE}}`, 'JVM live']] },
);

row('DB — 연결 풀과 RDS');
line(
  { title: 'Hikari 연결 — active · idle · pending · max', w: 8,
    prom: [[`hikaricp_connections_active{${CORE}}`, 'active'], [`hikaricp_connections_idle{${CORE}}`, 'idle'],
      [`hikaricp_connections_pending{${CORE}}`, 'pending(대기)'], [`hikaricp_connections_max{${CORE}}`, 'max']] },
  { title: 'Hikari 획득 시간 평균 · 타임아웃/s', w: 8, unit: 's',
    prom: [[`rate(hikaricp_connections_acquire_seconds_sum{${CORE}}${RATE}) / rate(hikaricp_connections_acquire_seconds_count{${CORE}}${RATE})`, '획득 평균'],
      [`rate(hikaricp_connections_timeout_total{${CORE}}${RATE})`, '타임아웃/s']] },
  { title: 'RDS CPU (%)', w: 8, unit: 'percent', min: 0, cw: [rds('CPUUtilization')] },
);
line(
  { title: 'RDS 연결 수', w: 6, cw: [rds('DatabaseConnections')] },
  { title: 'RDS 여유 메모리', w: 6, unit: 'bytes', cw: [rds('FreeableMemory')] },
  { title: 'RDS IOPS', w: 6, unit: 'iops', cw: [rds('ReadIOPS'), rds('WriteIOPS')] },
  { title: 'RDS 디스크 지연', w: 6, unit: 's', cw: [rds('ReadLatency'), rds('WriteLatency')],
    desc: '쿼리별 실행시간·잠금 대기는 RDS 콘솔의 Performance Insights(lia-loadtest-db) 에서 본다.' },
);

row('SUT 인스턴스 — CloudWatch (1분)');
line(
  { title: 'EC2 CPU (%)', w: 8, unit: 'percent', min: 0, cw: [ec2('CPUUtilization')] },
  { title: 'CPU 크레딧 — 잔량 · 초과 사용', w: 8, cw: [ec2('CPUCreditBalance'), ec2('CPUSurplusCreditBalance')],
    desc: 't4g.medium 기준 성능은 vCPU 당 20%. 초과 사용분은 unlimited 모드에서 과금된다.' },
  { title: '네트워크', w: 8, unit: 'bytes', cw: [ec2('NetworkIn', 'Sum'), ec2('NetworkOut', 'Sum')] },
);

const dashboard = {
  uid: 'lia-loadtest', title: 'LIA · 부하 테스트', tags: ['loadtest', 'k6'], timezone: 'browser', schemaVersion: 39,
  time: { from: 'now-30m', to: 'now' }, refresh: '5s', editable: true,
  templating: { list: [
    { name: 'testid', label: '보고서 번호', type: 'query', datasource: PROM, query: { query: 'label_values(k6_vus, testid)', refId: 'testid' },
      refresh: 2, includeAll: true, multi: true, sort: 3, current: { text: 'All', value: '$__all' } },
    { name: 'path', label: '비교 경로', type: 'query', datasource: PROM,
      query: { query: 'label_values(k6_http_req_duration_p95{kind="read"}, name)', refId: 'path' },
      refresh: 2, sort: 1, current: { text: '/api/v1/laws', value: '/api/v1/laws' } },
  ] },
  panels,
};
process.stdout.write(`${JSON.stringify(dashboard, null, 2)}\n`);
