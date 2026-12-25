# ==========================================================================
# scripts/server.ps1 - Zero-dependency portable localhost HTTP server
# Pure 7-bit ASCII script for 100% compatibility with Windows PowerShell 5.1
# across all system locales (GBK / Shift-JIS / UTF-8) without BOM issues.
# ==========================================================================

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function U([string]$esc) { return [regex]::Unescape($esc) }

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

$Listener = $null
$Port = 8765
for ($p = 8765; $p -le 8790; $p++) {
    try {
        $candidate = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $p)
        $candidate.Start()
        $Listener = $candidate
        $Port = $p
        break
    } catch {
        continue
    }
}

if (-not $Listener) {
    Write-Host "[Error] Cannot bind localhost port 8765-8790." -ForegroundColor Red
    Read-Host "Press Enter to exit"
    exit 1
}

$Url = "http://127.0.0.1:$Port/"
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host (U "  \u672c\u5730\u7535\u5b50\u6709\u58f0\u4e66\u9605\u8bfb\u5668\u5df2\u542f\u52a8 (Portable Local Server)") -ForegroundColor Cyan
Write-Host ("  URL: " + $Url) -ForegroundColor Green
Write-Host (U "  (\u4fdd\u6301\u672c\u7a97\u53e3\u5f00\u542f\u5373\u53ef\u4f7f\u7528 Ctrl+S \u539f\u5730\u4fdd\u5b58 .srt/.lrc\uff1b\u5173\u95ed\u7a97\u53e3\u5373\u505c\u6b62)")
Write-Host "============================================================" -ForegroundColor Cyan

Start-Process $Url

$MimeMap = @{
    '.html' = 'text/html; charset=utf-8'
    '.htm'  = 'text/html; charset=utf-8'
    '.css'  = 'text/css; charset=utf-8'
    '.js'   = 'application/javascript; charset=utf-8'
    '.json' = 'application/json; charset=utf-8'
    '.svg'  = 'image/svg+xml'
    '.png'  = 'image/png'
    '.jpg'  = 'image/jpeg'
    '.jpeg' = 'image/jpeg'
    '.ico'  = 'image/x-icon'
    '.md'   = 'text/markdown; charset=utf-8'
}

try {
    while ($true) {
        $client = $Listener.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 5000
            $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 4096, $true)

            $requestLine = $reader.ReadLine()
            if ([string]::IsNullOrEmpty($requestLine)) {
                $client.Close()
                continue
            }

            while ($true) {
                $hdr = $reader.ReadLine()
                if ([string]::IsNullOrEmpty($hdr)) { break }
            }

            $parts = $requestLine.Split(' ')
            $rawPath = if ($parts.Length -ge 2) { $parts[1] } else { '/' }
            $cleanPath = ($rawPath -split '\?')[0]
            $decodedPath = [System.Uri]::UnescapeDataString($cleanPath).TrimStart('/')
            if ([string]::IsNullOrWhiteSpace($decodedPath)) {
                $decodedPath = 'index.html'
            }

            $targetPath = [System.IO.Path]::GetFullPath((Join-Path $RootDir $decodedPath))

            if (-not $targetPath.StartsWith($RootDir, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
                $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
                $headerStr = "HTTP/1.1 404 Not Found`r`nContent-Type: text/plain; charset=utf-8`r`nContent-Length: $($bodyBytes.Length)`r`nConnection: close`r`n`r`n"
                $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($headerStr)
                $stream.Write($headerBytes, 0, $headerBytes.Length)
                $stream.Write($bodyBytes, 0, $bodyBytes.Length)
            } else {
                $ext = [System.IO.Path]::GetExtension($targetPath).ToLowerInvariant()
                $mime = if ($MimeMap.ContainsKey($ext)) { $MimeMap[$ext] } else { 'application/octet-stream' }
                $bodyBytes = [System.IO.File]::ReadAllBytes($targetPath)
                $headerStr = "HTTP/1.1 200 OK`r`nContent-Type: $mime`r`nContent-Length: $($bodyBytes.Length)`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
                $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($headerStr)
                $stream.Write($headerBytes, 0, $headerBytes.Length)
                $stream.Write($bodyBytes, 0, $bodyBytes.Length)
            }
            $stream.Flush()
        } catch {
            # Ignore client disconnect
        } finally {
            $client.Close()
        }
    }
} finally {
    $Listener.Stop()
}
