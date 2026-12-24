[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string] $InstallDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Stop-PiNInstallationRuntime {
    param(
        [Parameter(Mandatory = $true)]
        [string] $InstallDirectory,
        [object[]] $Processes = ([System.Diagnostics.Process]::GetProcessesByName('pi-n') +
            [System.Diagnostics.Process]::GetProcessesByName('pi-n-acp') +
            [System.Diagnostics.Process]::GetProcessesByName('node'))
    )

    # Only this installation's bundled executables, matched by exact path: the
    # backend, the ACP adapter and the bundled Node. Never touch another Pi^n
    # installation, the desktop GUI, or a system/user Node on PATH.
    $expectedPaths = @(
        [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($InstallDirectory, 'runtime', 'pi-n.exe')),
        [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($InstallDirectory, 'runtime', 'pi-n-acp.exe')),
        [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($InstallDirectory, 'node', 'node.exe'))
    )
    foreach ($process in $Processes) {
        try {
            # Hold a process handle through identification and termination, so
            # an exited process's PID cannot identify an unrelated replacement.
            try { $null = $process.Handle } catch { continue }
            if ($process.HasExited) { continue }

            # CIM can inspect a 64-bit backend from the 32-bit PowerShell that
            # a 32-bit NSIS installer may launch. MainModule cannot do that.
            try {
                $details = Get-CimInstance -ClassName Win32_Process -Filter (
                    'ProcessId = {0}' -f [int] $process.Id
                ) -ErrorAction Stop
            } catch {
                if ($process.HasExited) { continue }
                throw
            }
            if ($null -eq $details -or [string]::IsNullOrEmpty($details.ExecutablePath)) {
                continue
            }
            $actualPath = [System.IO.Path]::GetFullPath($details.ExecutablePath)
            $isOurs = $false
            foreach ($expectedPath in $expectedPaths) {
                if ([string]::Equals($actualPath, $expectedPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $isOurs = $true
                    break
                }
            }
            if (-not $isOurs) {
                continue
            }

            try {
                $process.Kill()
                if (-not $process.WaitForExit(5000)) {
                    throw 'The old Pi^n runtime did not stop. Close this installation and retry.'
                }
            } catch {
                if (-not $process.HasExited) { throw }
            }
        } finally {
            $process.Dispose()
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        Stop-PiNInstallationRuntime -InstallDirectory $InstallDirectory
    } catch {
        [Console]::Error.WriteLine(('Cannot stop the old Pi^n runtime: {0}' -f $_.Exception.Message))
        exit 1
    }
    exit 0
}
