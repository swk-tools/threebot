# Install Threebot on Windows:  irm https://raw.githubusercontent.com/swk-tools/threebot/main/install.ps1 | iex
# Nightly channel:              & ([scriptblock]::Create((irm https://raw.githubusercontent.com/swk-tools/threebot/main/install.ps1))) -Nightly
# (Or download Threebot-Setup-<version>.exe from the releases for a one-click install.)
# Downloads a release, checks its SHA-256, installs it in %THREEBOT_HOME%\runtime\versions.
param(
  [switch]$Nightly,
  [string]$Channel = ""
)

$ErrorActionPreference = "Stop"
$Repo = "swk-tools/threebot"
$HomeDir = if ($env:THREEBOT_HOME) { $env:THREEBOT_HOME } else { Join-Path $env:USERPROFILE ".threebot" }
$BinDir = if ($env:THREEBOT_INSTALL_BIN_DIR) { $env:THREEBOT_INSTALL_BIN_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$BaseUrl = if ($env:THREEBOT_RELEASE_BASE_URL) { $env:THREEBOT_RELEASE_BASE_URL } else { "https://github.com/$Repo/releases/download" }

function Say($msg) { Write-Host $msg }
function Die($msg) { Write-Error "threebot install: $msg"; exit 1 }

$ResolvedChannel = if ($Nightly) { "nightly" } elseif ($Channel) { $Channel } elseif ($env:THREEBOT_CHANNEL) { $env:THREEBOT_CHANNEL } else { "stable" }
$ResolvedChannel = $ResolvedChannel.Trim().ToLowerInvariant()
if ($ResolvedChannel -eq "preview") { $ResolvedChannel = "nightly" }
if ($ResolvedChannel -ne "stable" -and $ResolvedChannel -ne "nightly") {
  Die "unknown channel: $ResolvedChannel (expected stable or nightly)"
}

# Node check
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Die "Node.js 22.18 or newer is required: https://nodejs.org" }
$nodeVer = (node -e "process.stdout.write(process.versions.node)").Trim()
$parts = $nodeVer.Split(".")
if ([int]$parts[0] -lt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -lt 18)) { Die "Node.js 22.18 or newer is required; this is v$nodeVer" }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Die "npm is required (it comes with Node.js)" }
if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { Die "tar is required (ships with Windows 10+)" }

