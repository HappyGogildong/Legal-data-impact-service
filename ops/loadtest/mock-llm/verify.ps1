# mock 과 mock 에 붙은 core 가 떠 있을 때 실행한다. 부하 테스트 스택: -CoreUrl http://localhost:18080 -MockUrl http://localhost:18090 -JdbcUrl jdbc:postgresql://localhost:15432/lia — docs/backend/observability.md §5.2
# DB 조회는 docker exec 대신 JDBC 로 한다: Docker 엔진이 멈춰도 5432 만 열려 있으면 된다.
param(
    [string]$CoreUrl = 'http://localhost:8080',
    [string]$MockUrl = 'http://localhost:8090',
    [string]$JdbcUrl = 'jdbc:postgresql://localhost:5432/lia'
)
$ErrorActionPreference = 'Stop'

$java = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin\java.exe' } else { 'java' }
$jdbcJar = Get-ChildItem "$env:USERPROFILE\.gradle\caches\modules-2\files-2.1\org.postgresql\postgresql" -Recurse -Filter 'postgresql-*.jar' |
    Where-Object Name -notlike '*-sources.jar' | Sort-Object Name -Descending | Select-Object -First 1
if (-not $jdbcJar) { throw 'PostgreSQL JDBC jar 가 Gradle 캐시에 없다 — core 를 한 번 빌드한다' }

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
    & $java -cp $jdbcJar.FullName "$PSScriptRoot\LlmCallsSince.java" $JdbcUrl $startedAt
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
