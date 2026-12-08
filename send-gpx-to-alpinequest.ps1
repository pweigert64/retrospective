param(
    [string]$GpxPath,

    [string]$DeviceSerial,

    [string]$RemoteDirectory = "/storage/emulated/0/Android/media/psyberia.alpinequest.full/AlpineQuest Placemarks/Draft tracks",

    [switch]$Listen,

    [int]$Port = 8765
)

$ErrorActionPreference = "Stop"

$knownAdbPaths = @(
    "C:\Users\$env:USERNAME\AppData\Local\Microsoft\WinGet\Links\adb.exe",
    "C:\Users\$env:USERNAME\AppData\Local\Microsoft\WinGet\Packages\Google.PlatformTools_Microsoft.Winget.Source_8wekyb3d8bbwe\platform-tools\adb.exe"
)

$adb = Get-Command adb -ErrorAction SilentlyContinue
if ($adb) {
    $script:adbPath = $adb.Source
} else {
    $script:adbPath = $knownAdbPaths | Where-Object { Test-Path $_ } | Select-Object -First 1
}

if (-not $script:adbPath) {
    throw "ADB wurde nicht gefunden. Installiere Platform Tools mit: winget install --id Google.PlatformTools --exact"
}

function Invoke-AdbCommand([string[]]$Arguments) {
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $output = & $script:adbPath @Arguments 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    return [PSCustomObject]@{ Output = @($output); ExitCode = $exitCode }
}

function Send-GpxToPhone([string]$SourcePath, [string]$FileName) {
    $serial = $script:DeviceSerial
    if (-not $serial) {
        $deviceResult = Invoke-AdbCommand -Arguments @("devices")
        if ($deviceResult.ExitCode -ne 0) {
            throw "ADB-Geraete konnten nicht abgefragt werden: $($deviceResult.Output -join ' ')"
        }
        $readyDevices = @(
            foreach ($line in $deviceResult.Output) {
                $fields = "$line".Trim() -split '\s+'
                if ($fields.Count -ge 2 -and $fields[1] -eq "device") {
                    $fields[0]
                }
            }
        )
        if ($readyDevices.Count -eq 0) {
            if (($deviceResult.Output -join "`n") -match '\sunauthorized\s') {
                throw "Das Telefon wartet auf die Bestaetigung des USB-Debuggings."
            }
            throw "Kein freigegebenes ADB-Geraet gefunden. Telefon per USB verbinden und USB-Debugging bestaetigen."
        }
        if ($readyDevices.Count -gt 1) {
            throw "Mehrere ADB-Geraete gefunden. Starte den Helfer mit -DeviceSerial <SERIALNUMMER>."
        }
        $serial = $readyDevices[0]
    }

    $escapedDirectory = $script:RemoteDirectory.Replace("'", "'\''")
    $mkdirResult = Invoke-AdbCommand -Arguments @("-s", $serial, "shell", "mkdir -p '$escapedDirectory'")
    if ($mkdirResult.ExitCode -ne 0) {
        throw "Der Zielordner auf dem Telefon konnte nicht erstellt werden: $($mkdirResult.Output -join ' ')"
    }

    $remoteFile = "$script:RemoteDirectory/$FileName"
    $pushResult = Invoke-AdbCommand -Arguments @("-s", $serial, "push", $SourcePath, $remoteFile)
    if ($pushResult.ExitCode -ne 0) {
        throw "ADB konnte die Datei nicht uebertragen: $($pushResult.Output -join ' ')"
    }

    $escapedFile = $remoteFile.Replace("'", "'\''")
    $verifyResult = Invoke-AdbCommand -Arguments @("-s", $serial, "shell", "test -f '$escapedFile' && echo OK")
    if ($verifyResult.ExitCode -ne 0 -or ($verifyResult.Output -join "`n") -notmatch "(^|`r?`n)OK($|`r?`n)") {
        throw "Die Datei wurde uebertragen, konnte im Zielordner aber nicht verifiziert werden."
    }

    return $remoteFile
}

function Write-HttpResponse($Context, [int]$StatusCode, [string]$Body, [string]$ContentType = "application/json; charset=utf-8") {
    $response = $Context.Response
    $response.StatusCode = $StatusCode
    $response.ContentType = $ContentType
    $response.Headers["Cache-Control"] = "no-store"
    $response.Headers["Access-Control-Allow-Origin"] = "null"
    $response.Headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    $response.Headers["Access-Control-Allow-Headers"] = "Content-Type"
    $response.Headers["Access-Control-Allow-Private-Network"] = "true"
    $response.Headers["Vary"] = "Origin"
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
    $response.Close()
}

