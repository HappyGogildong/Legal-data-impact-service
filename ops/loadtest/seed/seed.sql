-- 부하 테스트 사용자 1,000명(google user-1..user-1000) — 계정·동의·프로필·북마크·구독·이력과 최근 30일 조회 수.
-- 다시 돌리면 같은 상태로 되돌아간다(부하 실행이 남긴 이 사용자들의 북마크·구독·이력과 최근 30일 조회 수도). user-% 가 아닌 계정은 건드리지 않는다.
--   docker exec -i lia-loadtest-db-1 psql -U lia -d lia -v ON_ERROR_STOP=1 < ops/loadtest/seed/seed.sql
-- 처리방침 버전이 core 의 lia.privacy.policy-version 과 다르면 Layer B 가 동의 만료로 막는다: -v policy_version=...
\if :{?policy_version}
\else
  \set policy_version draft-2026-09
\endif

BEGIN;

-- 다시 돌려도 같은 값이 나오도록 난수 대신 hashtext(키) 를 쓴다(& 2147483647 로 음수를 없앤다)

INSERT INTO accounts (user_id, provider, provider_id, created_at)
SELECT gen_random_uuid(), 'google', 'user-' || n, now() - make_interval(days => n % 180)
FROM generate_series(1, 1000) n
ON CONFLICT (provider, provider_id) DO NOTHING;

CREATE TEMP TABLE seed_users ON COMMIT DROP AS
SELECT substring(provider_id FROM 6)::int AS n, user_id, created_at
FROM accounts
WHERE provider = 'google' AND provider_id ~ '^user-[0-9]+$' AND substring(provider_id FROM 6)::int BETWEEN 1 AND 1000;

-- 시행예정 법령을 해시 순서로 줄 세워, 앞쪽일수록 자주 고르게 한다(제곱 분포 — 상위 10% 가 약 30%)
CREATE TEMP TABLE seed_laws ON COMMIT DROP AS
SELECT row_number() OVER (ORDER BY hashtext(law_id), law_id) AS rank, law_id, effective_date, revision, status, title
FROM (SELECT DISTINCT ON (law_id) law_id, effective_date, revision, status, title
      FROM law_versions WHERE status = '시행예정' ORDER BY law_id, effective_date) pending;

CREATE TEMP TABLE seed_sido (label text, weight int, upper_bound int) ON COMMIT DROP;
-- 인구 비중을 반올림한 가중치(합 100)
INSERT INTO seed_sido (label, weight)
VALUES ('경기도', 26), ('서울특별시', 19), ('부산광역시', 6), ('경상남도', 6), ('인천광역시', 6), ('경상북도', 5),
       ('대구광역시', 5), ('충청남도', 4), ('전라남도', 3), ('전북특별자치도', 3), ('충청북도', 3),
       ('강원특별자치도', 3), ('대전광역시', 3), ('광주광역시', 3), ('울산광역시', 2), ('제주특별자치도', 2),
       ('세종특별자치시', 1);
UPDATE seed_sido s SET upper_bound = c.cumulative
FROM (SELECT label, sum(weight) OVER (ORDER BY weight DESC, label) AS cumulative FROM seed_sido) c
WHERE s.label = c.label;

INSERT INTO user_profiles (user_id, purposes, age, occupation, employment_type, household_type, housing_type,
                           region_sido, policy_version, consented_at, updated_at)
SELECT u.user_id,
       ARRAY(SELECT DISTINCT p FROM unnest(ARRAY[
             purpose[1 + (hashtext('purpose1:' || u.n)::bigint & 2147483647) % 8],
             CASE WHEN (hashtext('purpose2?:' || u.n)::bigint & 2147483647) % 2 = 0
                  THEN purpose[1 + (hashtext('purpose2:' || u.n)::bigint & 2147483647) % 8] END]) p
             WHERE p IS NOT NULL ORDER BY p),
       20 + (hashtext('age:' || u.n)::bigint & 2147483647) % 55,
       (ARRAY['사무','서비스','생산','전문','자영','농림어업','학생','무직'])[1 + (hashtext('occupation:' || u.n)::bigint & 2147483647) % 8],
       (ARRAY['임금근로','자영업','프리랜서','무직·은퇴','학생'])[1 + (hashtext('employment:' || u.n)::bigint & 2147483647) % 5],
       (ARRAY['1인','부부','부부+자녀','한부모','기타'])[1 + (hashtext('household:' || u.n)::bigint & 2147483647) % 5],
       (ARRAY['자가','전세','월세','기타'])[1 + (hashtext('housing:' || u.n)::bigint & 2147483647) % 4],
       (SELECT label FROM seed_sido WHERE upper_bound > (hashtext('sido:' || u.n)::bigint & 2147483647) % 100
        ORDER BY upper_bound LIMIT 1),
       :'policy_version', u.created_at, u.created_at
FROM seed_users u,
     LATERAL (SELECT ARRAY['생활·주거','세금·재정','근로·고용','사업·창업','복지·의료','교육·양육','관심사 모니터링','기타'] AS purpose) labels
ON CONFLICT (user_id) DO UPDATE SET
    purposes = excluded.purposes, age = excluded.age, occupation = excluded.occupation,
    employment_type = excluded.employment_type, household_type = excluded.household_type,
    housing_type = excluded.housing_type, region_sido = excluded.region_sido,
    policy_version = excluded.policy_version, consented_at = excluded.consented_at, updated_at = excluded.updated_at;

