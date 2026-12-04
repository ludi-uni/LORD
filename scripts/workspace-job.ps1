# Fixed Windows Job Object supervisor; never chooses a provider or credentials.
$ErrorActionPreference='Stop'
try {
    $raw=$env:LORD_JOB_PAYLOAD
    Remove-Item Env:LORD_JOB_PAYLOAD -ErrorAction SilentlyContinue
    $cfg=ConvertFrom-Json -InputObject $raw
    if($cfg.nonce -notmatch '^[a-f0-9]{32}$' -or $cfg.ms -lt 1 -or $cfg.ms -gt 300000){throw 'invalid Job Object binding'}
    Add-Type -Path (Join-Path $PSScriptRoot 'workspace-job.cs')
    exit [LordWorkspaceJob]::Run($cfg.exe,[string[]]$cfg.argv,$cfg.cwd,$cfg.proof,$cfg.nonce,[int]$cfg.ms)
} catch {
    [Console]::Error.WriteLine('Workspace Job Object supervisor failed')
    exit 125
}
