// 사용자 경로로 web 을 몰고 증거를 .verify/evidence/<시각>-<여정>/ 에 남긴다.
// node .claude/skills/verify-lia/scripts/drive.mjs <home|laws|law-detail|info|ask>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const state = join(root, ".verify", "run");
const read = (name) => readFileSync(join(state, name), "utf8").trim();
const web = `http://localhost:${read("web.port")}`;
const core = `http://localhost:${read("core.port")}`;
const { chromium, expect } = createRequire(join(root, "web", "package.json"))("@playwright/test");

const journey = process.argv[2];
const evidence = join(root, ".verify", "evidence", `${new Date().toISOString().replace(/[:.]/g, "-")}-${journey}`);
mkdirSync(evidence, { recursive: true });
const steps = [];
let page;
const shot = async (name, note) => {
  // caret 숨김은 input 에 인라인 style 을 쓴다 — dev 하이드레이션 전에 찍으면 그 자체가 불일치로 잡힌다
  await page.screenshot({ path: join(evidence, `${steps.length + 1}-${name}.png`), fullPage: true, caret: "initial" });
  steps.push({ step: name, url: page.url(), note });
};
const api = async (path) => (await fetch(core + path)).json();
const sql = (query) =>
  execFileSync("docker", ["compose", "-f", join(root, "docker-compose.yml"), "exec", "-T", "db", "psql", "-U", "lia", "-d", "lia", "-tAc", query], { encoding: "utf8" }).trim();

const journeys = {
  async home() {
    const first = (await api("/api/v1/laws")).items[0];
    await page.goto(web + "/");
    const upcoming = page.getByRole("region", { name: "곧 시행되는 법령" });
    await expect(upcoming.getByRole("link", { name: first.title, exact: true })).toBeVisible();
    await shot("home", `곧 시행 첫 항목 = API 첫 항목 ${first.title}`);
    await upcoming.getByRole("link", { name: first.title, exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: first.title })).toBeVisible();
    await shot("detail", "홈에서 눌러 상세 도착");
  },

  async laws() {
    const quarter = (await api("/api/v1/laws?range=quarter")).items;
    await page.goto(web + "/laws");
    await shot("laws-default");
    await page.getByRole("link", { name: "3개월" }).click();
    await expect(page).toHaveURL(/range=quarter/);
    await expect(page.getByRole("link", { name: quarter.at(-1).title }).first()).toBeVisible();
    await shot("laws-quarter", `3개월 탭에 API 마지막 항목 ${quarter.at(-1).title} 보임 (${quarter.length}건)`);
  },

  async "law-detail"() {
    const law = (await api("/api/v1/laws")).items[0];
    const views = () => Number(sql(`select coalesce(sum(views),0) from law_views_daily where law_id='${law.lawId}'`));
    const before = views();
    await page.goto(`${web}/laws/${law.lawId}/${law.effectiveDate}`);
    await expect(page.getByRole("heading", { level: 1, name: law.title })).toBeVisible();
    await shot("detail", `${law.title} ${law.effectiveDate}`);
    const changed = page.getByRole("region", { name: /^바뀐 조문/ });
    await changed.getByRole("button").first().click();
    await shot("article-open", "바뀐 조문 첫 항목 펼침");
    await expect.poll(views, { timeout: 10_000 }).toBe(before + 1);
    steps.push({ step: "views-side-effect", note: `law_views_daily ${before} → ${views()}` });
  },

  async info() {
    const status = await api("/api/v1/data-status");
    await page.goto(web + "/info");
    const region = page.getByRole("region", { name: "데이터 현황" });
    await expect(region.getByText(`${status.pendingLawCount}건`)).toBeVisible();
    await shot("info", `수록 시행예정 ${status.pendingLawCount}건 = API`);
  },

  async ask() {
    try {
      readFileSync(join(state, "paid"));
    } catch {
      throw new Error("유료(Anthropic·OpenAI) — 사용자 승인 후 LIA_VERIFY_PAID=1 로 다시 launch 한다");
    }
    const before = Number(sql("select count(*) from llm_calls"));
    await page.goto(web + "/");
    await page.getByRole("textbox", { name: "질문" }).fill("근로기준법 뭐가 바뀌어?");
    await page.getByRole("button", { name: "질문 보내기" }).click();
    await expect(page).toHaveURL(/\/ask/);
    await page.waitForLoadState("networkidle", { timeout: 120_000 });
    await shot("answer");
    steps.push({ step: "llm-side-effect", note: `llm_calls ${before} → ${sql("select count(*) from llm_calls")}` });
  },
};

if (!journeys[journey]) {
  console.error(`여정: ${Object.keys(journeys).join(" | ")}`);
  process.exit(2);
}
const browser = await chromium.launch();
page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const consoleErrors = [];
// 익명의 GET /api/v1/account 401 은 정상 응답(익명 판정)인데 브라우저가 네트워크 실패로 찍는다
const anonymousProbe = (message) => message.location().url.endsWith("/api/v1/account") && message.text().includes("401");
page.on("console", (message) => message.type() === "error" && !anonymousProbe(message) && consoleErrors.push(message.text()));
page.on("pageerror", (error) => consoleErrors.push(error.message));
let failure;
try {
  await journeys[journey]();
} catch (e) {
  failure = e.message;
  await shot("failure", failure).catch(() => {});
} finally {
  await browser.close();
}
writeFileSync(join(evidence, "steps.json"), JSON.stringify({ journey, web, failure: failure ?? null, consoleErrors, steps }, null, 2));
console.log(`${failure ? "FAIL" : "PASS"} ${journey} — evidence ${evidence}`);
process.exit(failure ? 1 : 0);
