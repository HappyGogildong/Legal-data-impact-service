import { readFileSync } from 'node:fs';

const [coreUrl = 'http://localhost:18080', mockUrl = 'http://localhost:18090'] = process.argv.slice(2);
const pool = JSON.parse(readFileSync(new URL('./queries.json', import.meta.url), 'utf8'));

await fetch(`${mockUrl}/__mock/reset`, { method: 'POST', body: JSON.stringify({ '*': { fixedMs: 0, msPerOutputToken: 0 } }) });

async function analyze(query) {
  const response = await fetch(`${coreUrl}/api/v1/analyses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }),
  });
  return { status: response.status, body: response.ok ? await response.json() : await response.text() };
}

const failures = [];
for (const query of pool.named) {
  const { status, body } = await analyze(query);
  const title = query.match(/「(.+)」/)[1];
  if (status !== 200 || body.resolution !== 'RESOLVED' || body.law?.title !== title) {
    failures.push(`named ${query} -> ${status} ${body.resolution ?? body} ${body.law?.title ?? ''}`);
  }
}
for (const { query } of pool.discovery) {
  const { status, body } = await analyze(query);
  if (status !== 200 || !(body.discovery?.candidates?.length > 0)) failures.push(`discovery ${query} -> ${status} ${body.resolution ?? body}`);
}
for (const query of pool.refuse) {
  const { status } = await analyze(query);
  if (status !== 200) failures.push(`refuse ${query} -> ${status}`);
}

await fetch(`${mockUrl}/__mock/reset`, { method: 'POST', body: '{}' });
console.log(`named ${pool.named.length} · discovery ${pool.discovery.length} · refuse ${pool.refuse.length}`);
failures.forEach(failure => console.log(`FAIL ${failure}`));
process.exitCode = failures.length ? 1 : 0;
