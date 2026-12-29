# ==========================================================================
# scripts/build-portable.ps1 - One-click Single-HTML & Portable ZIP Builder
# Pure 7-bit ASCII script for 100% compatibility with Windows PowerShell 5.1
# ==========================================================================

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function U([string]$esc) { return [regex]::Unescape($esc) }

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DistDir = Join-Path $RootDir 'dist'
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host (U "  \u6b63\u5728\u6784\u5efa\u4fbf\u643a\u5206\u53d1\u5305 (Building Portable Distribution)...") -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

$IndexPath = Join-Path $RootDir 'index.html'
$Html = [System.IO.File]::ReadAllText($IndexPath, [System.Text.Encoding]::UTF8)

# 1. Inline all CSS stylesheets
$LinkRegex = [regex]'<link\s+rel="stylesheet"\s+href="([^"]+)"\s*/?>'
$Html = $LinkRegex.Replace($Html, {
    param($m)
    $relCss = $m.Groups[1].Value -replace '/', '\'
    $cssPath = Join-Path $RootDir $relCss
    $cssContent = [System.IO.File]::ReadAllText($cssPath, [System.Text.Encoding]::UTF8)
    return "<style>/* $relCss */`r`n$cssContent`r`n</style>"
})

# 2. Inline all deferred JS modules in dependency order
$ScriptRegex = [regex]'<script\s+defer\s+src="([^"]+)"></script>'
$Html = $ScriptRegex.Replace($Html, {
    param($m)
    $relJs = $m.Groups[1].Value -replace '/', '\'
    $jsPath = Join-Path $RootDir $relJs
    $jsContent = [System.IO.File]::ReadAllText($jsPath, [System.Text.Encoding]::UTF8)
    $safeJs = $jsContent -replace '(?i)</script', '<\/script'
    return "<script>/* $relJs */`r`n$safeJs`r`n</script>"
})

# 有声书阅读器_单文件便携版.html
$SingleFileName = U "\u6709\u58f0\u4e66\u9605\u8bfb\u5668_\u5355\u6587\u4ef6\u4fbf\u643a\u7248.html"
$SingleHtmlPath = Join-Path $DistDir $SingleFileName
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($SingleHtmlPath, $Html, $Utf8NoBom)
$SingleSizeKb = [math]::Round((Get-Item -LiteralPath $SingleHtmlPath).Length / 1KB, 1)
Write-Host ("[1/2] Single-file HTML ready: " + $SingleHtmlPath + " (" + $SingleSizeKb + " KB)") -ForegroundColor Green

# 3. Build portable ZIP package
$ZipPath = Join-Path $DistDir 'audiobook-player-portable.zip'
if (Test-Path -LiteralPath $ZipPath) {
    Remove-Item -LiteralPath $ZipPath -Force
}

$StageDir = Join-Path $DistDir '_stage_audiobook-player'
if (Test-Path -LiteralPath $StageDir) {
    Remove-Item -LiteralPath $StageDir -Recurse -Force
}
$PackageRoot = Join-Path $StageDir 'audiobook-player'
New-Item -ItemType Directory -Force -Path $PackageRoot | Out-Null

# Copy reader files and illustrated manuals into the portable package.
Get-ChildItem -LiteralPath $RootDir -File | Where-Object {
    $_.Extension -in @('.html', '.bat', '.command', '.md')
} | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $PackageRoot -Force
}

foreach ($dirName in @('css', 'js', 'scripts', 'docs')) {
    $srcDir = Join-Path $RootDir $dirName
    if (Test-Path -LiteralPath $srcDir) {
        Copy-Item -LiteralPath $srcDir -Destination $PackageRoot -Recurse -Force
    }
}

Copy-Item -LiteralPath $SingleHtmlPath -Destination (Join-Path $PackageRoot $SingleFileName) -Force

Compress-Archive -Path $PackageRoot -DestinationPath $ZipPath -Force
Remove-Item -LiteralPath $StageDir -Recurse -Force

$ZipSizeKb = [math]::Round((Get-Item -LiteralPath $ZipPath).Length / 1KB, 1)
Write-Host ("[2/2] Portable ZIP ready:     " + $ZipPath + " (" + $ZipSizeKb + " KB)") -ForegroundColor Green
Write-Host ""
Write-Host (U "\u6253\u5305\u5b8c\u6210\uff01\u53ef\u5c06 dist\\ \u76ee\u5f55\u4e0b\u7684 .zip \u6216\u5355\u6587\u4ef6 .html \u76f4\u63a5\u62f7\u8d1d\u5230\u4efb\u610f\u8ba1\u7b97\u673a\u4f7f\u7528\u3002") -ForegroundColor Cyan
