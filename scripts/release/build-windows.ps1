# Makes the Windows installer. Run as administrator on a clean Windows x64 machine (16 GB memory or more),
# from the root of the repository, in a short path such as C:\src. The installer goes to dist\.
# Do not run it as the SYSTEM account: the installer program (NSIS) then fails with error 0x2.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
Set-Location (Join-Path $PSScriptRoot "..\..")
$Root = (Get-Location).Path
$Sdk = "1.4.309.0"

function Run([string]$Program, [string[]]$Arguments) {
    # Native programs write progress to the error stream; only the exit code tells if they failed.
    $ErrorActionPreference = "Continue"
    & $Program @Arguments 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -notin 0, 3010) { throw "$Program $Arguments failed with exit code $LASTEXITCODE" }
}

if (-not (Get-Command choco -ErrorAction SilentlyContinue)) {
    [Net.ServicePointManager]::SecurityProtocol = "Tls12"
    Invoke-Expression ((New-Object Net.WebClient).DownloadString("https://community.chocolatey.org/install.ps1"))
}
$env:PATH += ";C:\ProgramData\chocolatey\bin"
Run choco @("install", "-y", "--no-progress", "nodejs-lts", "--version=20.19.5")
Run choco @("install", "-y", "--no-progress", "cmake", "--version=3.31.6")
Run choco @("install", "-y", "--no-progress", "llvm", "--version=18.1.8")
Run choco @("install", "-y", "--no-progress", "visualstudio2022-workload-vctools", "--package-parameters", "--includeRecommended")

$env:CARGO_HOME = "C:\cargo"; $env:RUSTUP_HOME = "C:\rustup"
if (-not (Test-Path "C:\cargo\bin\cargo.exe")) {
    Invoke-WebRequest "https://win.rustup.rs/x86_64" -OutFile "$env:TEMP\rustup-init.exe"
    # Rust 1.100 moved the build folders; tauri-build 2.6 and ort-sys 2.0.0-rc.10 need the old place.
    Run "$env:TEMP\rustup-init.exe" @("-y", "--profile", "minimal", "--default-toolchain", "1.99.1")
}
if (-not (Test-Path "C:\VulkanSDK\$Sdk")) {
    Invoke-WebRequest "https://sdk.lunarg.com/sdk/download/$Sdk/windows/VulkanSDK-$Sdk-Installer.exe" -OutFile "$env:TEMP\vulkan.exe" -UserAgent "curl/8"
    $p = Start-Process "$env:TEMP\vulkan.exe" -ArgumentList "--root C:\VulkanSDK\$Sdk --accept-licenses --default-answer --confirm-command install" -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "Vulkan SDK install failed with exit code $($p.ExitCode)" }
}

$env:VULKAN_SDK = "C:\VulkanSDK\$Sdk"; $env:VK_SDK_PATH = $env:VULKAN_SDK
$env:Vulkan_LIBRARY = "$env:VULKAN_SDK\Lib\vulkan-1.lib"; $env:Vulkan_INCLUDE_DIR = "$env:VULKAN_SDK\Include"
$env:LIBCLANG_PATH = "C:\Program Files\LLVM\bin"
$env:PATH = "C:\cargo\bin;$env:VULKAN_SDK\Bin;C:\Program Files\nodejs;C:\Program Files\CMake\bin;C:\Program Files\LLVM\bin;$env:PATH"
Run npm.cmd @("install", "-g", "--prefix", "C:\npm", "pnpm@9.15.9")
$env:PATH = "C:\npm;$env:PATH"

# Do not tune the program for the CPU of the build machine.
$env:CMAKE_PROJECT_INCLUDE = "$Root\scripts\release\force-portable-ggml.cmake".Replace("\", "/")
$env:RUSTFLAGS = "-C target-cpu=x86-64-v2"
$env:CI = "true"

$env:CMAKE_DISABLE_FIND_PACKAGE_OpenSSL = "TRUE"
Run cargo @("build", "--release", "-p", "llama-helper")
Remove-Item Env:CMAKE_DISABLE_FIND_PACKAGE_OpenSSL
New-Item -ItemType Directory -Force "frontend\src-tauri\binaries", "dist" | Out-Null
Copy-Item "target\release\llama-helper.exe" "frontend\src-tauri\binaries\llama-helper-x86_64-pc-windows-msvc.exe"

# The app needs vulkan-1.dll at start. A computer with no graphics driver does not have it, so ship it.
$dll = Get-ChildItem "C:\VulkanSDK\$Sdk", "C:\Windows\System32" -Filter "vulkan-1.dll" -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch "x86|Bin32|SysWOW64" } | Select-Object -First 1
if (-not $dll) { throw "vulkan-1.dll not found" }
New-Item -ItemType Directory -Force "frontend\src-tauri\vulkan-runtime" | Out-Null
Copy-Item $dll.FullName "frontend\src-tauri\vulkan-runtime\vulkan-1.dll"
$extra = '{"bundle":{"resources":{"vulkan-runtime/vulkan-1.dll":"vulkan-1.dll"}}}'
[IO.File]::WriteAllText("$Root\target\windows-extra.json", $extra)

Set-Location frontend
Run pnpm.cmd @("install", "--frozen-lockfile")
Run pnpm.cmd @("exec", "tauri", "build", "--bundles", "nsis", "--features", "vulkan", "--config", "$Root\target\windows-extra.json")
Set-Location $Root
Run node @("scripts\release\verify-portable-ggml.cjs", "target\release")
Copy-Item (Get-ChildItem "target\release\bundle\nsis\*.exe" | Select-Object -First 1).FullName "dist\Meeting-Notes-windows.exe"
Get-ChildItem dist
