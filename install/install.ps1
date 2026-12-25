# Installs Meeting Notes on Windows, with the AI models that fit the computer. No administrator is needed.
#
#   install.ps1 -Check              look at the computer and show the plan; change nothing
#   install.ps1 [-Language en|ar]   install (ar: also get the speech model that knows Arabic)
#
# -NoModels installs the app only. The app then downloads its models at the first start.
param([switch]$Check, [switch]$NoModels, [ValidateSet("en", "ar")][string]$Language = "en")
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = "Tls12"

$Base = "https://github.com/AliProgrammin/meeting-notes/releases/latest/download"
$Hf = "https://huggingface.co"
$File = "Meeting-Notes-windows.exe"
function Stop-Here([string]$Text) { Write-Host "STOP: $Text"; exit 1 }

# ---------------------------------------------------------------- the computer
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
if ($cpu.Architecture -ne 9) { Stop-Here "This computer does not have a 64-bit Intel or AMD processor. Use the website." }
if ([int]$os.BuildNumber -lt 17763) { Stop-Here "This Windows is too old. The app needs Windows 10 (1809) or newer." }
Add-Type -Namespace Win -Name Cpu -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint feature);'
# 40 is AVX2. Windows versions before 2004 do not know this number, so do not trust a "no" from them.
if ([int]$os.BuildNumber -ge 19041 -and -not [Win.Cpu]::IsProcessorFeaturePresent(40)) { Stop-Here "This processor is too old (no AVX2). Use the website." }
$ram = [int][math]::Floor($os.TotalVisibleMemorySize / 1MB)
$cores = (Get-CimInstance Win32_Processor | Measure-Object NumberOfLogicalProcessors -Sum).Sum
$load = [int](Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average
$gpu = (Get-CimInstance Win32_VideoController).Name | Where-Object { $_ -match "NVIDIA|Radeon RX|Arc" } | Select-Object -First 1
$free = [int][math]::Floor((Get-PSDrive ($env:LOCALAPPDATA.Substring(0, 1))).Free / 1GB)
if ($ram -lt 7) { Stop-Here "This computer has $ram GB of memory. The app needs 8 GB. Use the website." }

# ---------------------------------------------------------------- the models
# The summary model is the one that the app itself picks (14 GB is its limit), so nothing is downloaded two times.
if ($ram -ge 14) { $summary = "Qwen3.5-4B"; $summarySha = "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4"; $need = 2740 }
else { $summary = "Qwen3.5-2B"; $summarySha = "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223"; $need = 1280 }
$need += 670
$speech = "Parakeet v3 (English and 24 other European languages)"
$whisper = $null
if ($Language -eq "ar") {
    if ($gpu -and $ram -ge 14) { $whisper = "large-v3-turbo-q5_0"; $whisperSha = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"; $need += 574 }
    else { $whisper = "small-q5_1"; $whisperSha = "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb"; $need += 190 }
    $speech += ", and Whisper $whisper (Arabic)"
}

$graphics = if ($gpu) { $gpu } else { "standard" }
Write-Host "Computer:      $($os.Caption), $ram GB memory, $cores processor cores, graphics: $graphics, $free GB free disk"
Write-Host "Installer:     $File"
if (-not $NoModels) {
    Write-Host "Speech model:  $speech"
    Write-Host "Summary model: $summary"
    Write-Host "Download:      about $([math]::Ceiling($need / 1000)) GB of models"
}
if ($load -gt 80) { Write-Host "Note: this computer is busy now ($load% processor use). Close heavy programs before a meeting." }
if ($ram -lt 14) { Write-Host "Note: with $ram GB of memory, a summary can take some minutes. Close other programs first." }
if ($free -lt 8) { Stop-Here "Only $free GB of disk is free. The app and its models need 8 GB." }
if ($Check) { Write-Host "Check only. Nothing was changed."; exit 0 }

# ---------------------------------------------------------------- install
if (Get-Process "meeting-notes" -ErrorAction SilentlyContinue) { Stop-Here "Meeting Notes is open. Close it and run this again." }
$work = Join-Path $env:TEMP ("meeting-notes-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory $work | Out-Null
try {
    Write-Host "Downloading the app..."
    Invoke-WebRequest "$Base/$File" -OutFile "$work\$File" -UseBasicParsing
    Invoke-WebRequest "$Base/SHA256SUMS.txt" -OutFile "$work\sums.txt" -UseBasicParsing
    $line = Get-Content "$work\sums.txt" | Where-Object { $_ -match "\s$([regex]::Escape($File))$" } | Select-Object -First 1
    if (-not $line -or (Get-FileHash "$work\$File" -Algorithm SHA256).Hash -ne ($line -split "\s+")[0]) { Stop-Here "The downloaded app is not the published one. Nothing was installed." }
    $p = Start-Process "$work\$File" -ArgumentList "/S" -Wait -PassThru
    if ($p.ExitCode -ne 0) { Stop-Here "The installer stopped with code $($p.ExitCode)." }
} finally { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
$app = Join-Path $env:LOCALAPPDATA "Meeting Notes\meeting-notes.exe"
if (-not (Test-Path $app)) { Stop-Here "The app is not at $app. A security program of the company can have removed it." }

# The check is a SHA-256, or bytes:<size>. A stopped download goes on where it stopped (curl.exe is part of Windows).
function Get-Model([string]$Url, [string]$To, [string]$Want) {
    $good = {
        param($f)
        if ($Want.StartsWith("bytes:")) { (Get-Item $f).Length -eq [long]$Want.Substring(6) } else { (Get-FileHash $f -Algorithm SHA256).Hash -eq $Want }
    }
    $name = Split-Path $To -Leaf
    if ((Test-Path $To) -and (& $good $To)) { Write-Host "Have $name"; return }
    Write-Host "Downloading $name..."
    New-Item -ItemType Directory -Force (Split-Path $To) | Out-Null
    & curl.exe -fL --retry 5 --silent --show-error -C - -o "$To.part" $Url
    if ($LASTEXITCODE -ne 0) { Stop-Here "The download of $name failed (code $LASTEXITCODE). Run this again: it goes on where it stopped." }
    if (-not (& $good "$To.part")) { Remove-Item "$To.part"; Stop-Here "$name is damaged. Run this again." }
    Move-Item -Force "$To.part" $To
}
if (-not $NoModels) {
    $models = Join-Path $env:APPDATA "co.meetingnotes.desktop\models"
    $p = "$Hf/buckets/zackriya/parakeet-tdt-0.6b-v3-onnx-bucket/resolve"; $d = "$models\parakeet\parakeet-tdt-0.6b-v3-int8"
    Get-Model "$p/vocab.txt" "$d\vocab.txt" "bytes:93939"
    Get-Model "$p/nemo128.onnx" "$d\nemo128.onnx" "bytes:139764"
    Get-Model "$p/decoder_joint-model.int8.onnx" "$d\decoder_joint-model.int8.onnx" "bytes:18202004"
    Get-Model "$p/encoder-model.int8.onnx" "$d\encoder-model.int8.onnx" "bytes:652183999"
    Get-Model "$Hf/unsloth/$summary-GGUF/resolve/main/$summary-Q4_K_M.gguf" "$models\summary\$summary-Q4_K_M.gguf" $summarySha
    if ($whisper) { Get-Model "$Hf/ggerganov/whisper.cpp/resolve/main/ggml-$whisper.bin" "$models\ggml-$whisper.bin" $whisperSha }
}

Write-Host ""
Write-Host "Installed. Open Meeting Notes from the Start menu."
if ($whisper) { Write-Host "For Arabic: in the app open Settings, Transcription, pick Local Whisper and then $whisper." }
