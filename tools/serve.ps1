# Dev-сервер для тестирования web/ локально (HttpListener, без установки чего-либо).
# Использование: powershell -File tools\serve.ps1 [port]
param([int]$Port = 8080)

$root = Split-Path -Parent $PSScriptRoot
$webroot = [IO.Path]::GetFullPath((Join-Path $root "web"))

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "Сервер: http://localhost:$Port/ из $webroot (Ctrl+C — стоп)"

$mime = @{
  ".html" = "text/html; charset=utf-8"; ".css" = "text/css; charset=utf-8";
  ".js" = "application/javascript; charset=utf-8"; ".mjs" = "application/javascript; charset=utf-8";
  ".json" = "application/json"; ".png" = "image/png"; ".svg" = "image/svg+xml";
  ".ico" = "image/x-icon"; ".woff2" = "font/woff2"
}

while ($true) {
  $ctx = $listener.GetContext()
  try {
    $rel = $ctx.Request.Url.AbsolutePath.TrimStart('/')
    if ($rel -eq '') { $rel = 'index.html' }
    $full = [IO.Path]::GetFullPath((Join-Path $webroot $rel))
    if (-not $full.StartsWith($webroot, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $full -PathType Leaf)) {
      $ctx.Response.StatusCode = 404
      $b = [Text.Encoding]::UTF8.GetBytes("not found")
      $ctx.Response.OutputStream.Write($b, 0, $b.Length)
    } else {
      $ext = [IO.Path]::GetExtension($full).ToLower()
      $ctx.Response.ContentType = if ($mime[$ext]) { $mime[$ext] } else { "application/octet-stream" }
      $bytes = [IO.File]::ReadAllBytes($full)
      $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    }
  } catch {}
  $ctx.Response.Close()
}
