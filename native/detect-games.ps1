param([int]$IntervalSeconds = 10)

# Fica rodando e, a cada intervalo, imprime UMA linha de JSON com os processos
# que têm janela principal (pid, nome, caminho do .exe, hwnd, título). Quem
# decide o que é jogo é o main.js -- aqui só lista. Um processo só, aberto uma
# vez: abrir um PowerShell novo a cada checagem custaria mais CPU (e a ideia é
# não pesar enquanto a pessoa joga).
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

while ($true) {
    $list = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
        [pscustomobject]@{
            pid   = $_.Id
            name  = $_.ProcessName
            path  = $_.Path
            hwnd  = [int64]$_.MainWindowHandle
            title = $_.MainWindowTitle
        }
    })
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $list -Compress))
    [Console]::Out.Flush()
    Start-Sleep -Seconds $IntervalSeconds
}