-- 사용자마다 0~5개 북마크, 0~3개 구독, 0~3개 이력
CREATE TEMP TABLE seed_picks ON COMMIT DROP AS
SELECT DISTINCT ON (kind, u.user_id, l.law_id) kind, u.n, u.user_id, u.created_at, slot, l.*
FROM seed_users u
CROSS JOIN (VALUES ('bookmark', 5), ('subscription', 3), ('history', 3)) k(kind, max_count)
CROSS JOIN LATERAL generate_series(1, ((hashtext(kind || ':count:' || u.n)::bigint & 2147483647) % (max_count + 1))::int) slot
JOIN seed_laws l ON l.rank = 1 + floor((SELECT count(*) FROM seed_laws)
                                       * power((hashtext(kind || ':' || u.n || ':' || slot)::bigint & 2147483647) / 2147483648.0, 2))
ORDER BY kind, u.user_id, l.law_id, slot;

DELETE FROM law_bookmarks b USING seed_users u
WHERE b.user_id = u.user_id
  AND NOT EXISTS (SELECT 1 FROM seed_picks p WHERE p.kind = 'bookmark' AND p.user_id = b.user_id AND p.law_id = b.law_id);
INSERT INTO law_bookmarks (user_id, law_id, created_at)
SELECT user_id, law_id, created_at + make_interval(days => slot) FROM seed_picks WHERE kind = 'bookmark'
ON CONFLICT (user_id, law_id) DO NOTHING;

DELETE FROM law_subscriptions s USING seed_users u
WHERE s.user_id = u.user_id
  AND NOT EXISTS (SELECT 1 FROM seed_picks p WHERE p.kind = 'subscription' AND p.user_id = s.user_id AND p.law_id = s.law_id);
INSERT INTO law_subscriptions (user_id, law_id, notify_before, created_at)
SELECT user_id, law_id, (ARRAY[0, 1, 7, 30])[1 + (hashtext('notify:' || n || ':' || law_id)::bigint & 2147483647) % 4],
       created_at + make_interval(days => slot)
FROM seed_picks WHERE kind = 'subscription'
ON CONFLICT (user_id, law_id) DO UPDATE SET notify_before = excluded.notify_before;

DELETE FROM analysis_history h USING seed_users u
WHERE h.user_id = u.user_id
  AND NOT EXISTS (SELECT 1 FROM seed_picks p WHERE p.kind = 'history' AND p.user_id = h.user_id
                  AND h.analysis_id = 'seed-' || p.law_id);
-- 목록 조회는 스냅샷을 읽지 않는다 — 최소 형태만 둔다
INSERT INTO analysis_history (user_id, analysis_id, query, law_id, effective_date, law_title, law_revision, law_status,
                              snapshot, created_at)
SELECT user_id, 'seed-' || law_id, '「' || title || '」 뭐가 바뀌어?', law_id, effective_date, title, revision, status,
       '{"version":1,"answers":[]}'::jsonb, created_at + make_interval(days => slot)
FROM seed_picks WHERE kind = 'history'
ON CONFLICT (user_id, analysis_id) DO NOTHING;

-- 최근 30일 조회 수 — 앞 순위일수록 많이(1/순위), 날마다 ±50%. 이 기간의 다른 행(부하 실행의 조회 신호)은 지워
-- 실행마다 같은 자주 찾는 법령 순위에서 출발한다
CREATE TEMP TABLE seed_views ON COMMIT DROP AS
SELECT l.law_id, l.effective_date, d.view_date,
       floor(300.0 / l.rank * (0.5 + (hashtext('views:' || l.law_id || ':' || d.view_date)::bigint & 2147483647) / 2147483648.0))::int AS views
FROM seed_laws l
CROSS JOIN (SELECT (timezone('Asia/Seoul', now())::date - offset_days) AS view_date FROM generate_series(0, 29) offset_days) d
WHERE l.rank <= 300;

DELETE FROM law_views_daily v
WHERE v.view_date > timezone('Asia/Seoul', now())::date - 30
  AND NOT EXISTS (SELECT 1 FROM seed_views s
                  WHERE s.law_id = v.law_id AND s.effective_date = v.effective_date AND s.view_date = v.view_date);
INSERT INTO law_views_daily (law_id, effective_date, view_date, views)
SELECT law_id, effective_date, view_date, views FROM seed_views
ON CONFLICT (law_id, effective_date, view_date) DO UPDATE SET views = excluded.views;

COMMIT;

SELECT 'accounts' AS table_name, count(*) FROM accounts WHERE provider = 'google' AND provider_id ~ '^user-[0-9]+$'
UNION ALL SELECT 'user_profiles', count(*) FROM user_profiles p JOIN accounts a USING (user_id) WHERE a.provider_id ~ '^user-[0-9]+$'
UNION ALL SELECT 'law_bookmarks', count(*) FROM law_bookmarks b JOIN accounts a USING (user_id) WHERE a.provider_id ~ '^user-[0-9]+$'
UNION ALL SELECT 'law_subscriptions', count(*) FROM law_subscriptions s JOIN accounts a USING (user_id) WHERE a.provider_id ~ '^user-[0-9]+$'
UNION ALL SELECT 'analysis_history', count(*) FROM analysis_history h JOIN accounts a USING (user_id) WHERE a.provider_id ~ '^user-[0-9]+$'
UNION ALL SELECT 'law_views_daily(30d)', count(*) FROM law_views_daily WHERE view_date > timezone('Asia/Seoul', now())::date - 30
UNION ALL SELECT 'other accounts', count(*) FROM accounts WHERE NOT (provider = 'google' AND provider_id ~ '^user-[0-9]+$');
