param(
    [Parameter(Mandatory=$true)][string]$NodePath,
    [Parameter(Mandatory=$true)][ValidateSet('minimized','browser')][string]$Mode
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$loader = Join-Path $env:LOCALAPPDATA 'LORD\production-access\Load-LORD-Access.ps1'
foreach ($file in @($loader,$NodePath,(Join-Path $PSScriptRoot 'server.mjs'))) {
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected file binding' }
}
if ([IO.Path]::GetFileName($NodePath) -ne 'node.exe' -or -not [IO.Path]::IsPathRooted($NodePath)) { throw 'Invalid Node.js path' }
Set-Location -LiteralPath $repo
. $loader
if ($env:LORD_AUTH_MODE -cne 'access' -or !$env:LORD_ACCESS_ORIGIN -or !$env:LORD_ACCESS_OWNER_SUB -or
    !$env:LORD_ACCESS_TEAM -or !$env:LORD_ACCESS_AUD -or $env:LORD_DATA_DIR -or $env:LORD_G7B3 -eq '1' -or
    $env:LORD_ORCHESTRATION_REGISTRATION -or $env:LORD_PROJECTS_ROOT) { throw 'Unexpected Access configuration' }
$env:LORD_MODE = 'LIMITED_LIVE'
$env:LORD_G7B2 = '1'
if (Get-NetTCPConnection -LocalPort 4796 -State Listen -ErrorAction SilentlyContinue) { exit 0 }
& $NodePath 'g6a/server.mjs' "--startup-$Mode"
exit $LASTEXITCODE
