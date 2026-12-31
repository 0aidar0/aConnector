# pres-smoke: arm пульта в aConnector.exe (--pres-smoke), Notepad на переднем
# плане, next + кадры указки; проверка фокуса и скриншот точки.
$ErrorActionPreference = 'Stop'
$repo = 'C:\Users\Admin\Documents\project 3'
$out = Join-Path $repo 'tests\out'
New-Item -ItemType Directory -Force -Path $out | Out-Null

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Name U32 -Namespace T -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetForegroundWindow(System.IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();
'@

Get-Process aConnector, notepad -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 1

$app = Start-Process (Join-Path $repo 'target\release\aConnector.exe') -ArgumentList '--pres-smoke' -PassThru
try {
    Start-Sleep 5  # загрузка webview; arm в smoke-потоке на +2с, next+указка с +4с
    Start-Process notepad | Out-Null
    $npHwnd = [IntPtr]::Zero
    for ($i = 0; $i -lt 40 -and $npHwnd -eq [IntPtr]::Zero; $i++) {
        Start-Sleep -Milliseconds 250
        $np = Get-Process Notepad -ErrorAction SilentlyContinue |
              Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($np) { $npHwnd = $np.MainWindowHandle }
    }
    if ($npHwnd -eq [IntPtr]::Zero) { throw "notepad main window not found" }
    [void][T.U32]::SetForegroundWindow($npHwnd)
    Start-Sleep 5  # next (Right) и кадры указки должны пройти, не уводя фокус

    $fg = [T.U32]::GetForegroundWindow()
    if ($fg -ne $npHwnd) { throw "foreground stolen: hwnd=$fg notepad=$npHwnd" }
    Write-Output "FOREGROUND OK: notepad keeps focus"

    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
    $png = Join-Path $out 'pres-smoke.png'
    $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)

    # ищем красную точку указки в снимке
    $red = 0
    for ($y = 0; $y -lt $bmp.Height; $y += 4) {
        for ($x = 0; $x -lt $bmp.Width; $x += 4) {
            $p = $bmp.GetPixel($x, $y)
            if ($p.R -gt 200 -and $p.G -lt 90 -and $p.B -lt 80) { $red++ }
        }
    }
    Write-Output "red dot pixels: $red"
    if ($red -lt 3) { throw "laser dot not found in screenshot" }
    Write-Output "SMOKE OK -> $png"
    $g.Dispose(); $bmp.Dispose()
} finally {
    Get-Process aConnector -ErrorAction SilentlyContinue | Stop-Process -Force
    if ($np) { try { $np.Kill() } catch {} }
}
