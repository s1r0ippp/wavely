[CmdletBinding()]
param([switch]$ValidateOnly)

$ErrorActionPreference = 'Stop'
if ($ValidateOnly) {
    Write-Host 'PowerShell syntax OK'
    return
}

$root = Split-Path -Parent $PSScriptRoot
$config = Get-Content (Join-Path $root 'rust-player/tauri.conf.json') -Raw | ConvertFrom-Json
$package = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $config.version
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $package.version -ne $version) {
    throw 'Package/config versions must match and use x.y.z format.'
}
$cargoToml = Get-Content (Join-Path $root 'rust-player/Cargo.toml') -Raw
$cargoLock = Get-Content (Join-Path $root 'rust-player/Cargo.lock') -Raw
$escapedVersion = [regex]::Escape($version)
if ($cargoToml -notmatch ('(?ms)\[package\]\s+name = "wavely-rust-preview"\s+version = "' + $escapedVersion + '"') -or
    $cargoLock -notmatch ('name = "wavely-rust-preview"\s+version = "' + $escapedVersion + '"')) {
    throw 'Cargo versions do not match the release version.'
}

$keyDir = Join-Path $env:USERPROFILE '.wavely-keys'
$keyPath = Join-Path $keyDir 'updater.key'
$passwordPath = Join-Path $keyDir 'updater.password.txt'
foreach ($path in @($keyPath, $passwordPath, (Join-Path $root 'bin/yt-dlp.exe'))) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required local file is missing: $path" }
}

$oldPath = $env:PATH
$oldKey = $env:TAURI_SIGNING_PRIVATE_KEY
$oldPassword = $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
$oldTarget = $env:CARGO_TARGET_DIR
$pushed = $false
try {
    $env:PATH = (Join-Path $env:USERPROFILE '.cargo/bin') + ';' + $oldPath
    $null = Get-Command node -ErrorAction Stop
    $lockCheck = @'
const fs = require('node:fs');
const lock = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const version = process.argv[3];
if (lock.version !== version || lock.packages?.['']?.version !== version) {
    console.error('package-lock.json versions do not match the release version.');
    process.exit(1);
}
'@
    $lockCheck | & node - (Join-Path $root 'package-lock.json') $version
    if ($LASTEXITCODE -ne 0) { throw 'Lockfile validation failed.' }
    $null = Get-Command npm -ErrorAction Stop
    $cargo = (Get-Command cargo -ErrorAction Stop).Source
    $env:TAURI_SIGNING_PRIVATE_KEY = $keyPath
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [IO.File]::ReadAllText($passwordPath).TrimEnd([char[]]"`r`n")
    $env:CARGO_TARGET_DIR = Join-Path $root 'rust-player/target'
    Push-Location (Join-Path $root 'rust-player')
    $pushed = $true
    & $cargo tauri build --ci --config tauri.installer.conf.json -- --locked
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed (exit $LASTEXITCODE)." }

    $source = Join-Path $root ("rust-player/target/release/bundle/nsis/{0}_{1}_x64-setup.exe" -f $config.productName, $version)
    foreach ($path in @($source, "$source.sig")) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Build artifact is missing: $path" }
    }
    $signature = [IO.File]::ReadAllText("$source.sig").Trim()
    if ([string]::IsNullOrWhiteSpace($signature)) { throw 'Updater signature is empty.' }
    $out = Join-Path $root "release/Wavely-updater-$version"
    $null = New-Item -ItemType Directory -Force -Path $out
    $asset = "Wavely-$version-x64-setup.exe"
    Copy-Item -LiteralPath $source -Destination (Join-Path $out $asset) -Force
    Copy-Item -LiteralPath "$source.sig" -Destination (Join-Path $out "$asset.sig") -Force
    $manifest = [ordered]@{
        version = $version
        notes = 'Reduced background activity when minimized to tray; mini-player volume fix; audio cache indicators; automatic yt-dlp update at startup.'
        pub_date = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
        platforms = @{
            'windows-x86_64' = @{
                signature = $signature
                url = "https://github.com/s1r0ippp/wavely/releases/download/v$version/$asset"
            }
        }
    }
    $json = $manifest | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText((Join-Path $out 'latest.json'), $json, [Text.UTF8Encoding]::new($false))
    Write-Host "Release files: $out"
    Write-Host "Upload the installer, its .sig and latest.json to GitHub release v$version (Set Latest)."
} finally {
    if ($pushed) { Pop-Location }
    $env:PATH = $oldPath
    $env:TAURI_SIGNING_PRIVATE_KEY = $oldKey
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $oldPassword
    $env:CARGO_TARGET_DIR = $oldTarget
}
