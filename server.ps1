# IDFB local server (Windows PowerShell 5.1+, no install needed)
# - Serves index.html at http://localhost:<Port>/
# - GET /api/resolve?url=<facebook link>  -> opens the link, follows redirects,
#   and returns the IDs found in the final address and in the page source.
# Keep this file ASCII-only: PowerShell 5.1 reads files without BOM as ANSI.

param([int]$Port = 8787, [switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$UserAgent   = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
$HostPattern = '(^|\.)(facebook\.com|fb\.com|fb\.watch|fb\.me)$'

# First pattern that matches wins. IDs must not start with 0 (a logged-out viewer is "0").
$PostPatterns = @(
    '"post_id":"([1-9]\d{4,})"',
    '"top_level_post_id":"([1-9]\d{4,})"',
    '"share_fbid":"([1-9]\d{4,})"',
    'story_fbid=([1-9]\d{4,})',
    '"story_fbid":\[?"([1-9]\d{4,})"'
)
$OwnerPatterns = @(
    '"content_owner_id_new":"([1-9]\d{4,})"',
    '"owning_profile_id":"([1-9]\d{4,})"',
    '"page_id":"([1-9]\d{4,})"',
    '"pageID":"([1-9]\d{4,})"',
    '"userID":"([1-9]\d{4,})"',
    'fb://profile/([1-9]\d{4,})',
    'fb://page/\?id=([1-9]\d{4,})',
    '"profile_owner":"([1-9]\d{4,})"'
)
$GroupPatterns = @(
    '"groupID":"([1-9]\d{4,})"',
    'fb://group/\??(?:id=)?([1-9]\d{4,})',
    '"group_id":"([1-9]\d{4,})"'
)

function Find-First([string]$text, [string[]]$patterns) {
    foreach ($p in $patterns) {
        $m = [regex]::Match($text, $p)
        if ($m.Success) { return $m.Groups[1].Value }
    }
    return ''
}

function Find-Meta([string]$html, [string]$property) {
    $p = [regex]::Escape($property)
    $m = [regex]::Match($html, '<meta[^>]+property="' + $p + '"[^>]+content="([^"]+)"')
    if (-not $m.Success) {
        $m = [regex]::Match($html, '<meta[^>]+content="([^"]+)"[^>]+property="' + $p + '"')
    }
    if ($m.Success) { return [Net.WebUtility]::HtmlDecode($m.Groups[1].Value) }
    return ''
}

function Resolve-Link([string]$link) {
    $uri = $null
    if (-not [Uri]::TryCreate($link, [UriKind]::Absolute, [ref]$uri)) {
        return @{ ok = $false; error = 'bad_url' }
    }
    if (($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https') -or ($uri.Host -notmatch $HostPattern)) {
        return @{ ok = $false; error = 'bad_host' }
    }

    $req = [Net.HttpWebRequest]::Create($uri)
    $req.Method = 'GET'
    $req.UserAgent = $UserAgent
    $req.Accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    $req.Headers.Add('Accept-Language', 'vi-VN,vi;q=0.9,en;q=0.8')
    # The headers a browser sends when you type an address and press Enter.
    # Facebook answers HTTP 400 "Error" when the Sec-Fetch-* ones are missing.
    $req.Headers.Add('Cache-Control', 'max-age=0')
    $req.Headers.Add('Upgrade-Insecure-Requests', '1')
    $req.Headers.Add('Sec-Fetch-Dest', 'document')
    $req.Headers.Add('Sec-Fetch-Mode', 'navigate')
    $req.Headers.Add('Sec-Fetch-Site', 'none')
    $req.Headers.Add('Sec-Fetch-User', '?1')
    $req.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
    $req.AllowAutoRedirect = $true
    $req.MaximumAutomaticRedirections = 8
    $req.CookieContainer = New-Object Net.CookieContainer
    # Optional: fb-cookie.txt next to this file holds the cookie of a spare Facebook account
    # ("c_user=...; xs=..."). With it the link is opened as that account instead of anonymously.
    # The cookies are scoped to facebook.com, so they are never sent to any other host.
    $account = $false
    $cookieFile = Join-Path $root 'fb-cookie.txt'
    if (Test-Path -LiteralPath $cookieFile -PathType Leaf) {
        foreach ($pair in ([IO.File]::ReadAllText($cookieFile) -split ';')) {
            $eq = $pair.IndexOf('=')
            if ($eq -lt 1) { continue }
            $name  = $pair.Substring(0, $eq).Trim()
            $value = $pair.Substring($eq + 1).Trim()
            if (-not $name -or -not $value) { continue }
            try {
                $req.CookieContainer.Add((New-Object Net.Cookie($name, $value, '/', '.facebook.com')))
                $account = $true
            } catch { }
        }
    }
    $req.Timeout = 20000
    $req.ReadWriteTimeout = 20000

    $resp = $null
    try {
        $resp = $req.GetResponse()
    } catch {
        $ex = $_.Exception
        while ($ex -and -not ($ex -is [Net.WebException])) { $ex = $ex.InnerException }
        if ($ex -and $ex.Response) {
            $resp = $ex.Response
        } else {
            return @{ ok = $false; error = 'fetch_failed'; detail = $_.Exception.Message }
        }
    }

    $html = ''
    try {
        $final  = $resp.ResponseUri
        $status = [int]$resp.StatusCode
        if ($final.Host -match $HostPattern) {
            $reader = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
            $html = $reader.ReadToEnd()
            $reader.Dispose()
        }
    } finally {
        $resp.Close()
    }

    if ($final.Host -notmatch $HostPattern) {
        return @{ ok = $false; error = 'left_facebook'; finalUrl = $final.AbsoluteUri }
    }

    $title = [regex]::Match($html, '<title[^>]*>([^<]*)').Groups[1].Value.Trim()
    if ($title.Length -gt 120) { $title = $title.Substring(0, 120) }

    return @{
        ok       = $true
        account  = $account
        status   = $status
        size     = $html.Length
        title    = $title
        finalUrl = $final.AbsoluteUri
        ogUrl    = (Find-Meta $html 'og:url')
        appUrl   = (Find-Meta $html 'al:android:url')
        html     = @{
            postId  = (Find-First $html $PostPatterns)
            ownerId = (Find-First $html $OwnerPatterns)
            groupId = (Find-First $html $GroupPatterns)
        }
    }
}

function Send-Bytes($ctx, [byte[]]$bytes, [string]$type, [int]$status = 200) {
    $ctx.Response.StatusCode = $status
    $ctx.Response.ContentType = $type
    $ctx.Response.Headers['Cache-Control'] = 'no-store'
    $ctx.Response.ContentLength64 = $bytes.Length
    $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Send-Json($ctx, $obj, [int]$status = 200) {
    $json = $obj | ConvertTo-Json -Depth 5 -Compress
    Send-Bytes $ctx ([Text.Encoding]::UTF8.GetBytes($json)) 'application/json; charset=utf-8' $status
}

$listener = New-Object Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try {
    $listener.Start()
} catch {
    Write-Host "Khong mo duoc cong $Port (co the dang co mot cua so IDFB khac chay). Chi tiet: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

$url = "http://localhost:$Port/"
Write-Host ''
Write-Host "  IDFB dang chay tai $url" -ForegroundColor Green
Write-Host '  Giu cua so nay mo trong luc dung. Nhan Ctrl+C hoac dong cua so de tat.'
Write-Host ''
if (-not $NoBrowser) { try { Start-Process $url } catch { } }

try {
    while ($listener.IsListening) {
        $task = $listener.GetContextAsync()
        while (-not $task.Wait(300)) { }
        $ctx = $task.Result
        try {
            $path = $ctx.Request.Url.AbsolutePath
            if ($ctx.Request.HttpMethod -ne 'GET') {
                Send-Json $ctx @{ ok = $false; error = 'method' } 405
            } elseif ($path -eq '/' -or $path -eq '/index.html') {
                $bytes = [IO.File]::ReadAllBytes((Join-Path $root 'index.html'))
                Send-Bytes $ctx $bytes 'text/html; charset=utf-8'
            } elseif ($path -match '^/[A-Za-z0-9._-]+\.(png|jpg|svg|webp|ico)$') {
                # Images next to index.html (logo, favicon). The pattern allows no sub-folders.
                $file = Join-Path $root $path.TrimStart('/')
                if (Test-Path -LiteralPath $file -PathType Leaf) {
                    $mime = @{ png = 'image/png'; jpg = 'image/jpeg'; svg = 'image/svg+xml'; webp = 'image/webp'; ico = 'image/x-icon' }[$Matches[1]]
                    Send-Bytes $ctx ([IO.File]::ReadAllBytes($file)) $mime
                } else {
                    Send-Json $ctx @{ ok = $false; error = 'not_found' } 404
                }
            } elseif ($path -eq '/api/ping') {
                Send-Json $ctx @{ ok = $true }
            } elseif ($path -eq '/api/resolve') {
                $link = [string]$ctx.Request.QueryString['url']
                $result = Resolve-Link $link
                $note = if ($result.ok) { 'ok' } else { $result.error }
                Write-Host ("  [{0}] {1} -> {2}" -f (Get-Date -Format 'HH:mm:ss'), $link, $note)
                Send-Json $ctx $result
            } else {
                Send-Json $ctx @{ ok = $false; error = 'not_found' } 404
            }
        } catch {
            Write-Host "  Loi: $($_.Exception.Message)" -ForegroundColor Yellow
            try { Send-Json $ctx @{ ok = $false; error = 'server_error'; detail = $_.Exception.Message } 500 } catch { }
        } finally {
            try { $ctx.Response.Close() } catch { }
        }
    }
} finally {
    $listener.Stop()
    $listener.Close()
}
