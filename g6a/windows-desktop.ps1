param(
    [ValidateSet('Status','Apply','Notify','StatusAccess','ApplyAccess','NotifyAccess','OpenAccess')][string]$Action,
    [string]$First, [string]$Second, [string]$Third
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-LordShortcut($Node, $Entry, $Mode) {
    if ([IO.Path]::GetFileName($Entry) -ceq 'start-access-desktop.ps1') {
        return @{
            Target = Join-Path $PSHOME 'powershell.exe'
            Arguments = '-NoLogo -NoProfile -NonInteractive -File "' + $Entry + '" -NodePath "' + $Node + '" -Mode ' + $Mode
            Description = 'LORD Access desktop startup v1'
        }
    }
    return @{ Target=$Node; Arguments='"' + $Entry + '" --startup-' + $Mode; Description='LORD normal desktop startup v1' }
}

function Get-LordLinkMode($Shell, $File, $Node, $Entry) {
    if (-not (Test-Path -LiteralPath $File)) { return 'off' }
    $item = Get-Item -LiteralPath $File -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'conflict' }
    $link = $Shell.CreateShortcut($File)
    if ($link.WorkingDirectory -ne [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Entry)) -or
        $link.WindowStyle -ne 7) { return 'conflict' }
    foreach ($mode in 'minimized','browser') {
        $expected = Get-LordShortcut $Node $Entry $mode
        if ($link.Description -ceq $expected.Description -and $link.TargetPath -eq $expected.Target -and
            $link.Arguments -ceq $expected.Arguments) { return $mode }
    }
    return 'conflict'
}

function Set-LordLinkMode($Shell, $File, $Node, $Entry, $Mode, $Previous) {
    if ($Mode -cnotin @('off','minimized','browser') -or $Previous -cnotin @('off','minimized','browser')) { throw 'Invalid mode' }
    if ((Get-LordLinkMode $Shell $File $Node $Entry) -ne $Previous) { return 'conflict' }
    if ($Mode -eq 'off') {
        if ($Previous -ne 'off') { Remove-Item -LiteralPath $File -ErrorAction Stop }
    } elseif ($Mode -ne $Previous) {
        $link = $Shell.CreateShortcut($File)
        $expected = Get-LordShortcut $Node $Entry $Mode
        $link.TargetPath = $expected.Target
        $link.Arguments = $expected.Arguments
        $link.WorkingDirectory = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Entry))
        $link.Description = $expected.Description
        $link.WindowStyle = 7
        $link.Save()
    }
    return Get-LordLinkMode $Shell $File $Node $Entry
}

function Get-LordNotice([int]$Completed, [int]$Held) {
    if ($Completed -lt 0 -or $Held -lt 0) { throw 'Invalid counts' }
    $parts = @()
    if ($Completed) { $parts += "完了 $Completed 件" }
    if ($Held) { $parts += "保留 $Held 件" }
    if (-not $parts.Count) { return 'LORD のテスト通知です。' }
    return ($parts -join '、') + '。依頼一覧で確認できます。'
}

function Get-LordOrigin([string]$Target,[bool]$Production) {
    if ($Production) {
        if ($Target -cnotmatch '\Ahttps://[a-z0-9.-]+\.[a-z]{2,}\z' -or ([Uri]$Target).GetLeftPart([UriPartial]::Authority) -cne $Target) { throw 'Invalid Access URL' }
        return $Target
    }
    $port = [int]$Target
    if ($port -le 1024 -or $port -gt 65535 -or $port -eq 4796) { throw 'Invalid port' }
    return "http://127.0.0.1:$port"
}

function Show-LordNotice([string]$Origin, [int]$Completed, [int]$Held) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $icon = New-Object System.Windows.Forms.NotifyIcon
    $timer = New-Object System.Windows.Forms.Timer
    try {
        $icon.Icon = [Drawing.SystemIcons]::Information
        $icon.Text = if ($Origin.StartsWith('https://')) { 'LORD — 本番' } else { 'LORD — 依頼デスク' }
        $icon.BalloonTipTitle = $icon.Text
        $icon.BalloonTipText = Get-LordNotice $Completed $Held
        $icon.BalloonTipIcon = if ($Held) { 'Warning' } else { 'Info' }
        $icon.add_BalloonTipClicked({
            try { Start-Process -FilePath "$Origin/request-ui/#list" }
            finally { [Windows.Forms.Application]::ExitThread() }
        })
        $timer.Interval = 12000
        $timer.add_Tick({ [Windows.Forms.Application]::ExitThread() })
        $icon.Visible = $true
        $icon.ShowBalloonTip(10000)
        [Console]::WriteLine('sent')
        [Console]::Out.Flush()
        $timer.Start()
        [Windows.Forms.Application]::Run()
    } finally {
        $timer.Dispose()
        $icon.Visible = $false
        $icon.Dispose()
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }
if ($Action -in @('Notify','NotifyAccess','OpenAccess')) {
    $origin = Get-LordOrigin $First ($Action -ne 'Notify')
    if ($Action -eq 'OpenAccess') { Start-Process -FilePath "$origin/request-ui/" }
    else { Show-LordNotice $origin $Second $Third }
    exit
}

$entryFile = Join-Path $PSScriptRoot 'start-normal-operation.mjs'
$production = $Action -in @('StatusAccess','ApplyAccess')
if ($production) { $entryFile = Join-Path $PSScriptRoot 'start-access-desktop.ps1' }
$startupFolder = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
if (-not $startupFolder -or -not [IO.Path]::IsPathRooted($First) -or
    -not (Test-Path -LiteralPath $entryFile -PathType Leaf) -or -not (Test-Path -LiteralPath $First -PathType Leaf)) { throw 'Unavailable' }
$linkFile = Join-Path $startupFolder 'LORD.lnk'
if ($production) { $linkFile = Join-Path $startupFolder 'LORD-Access.lnk' }
$shell = New-Object -ComObject WScript.Shell
$current = Get-LordLinkMode $shell $linkFile $First $entryFile
if ($production -and $current -eq 'off' -and -not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'LORD\production-access\Load-LORD-Access.ps1') -PathType Leaf)) { 'unavailable'; exit }
if ($Action -in @('Status','StatusAccess')) { $current; exit }
if ($Action -notin @('Apply','ApplyAccess') -or $current -eq 'conflict' -or $current -ne $Third) { 'conflict'; exit }
$labels = @{ off='サインイン時に起動しない'; minimized='最小化して起動する'; browser='起動してブラウザーを開く' }
if (-not $labels.ContainsKey($Second)) { throw 'Invalid mode' }
$prompt = "現在のユーザーのスタートアップを変更しますか？`n`n動作：$($labels[$Second])`n実行ファイル：$First`n対象：$entryFile`n`n自分で依頼した場合だけ「はい」を選択してください。"
# Yes/No, default No. Timeout or dismissal is a cancellation.
if ($production) { $prompt = "本番版（Cloudflare Access 必須）`n$prompt" }
if ($shell.Popup($prompt,45,'LORD — 自動起動の確認',4388) -ne 6) { 'cancelled'; exit }
Set-LordLinkMode $shell $linkFile $First $entryFile $Second $Third
