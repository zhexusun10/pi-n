# Read-only facts. No Start-Process, registry writes, shell integration or cleanup.
param([string]$Consent, [string]$Root, [switch]$Released)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if ($Consent -cne 'I-OWN-DISPOSABLE-PIN-10B' -or [Environment]::MachineName -ne 'PIN-VM-10B' -or
    [Environment]::UserName -notmatch '^[\u4e00-\u9fff]{3}$' -or ![Environment]::Is64BitProcess) {
    throw 'Disposable VM only'
}
$machine = Get-CimInstance Win32_ComputerSystem
if (!$machine.HypervisorPresent -or $machine.PartOfDomain -or
    $machine.Model -notmatch '^(Virtual Machine|VMware Virtual Platform|VirtualBox)$' -or
    @(Get-CimInstance Win32_NetworkAdapter -Filter 'NetEnabled = TRUE').Count) {
    throw 'Expected an offline standalone VM'
}
$uuid = (Get-CimInstance Win32_ComputerSystemProduct).UUID
if (!$Root) { @{ uuid = $uuid } | ConvertTo-Json -Compress; return }
if ((Get-CimInstance Win32_LogicalDisk -Filter "DeviceID = 'C:'").DriveType -ne 3 -or
    ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Use a local fixed disk and an unelevated account'
}
foreach ($hive in @('HKCU:', 'HKLM:')) {
    if (Test-Path -LiteralPath "$hive\Software\Policies\Microsoft\Edge\WebView2") {
        throw 'WebView2 policy override'
    }
}
$profileDir = "C:\Users\$([Environment]::UserName)"
$roaming = "$profileDir\AppData\Roaming"
$local = "$profileDir\AppData\Local"
if ([Environment]::GetFolderPath('ApplicationData') -ne $roaming -or
    [Environment]::GetFolderPath('LocalApplicationData') -ne $local -or
    $env:USERPROFILE -ne $profileDir -or $env:APPDATA -ne $roaming -or $env:LOCALAPPDATA -ne $local) {
    throw 'Redirected user profile'
}
$id = 'io.github.zhexusun10.pi-n'
$processes = @(Get-CimInstance Win32_Process)
$apps = @($processes | Where-Object { $_.Name -match '^(pi-n(-desktop|-acp)?|Pi\^n)\.exe$' })
$listeners = @(Get-NetTCPConnection -State Listen)
$ports = @()
$children = @()
if ($Root) {
    if ($Root -notmatch '^C:\\PiN-Lab\\PiN Test \[[a-f0-9-]{36}\]$') { throw 'Unexpected VM root' }
    $dir = [regex]::Escape("$Root\WebView2")
    $children = @($processes | Where-Object {
        ($_.ExecutablePath -and $_.ExecutablePath.StartsWith("$Root\", [StringComparison]::OrdinalIgnoreCase)) -or
        ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -match $dir)
    })
    foreach ($listener in $listeners) {
        $owner = $children | Where-Object ProcessId -eq $listener.OwningProcess
        $owned = $null -ne $owner -and $owner.Name -eq 'msedgewebview2.exe' -and
            $owner.CommandLine -match "(?:^|\s)(?:\x22--user-data-dir=|--user-data-dir=\x22)$dir(?:\\EBWebView)?\x22(?:\s|$)"
        $ports += @{ pid = $listener.OwningProcess; port = $listener.LocalPort; address = $listener.LocalAddress;
            parent = $owner.ParentProcessId; profile = $owned }
    }
}
if ($Released) {
    if (!$Root -or $apps.Count -or $children.Count) { throw 'Not released' }
    $handle = [IO.File]::Open("$roaming\$id\data\runtime.lock", 'Open', 'Read', 'None')
    $handle.Dispose()
}
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$startup = @()
if (Test-Path -LiteralPath $runKey) {
    $run = Get-Item -LiteralPath $runKey
    $startup = @($run.GetValueNames() | Where-Object { $_ -match '^Pi(\^|-)?n(-desktop)?$' } | ForEach-Object { $run.GetValue($_) })
}
$links = foreach ($folder in @('DesktopDirectory','Programs')) {
    $base = [Environment]::GetFolderPath($folder)
    if (!$base.StartsWith("$profileDir\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Redirected shortcuts' }
    foreach ($name in @('Pi^n.lnk','Pi^n\Pi^n.lnk')) {
        if (Test-Path -LiteralPath "$base\$name" -PathType Leaf) { "$folder\$name" }
    }
}
@{
    uuid = $uuid
    pids = @($processes | ForEach-Object { $_.ProcessId })
    roaming = $roaming
    profileExists = (Test-Path -LiteralPath "$roaming\$id") -or (Test-Path -LiteralPath "$local\$id")
    git = [bool](Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)
    startup = $startup
    links = @($links)
    path = @([Environment]::GetEnvironmentVariable('Path','Machine'), [Environment]::GetEnvironmentVariable('Path','User'))
    apps = @($apps | ForEach-Object {
        @{ pid = $_.ProcessId; parent = $_.ParentProcessId; image = $_.ExecutablePath; born = $_.CreationDate.Ticks.ToString() }
    })
    children = @($children | ForEach-Object { $_.ProcessId })
    sampledAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    resources = @($children | ForEach-Object {
        @{ pid = $_.ProcessId; name = $_.Name; born = $_.CreationDate.Ticks.ToString()
           workingSetBytes = [double]$_.WorkingSetSize
           cpuMs = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000 }
    })
    ports = $ports
} | ConvertTo-Json -Depth 5 -Compress