function Start-GpxTransferServer {
    if ($Port -lt 1024 -or $Port -gt 65535) {
        throw "Der Helfer-Port muss zwischen 1024 und 65535 liegen."
    }
    $listener = New-Object System.Net.HttpListener
    $listener.Prefixes.Add("http://127.0.0.1:$Port/")
    try {
        $listener.Start()
    } catch {
        throw "Der lokale ADB-Helfer konnte Port $Port nicht oeffnen: $($_.Exception.Message)"
    }

    Write-Host "ADB-Helfer laeuft auf http://127.0.0.1:$Port/ . Dieses eigene Fenster geoeffnet lassen."
    Write-Host "Zielordner am Telefon: $RemoteDirectory"
    Write-Host "Zum Beenden dieses PowerShell-Fenster schliessen."

    try {
        while ($listener.IsListening) {
            $context = $listener.GetContext()
            $request = $context.Request
            $origin = $request.Headers["Origin"]
            try {
                if ($origin -and $origin -ne "null") {
                    Write-HttpResponse $context 403 '{"error":"Zugriff nur von der lokalen GPX-Toolbox erlaubt."}'
                    continue
                }
                if ($request.HttpMethod -eq "OPTIONS") {
                    Write-HttpResponse $context 204 ""
                    continue
                }
                if ($request.HttpMethod -eq "GET" -and $request.Url.AbsolutePath -eq "/health") {
                    Write-HttpResponse $context 200 '{"ready":true}'
                    continue
                }
                if ($request.HttpMethod -ne "POST" -or $request.Url.AbsolutePath -ne "/save") {
                    Write-HttpResponse $context 404 '{"error":"Unbekannter Helfer-Endpunkt."}'
                    continue
                }
                if ($request.Url.Query -notmatch '^\?filename=(.*)$') {
                    Write-HttpResponse $context 400 '{"error":"GPX-Dateiname fehlt."}'
                    continue
                }
                $fileName = [Uri]::UnescapeDataString($Matches[1])
                if (-not $fileName -or [IO.Path]::GetFileName($fileName) -ne $fileName -or $fileName -notmatch '\.gpx$') {
                    Write-HttpResponse $context 400 '{"error":"Ungueltiger GPX-Dateiname."}'
                    continue
                }
                if ($request.ContentLength64 -le 0 -or $request.ContentLength64 -gt 25000000) {
                    Write-HttpResponse $context 413 '{"error":"GPX-Inhalt fehlt oder ueberschreitet 25 MB."}'
                    continue
                }

                $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
                $gpxContent = $reader.ReadToEnd()
                $reader.Dispose()
                if ([string]::IsNullOrWhiteSpace($gpxContent) -or $gpxContent -notmatch '<gpx(?:\s|>)') {
                    Write-HttpResponse $context 400 '{"error":"Der uebertragene Inhalt ist keine GPX-Datei."}'
                    continue
                }

                $temporaryPath = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString() + ".gpx")
                try {
                    [IO.File]::WriteAllText($temporaryPath, $gpxContent, (New-Object System.Text.UTF8Encoding($false)))
                    $savedPath = Send-GpxToPhone $temporaryPath $fileName
                    $result = @{ saved = $true; path = $savedPath } | ConvertTo-Json -Compress
                    Write-HttpResponse $context 200 $result
                } finally {
                    if (Test-Path -LiteralPath $temporaryPath) {
                        Remove-Item -LiteralPath $temporaryPath -Force
                    }
                }
            } catch {
                $message = $_.Exception.Message.Replace('"', "'")
                Write-HttpResponse $context 500 (@{ saved = $false; error = $message } | ConvertTo-Json -Compress)
            }
        }
    } finally {
        $listener.Stop()
        $listener.Close()
    }
}

if ($Listen) {
    Start-GpxTransferServer
    return
}

if (-not $GpxPath) {
    throw "Gib -GpxPath <DATEI> an oder starte den lokalen Helfer mit -Listen."
}

$resolvedGpxPath = (Resolve-Path -LiteralPath $GpxPath).Path
if ([IO.Path]::GetExtension($resolvedGpxPath) -ne ".gpx") {
    throw "Die Datei muss die Erweiterung .gpx haben."
}

$fileName = [IO.Path]::GetFileName($resolvedGpxPath)
$remoteFile = Send-GpxToPhone $resolvedGpxPath $fileName
Write-Host "GPX auf das Telefon kopiert:"
Write-Host "  $remoteFile"
