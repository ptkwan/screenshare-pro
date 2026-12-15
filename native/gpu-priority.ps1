param([Parameter(Mandatory=$true)][string]$Pids, [int]$Class = 2)

# Prioridade do app na fila da PLACA DE VIDEO (nao e a prioridade de CPU).
# Classes: 2 = normal, 3 = acima do normal, 4 = alta, 5 = tempo real.
# Se o Windows recusar a classe pedida, tenta a de baixo. Imprime uma linha
# "pid=classe" por processo com o que ficou valendo.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GpuPriority {
    [DllImport("gdi32.dll")] public static extern int D3DKMTSetProcessSchedulingPriorityClass(IntPtr process, int priority);
    [DllImport("gdi32.dll")] public static extern int D3DKMTGetProcessSchedulingPriorityClass(IntPtr process, out int priority);
    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
'@

foreach ($id in $Pids.Split(',')) {
    # PROCESS_SET_INFORMATION | PROCESS_QUERY_INFORMATION
    $handle = [GpuPriority]::OpenProcess(0x0600, $false, [int]$id)
    if ($handle -eq [IntPtr]::Zero) { "$id=-1"; continue }
    for ($c = $Class; $c -ge 2; $c--) {
        if ([GpuPriority]::D3DKMTSetProcessSchedulingPriorityClass($handle, $c) -eq 0) { break }
    }
    $now = -1
    [void][GpuPriority]::D3DKMTGetProcessSchedulingPriorityClass($handle, [ref]$now)
    "$id=$now"
    [void][GpuPriority]::CloseHandle($handle)
}
