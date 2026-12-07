// node ops/loadtest/k6/run.mjs <smoke|target|capacity|stampede> [k6 run 인자...] — docs/loadtest/README.md
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [scenario = 'smoke', ...k6Args] = process.argv.slice(2);
const here = fileURLToPath(new URL('.', import.meta.url));
const reportDir = process.env.REPORT_DIR ?? fileURLToPath(new URL('../../../docs/loadtest/reports/', import.meta.url));
mkdirSync(reportDir, { recursive: true });

const numbers = readdirSync(reportDir).map(file => Number.parseInt(file, 10)).filter(Number.isFinite);
const reportNo = String(Math.max(0, ...numbers) + 1).padStart(3, '0');
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: 20000 }).trim();
const commit = () => run('git', ['rev-parse', '--short', 'HEAD']) + (run('git', ['status', '--porcelain', '--untracked-files=no']) ? '-dirty' : '');
const containerId = name => run('docker', ['inspect', '-f', '{{.Id}}', name]);

const result = spawnSync('k6', ['run', '-o', 'experimental-prometheus-rw', '--tag', `testid=${reportNo}`, ...k6Args, 'main.js'], {
  cwd: here, stdio: 'inherit',
  env: {
    ...process.env,
    K6_PROMETHEUS_RW_SERVER_URL: process.env.K6_PROMETHEUS_RW_SERVER_URL ?? 'http://localhost:19090/api/v1/write',
    K6_PROMETHEUS_RW_TREND_STATS: 'p(95),p(99),max',
    SCENARIO: scenario, REPORT_NO: reportNo, REPORT_DIR: reportDir,
    COMMIT: process.env.COMMIT ?? commit(),
    CORE_CONTAINER_ID: process.env.CORE_CONTAINER_ID ?? containerId('lia-loadtest-core-1'),
    DB_CONTAINER_ID: process.env.DB_CONTAINER_ID ?? containerId('lia-loadtest-db-1'),
  },
});
process.exitCode = result.status ?? 1;
