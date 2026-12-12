param([Parameter(Mandatory=$true)][string]$PathBinary)

# Only send executable locations back to LORD. No Codex or login commands here.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$candidates = [ordered]@{}
try {
    $package = Get-AppxPackage -Name OpenAI.Codex | Where-Object {
        $_.PublisherId -eq '2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store' -and $_.Status -eq 'Ok'
    } | Select-Object -First 1
    if ($package.InstallLocation) {
        $candidates[(Join-Path $package.InstallLocation 'app\resources\codex.exe')] = 'desktop'
    }
} catch {
    # Appx is not available on every Windows host.
}
if ($env:LOCALAPPDATA) {
    $candidates[(Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin\codex.exe')] = 'standalone'
}
if (!$candidates.Contains($PathBinary)) { $candidates[$PathBinary] = 'path' }
$verified = foreach ($binary in $candidates.Keys) {
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $binary
        if ($signature.Status -eq 'Valid' -and
            $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -eq 'OpenAI OpCo, LLC') {
            [PSCustomObject]@{ binary = $binary; source = $candidates[$binary] }
        }
    } catch {
        # A missing or unverifiable file must not be executed to probe its version.
    }
}
ConvertTo-Json -InputObject @($verified) -Compress
