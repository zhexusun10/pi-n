# Run only in the embedded shell, after the user's profile.
& {
    # Windows PowerShell 5.1 interprets brackets and backtick escapes in
    # its initial location even when ConPTY supplied the literal directory.
    $cwd = [Environment]::CurrentDirectory
    if ($PSVersionTable.PSVersion.Major -le 5 -and ($cwd.Contains('[') -or $cwd.Contains('`'))) {
        Set-Location -LiteralPath $cwd -ErrorAction SilentlyContinue
    }
    try {
        $fallback = (Get-PSReadLineKeyHandler -Chord Tab -ErrorAction Stop).Function
        if ($fallback -notin 'TabCompleteNext', 'Complete', 'MenuComplete') { return }
        if (-not [Microsoft.PowerShell.PSConsoleReadLine]::AcceptSuggestion) { return }

        Set-PSReadLineKeyHandler -Chord Tab -ErrorAction Stop -ScriptBlock {
            param($key, $arg)
            $before = $after = $null
            $cursor = 0
            [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$before, [ref]$cursor)
            if ($cursor -eq $before.Length) {
                # AcceptSuggestion returns void and leaves the buffer intact without a prediction.
                [Microsoft.PowerShell.PSConsoleReadLine]::AcceptSuggestion()
                [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$after, [ref]$cursor)
                if ($after -cne $before) { return }
            }
            [Microsoft.PowerShell.PSConsoleReadLine]::$fallback($key, $arg)
        }.GetNewClosure()
    } catch {
        # Older PSReadLine versions may not support prediction or key inspection.
    }
}
