-- 오늘 발견 후보가 될 수 있는 법령(시행예정·시행일 미도래)마다 청크 벡터 1개 — mock 임베딩이 실제 후보를 내도록
SELECT DISTINCT ON (v.metadata->>'lawId') v.embedding
FROM vector_store v
JOIN law_versions l ON l.law_id = v.metadata->>'lawId' AND l.effective_date::text = v.metadata->>'efYd'
WHERE l.status = '시행예정' AND l.effective_date >= CAST(now() AT TIME ZONE 'Asia/Seoul' AS date)
ORDER BY v.metadata->>'lawId', v.id
LIMIT 64;
