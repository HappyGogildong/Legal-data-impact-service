# mock 과 mock 에 붙은 core 가 떠 있을 때 실행한다. 부하 테스트 스택: -CoreUrl http://localhost:18080 -MockUrl http://localhost:18090 -DbContainer lia-loadtest-db-1 — docs/backend/observability.md §5.2
param(
    [string]$CoreUrl = 'http://localhost:8080',
    [string]$MockUrl = 'http://localhost:8090',
    [string]$DbContainer = 'legislativeimpactanalyzer-db-1'
)
$ErrorActionPreference = 'Stop'

function Send-Query($query) {
    $bytes = [Text.Encoding]::UTF8.GetBytes((@{ query = $query } | ConvertTo-Json))
    Invoke-RestMethod -Method Post "$CoreUrl/api/v1/analyses" -ContentType 'application/json' -Body $bytes
}

function Show-Comparison($startedAt) {
    Write-Host "`n[mock /__mock/counters]" -ForegroundColor Cyan
    (Invoke-RestMethod "$MockUrl/__mock/counters").routes.PSObject.Properties | ForEach-Object {
        $counters = $_.Value
        [pscustomobject]@{ route = $_.Name; requests = $counters.requests; retries = $counters.retries; ok = $counters.ok
            error = $counters.error; inputTokens = $counters.inputTokens; outputTokens = $counters.outputTokens }
    } | Format-Table -AutoSize | Out-String | Write-Host
    Write-Host "[DB llm_calls since $startedAt]" -ForegroundColor Cyan
    docker exec $DbContainer psql -U lia -d lia -c "select purpose, count(*) as rows, count(*) filter (where succeeded) ok, sum(input_tokens) input, sum(output_tokens) output from llm_calls where called_at >= '$startedAt' group by 1 order by 1"
}

Write-Host '=== 1. 정상 경로 ===' -ForegroundColor Yellow
$run = Invoke-RestMethod -Method Post "$MockUrl/__mock/reset" -Body '{}'
Write-Host "run $($run.run) startedAt $($run.startedAt)"
$reference = Send-Query '「주택법」 뭐가 바뀌어?'
Write-Host "REFERENCE  「주택법」 -> $($reference.resolution) lawId=$($reference.law.lawId)"
$discovery = Send-Query '전세사기 피해자를 지원하는 법이 있어?'
Write-Host "DISCOVERY  전세사기 -> $($discovery.resolution) candidates=$($discovery.discovery.candidates.Count)"
Start-Sleep 2   # llm_calls 는 비동기 기록 대기열로 쓰인다
Show-Comparison $run.startedAt

Write-Host "`n=== 2. 오류 주입 CLASSIFY errorRate 0.5 ===" -ForegroundColor Yellow
$run = Invoke-RestMethod -Method Post "$MockUrl/__mock/reset" -Body '{"CLASSIFY":{"errorRate":0.5,"fixedMs":0,"msPerOutputToken":0}}'
Write-Host "run $($run.run) startedAt $($run.startedAt)"
foreach ($i in 1..4) {
    try { Write-Host "request $i -> $((Send-Query '「주택법」 뭐가 바뀌어?').resolution)" }
    catch { Write-Host "request $i -> $($_.Exception.Response.StatusCode.value__) 실패" -ForegroundColor Red }
}
Start-Sleep 2
Show-Comparison $run.startedAt
Invoke-RestMethod -Method Post "$MockUrl/__mock/reset" -Body '{}' | Out-Null