$Version = $env:THREEBOT_VERSION
$tmp = New-Item -ItemType Directory -Path (Join-Path $env:TEMP "threebot-install-$(Get-Random)")
try {
  if (-not $Version) {
    $apiHeaders = @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "threebot-installer" }
    if ($ResolvedChannel -eq "nightly") {
      $releasesUrl = if ($env:THREEBOT_RELEASES_URL) { $env:THREEBOT_RELEASES_URL } else { "https://api.github.com/repos/$Repo/releases?per_page=50" }
      $releasesFile = Join-Path $tmp "releases.json"
      Invoke-WebRequest -Uri $releasesUrl -Headers $apiHeaders -OutFile $releasesFile -UseBasicParsing
      $picker = @'
const fs = require("node:fs");
const list = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const mirror = process.argv[3] === "1";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUM = /^\d+$/;
const cmp = (a, b) => {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  for (let i = 1; i <= 3; i++) if (+x[i] !== +y[i]) return +x[i] - +y[i];
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const pa = x[4].split("."), pb = y[4].split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = NUM.test(pa[i]), nb = NUM.test(pb[i]);
    if (na && nb) return BigInt(pa[i]) < BigInt(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
};
const hasAssets = (r, v) => {
  if (mirror) return true;
  const names = new Set((r.assets || []).map((a) => a && a.name));
  return names.has(`threebot-${v}.tar.gz`) && names.has("SHA256SUMS");
};
const prereleases = (Array.isArray(list) ? list : [])
  .filter((r) => r && !r.draft && typeof r.tag_name === "string")
  .map((r) => ({ r, v: r.tag_name.replace(/^v/, "") }))
  .filter(({ r, v }) => SEMVER.test(v) && (r.prerelease || v.includes("-")) && hasAssets(r, v));
const nightlies = prereleases.filter(({ v }) => /-nightly\.\d{8}\.\d+$/.test(v));
const pool = nightlies.length ? nightlies : prereleases;
pool.sort((a, b) => cmp(b.v, a.v));
if (pool[0]) process.stdout.write(pool[0].v);
'@
      $pickerFile = Join-Path $tmp "pick-nightly.cjs"
      [System.IO.File]::WriteAllText($pickerFile, $picker)
      $mirrorFlag = if ($env:THREEBOT_RELEASE_BASE_URL) { "1" } else { "0" }
      $Version = (& node $pickerFile $releasesFile $mirrorFlag)
      if ($LASTEXITCODE -ne 0) { Die "couldn't parse nightly releases" }
      if ($Version) { $Version = "$Version".Trim() }
      if (-not $Version) { Die "couldn't find a nightly release" }
    } else {
      $latestUrl = if ($env:THREEBOT_RELEASES_URL) { $env:THREEBOT_RELEASES_URL } else { "https://api.github.com/repos/$Repo/releases/latest" }
      $latest = Invoke-RestMethod -Uri $latestUrl -Headers $apiHeaders -UseBasicParsing
      if ($latest -is [System.Array]) {
        $latest = $latest | Where-Object { -not $_.draft -and -not $_.prerelease -and ($_.tag_name -match '^v?\d+\.\d+\.\d+$') } | Select-Object -First 1
      }
      if ($latest -and $latest.tag_name) {
        $Version = ($latest.tag_name -replace '^v','')
      }
    }
  }
  if (-not $Version) { Die "couldn't read the latest release" }
  $Version = $Version.TrimStart("v")
  $archive = "threebot-$Version.tar.gz"
  Say "Downloading Threebot $Version"
  Invoke-WebRequest -Uri "$BaseUrl/v$Version/$archive" -OutFile (Join-Path $tmp $archive) -UseBasicParsing
  Invoke-WebRequest -Uri "$BaseUrl/v$Version/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS") -UseBasicParsing

  $expectedLine = (Get-Content (Join-Path $tmp "SHA256SUMS")) | Where-Object { $_ -match [regex]::Escape($archive) } | Select-Object -First 1
  if (-not $expectedLine) { Die "SHA256SUMS has no entry for $archive" }
  $expected = ($expectedLine -split '\s+')[0]
  $actual = (Get-FileHash (Join-Path $tmp $archive) -Algorithm SHA256).Hash.ToLower()
  if ($expected.ToLower() -ne $actual) { Die "checksum mismatch for $archive (expected $expected, got $actual)" }

  $versions = Join-Path $HomeDir "runtime\versions"
  $target = Join-Path $versions $Version
  New-Item -ItemType Directory -Force -Path $versions | Out-Null
  if (-not (Test-Path (Join-Path $target ".install-complete"))) {
    $staging = New-Item -ItemType Directory -Path (Join-Path $versions ".staging-$(Get-Random)")
    tar -xzf (Join-Path $tmp $archive) -C $staging --strip-components=1
    if ($LASTEXITCODE -ne 0) { throw "Release extraction failed" }
    Say "Installing server dependencies"
    Push-Location (Join-Path $staging "server")
    try {
      npm.cmd ci --omit=dev --no-audit --no-fund --loglevel=error
      if ($LASTEXITCODE -ne 0) { throw "Server dependency installation failed" }
    } finally { Pop-Location }
    (Get-Date) | Out-File (Join-Path $staging ".install-complete")
    if (Test-Path $target) { Remove-Item -Recurse -Force $target }
    Rename-Item $staging $target
  }

  $runtime = Join-Path $HomeDir "runtime"
  $current = Join-Path $runtime "current"
  if (Test-Path $current) {
    $prev = (Get-Item $current).Target
    if ($prev -and $prev -ne $target) {
      $previous = Join-Path $runtime "previous"
      if (Test-Path $previous) { Remove-Item -Force $previous }
      cmd /c "mklink /J `"$previous`" `"$prev`"" | Out-Null
    }
  }
  if (Test-Path $current) { Remove-Item -Force $current }
  cmd /c "mklink /J `"$current`" `"$target`"" | Out-Null

  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $nodeExe = (Get-Command node).Source
  $launcher = Join-Path $BinDir "threebot.cmd"
  @"
@echo off
set THREEBOT_HOME=$HomeDir
"$nodeExe" "%THREEBOT_HOME%\runtime\current\server\cli.mjs" %*
"@ | Out-File -Encoding ASCII $launcher
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (($userPath -split ';') -notcontains $BinDir) {
    [Environment]::SetEnvironmentVariable("Path", "$BinDir;$userPath", "User")
  }
  if (($env:Path -split ';') -notcontains $BinDir) { $env:Path = "$BinDir;$env:Path" }
  Say ""
  Say "Threebot $Version is installed."
  Say "Next: run ``threebot up`` - it installs T3 Code automatically if needed, starts Threebot in the background, and guides you through setting up an AI provider."
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}