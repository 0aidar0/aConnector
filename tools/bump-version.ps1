# Обновляет версию проекта во всех манифестах (UTF-8 без BOM).
param([Parameter(Mandatory = $true)][string]$Version)

$root = Split-Path $PSScriptRoot -Parent
$enc = [Text.UTF8Encoding]::new($false)

function Set-FirstMatch([string]$path, [string]$pattern, [string]$replacement) {
    $text = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)
    $rx = [regex]$pattern
    if (-not $rx.IsMatch($text)) { throw "шаблон не найден в $path : $pattern" }
    $text = $rx.Replace($text, $replacement, 1)
    [IO.File]::WriteAllText($path, $text, $enc)
}

Set-FirstMatch (Join-Path $root 'app\src-tauri\tauri.conf.json') '"version":\s*"[^"]+"' ('"version": "' + $Version + '"')
foreach ($f in @('rust\core\Cargo.toml', 'rust\testnode\Cargo.toml', 'app\helper\Cargo.toml', 'app\src-tauri\Cargo.toml')) {
    Set-FirstMatch (Join-Path $root $f) '(?m)^version\s*=\s*"[^"]+"' ('version = "' + $Version + '"')
}
Write-Host "version bumped to $Version"
