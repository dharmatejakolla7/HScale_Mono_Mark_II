#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
  One-go installer for an HScale instance on a Windows machine.

.DESCRIPTION
  Checks for (and installs when missing) Node.js 20+, the sqlcmd tool and SQL Server 2025, asks for the
  instance settings, writes .env, creates the database, installs the Windows service and checks /api/health.

  Several instances can live on one machine: give each its own folder, service name, ports and database name.
  They share one SQL Server instance; each gets its own database and its own SQL login (<database>_app).

.PARAMETER ServiceName   Windows service name (letters, digits, underscore). Must be unused.
.PARAMETER HttpPort      HTTP listener port.
.PARAMETER HttpsPort     HTTPS listener port.
.PARAMETER DatabaseName  Database to create/use (letters, digits, underscore).
.PARAMETER SqlInstance   SQL Server instance to use (e.g. SQLEXPRESS, or MSSQLSERVER for the default instance).
.PARAMETER SqlSetupPath  Path to a SQL Server setup.exe to use if SQL Server must be installed (default: the media in SqlServer2025_Files).
.PARAMETER NoPrompt      Never ask; use the parameters given and the defaults for the rest.
.PARAMETER SkipFirewall  Do not add Windows Firewall rules.
.PARAMETER SkipService   Set everything up but do not install the Windows service.
.PARAMETER DemoUsers     Also add the sample DEMO.* staff accounts.

.EXAMPLE
  .\install.ps1
.EXAMPLE
  .\install.ps1 -ServiceName HScaleTest -HttpPort 5051 -HttpsPort 5444 -DatabaseName HScaleTest -NoPrompt
#>
[CmdletBinding()]
param(
  [string]$ServiceName,
  [int]$HttpPort,
  [int]$HttpsPort,
  [string]$DatabaseName,
  [string]$SqlInstance,
  [string]$SqlSetupPath,
  [switch]$NoPrompt,
  [switch]$SkipFirewall,
  [switch]$SkipService,
  [switch]$DemoUsers
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Root = $PSScriptRoot
$MinNodeMajor = 20
$MinSqlMajor = 17          # SQL Server 2025: the schema scripts use BASE64_ENCODE / BASE64_DECODE
$SqlRegRoot = 'HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server'
$GeneratedSaPassword = $null

# ---------------------------------------------------------------- helpers

function Write-Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text)   { Write-Host "   [ok] $Text" -ForegroundColor Green }
function Write-Note([string]$Text) { Write-Host "   $Text" -ForegroundColor Gray }
function Write-Warn2([string]$Text) { Write-Host "   [!] $Text" -ForegroundColor Yellow }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

function Test-Command([string]$Name) { [bool](Get-Command $Name -ErrorAction SilentlyContinue) }

function Test-PortFree([int]$Port) {
  -not (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function New-RandomPassword([int]$Length = 24) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'.ToCharArray()
  $bytes = New-Object byte[] $Length
  $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
  $rng.GetBytes($bytes)
  $rng.Dispose()
  $body = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
  "Aa1$body"   # prefix guarantees upper + lower + digit for the SQL password policy
}

function Invoke-Native([string]$File, [string[]]$Arguments, [int[]]$OkCodes = @(0)) {
  & $File @Arguments
  if ($OkCodes -notcontains $LASTEXITCODE) {
    throw "$File exited with code $LASTEXITCODE"
  }
}

# Takes a value from a parameter, else asks (unless -NoPrompt), else uses the default. Validate returns an error string or $null.
function Resolve-Setting([string]$Label, $Given, $Default, [scriptblock]$Validate) {
  $isGiven = ($null -ne $Given) -and ("$Given" -ne '') -and ("$Given" -ne '0')
  if ($isGiven) {
    $err = & $Validate "$Given"
    if ($err) { throw "$Label : $err" }
    return $Given
  }
  if ($NoPrompt) {
    $err = & $Validate "$Default"
    if ($err) { throw "$Label (default '$Default') : $err" }
    return $Default
  }
  while ($true) {
    $v = Read-Host "$Label [$Default]"
    if ([string]::IsNullOrWhiteSpace($v)) { $v = "$Default" }
    $err = & $Validate $v.Trim()
    if (-not $err) { return $v.Trim() }
    Write-Warn2 $err
  }
}

function Confirm-Yes([string]$Question, [bool]$Default = $true) {
  if ($NoPrompt) { return $Default }
  $hint = if ($Default) { 'Y/n' } else { 'y/N' }
  $a = Read-Host "$Question [$hint]"
  if ([string]::IsNullOrWhiteSpace($a)) { return $Default }
  return ($a.Trim().ToLower().StartsWith('y'))
}

# ---------------------------------------------------------------- 1. Node.js

function Get-NodeMajor {
  if (-not (Test-Command 'node')) { return 0 }
  $v = (& node --version) 2>$null
  if ($v -match '^v(\d+)') { return [int]$Matches[1] }
  return 0
}

function Install-Node {
  if (Test-Command 'winget') {
    Write-Note 'Installing Node.js LTS with winget...'
    & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
    Update-SessionPath
    if ((Get-NodeMajor) -ge $MinNodeMajor) { return }
    Write-Warn2 'winget did not leave a usable Node.js; trying the direct download.'
  }
  Write-Note 'Downloading the latest Node.js LTS from nodejs.org...'
  $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
  $release = $index | Where-Object { $_.lts } | Select-Object -First 1
  $msi = Join-Path $env:TEMP "node-$($release.version)-x64.msi"
  Invoke-WebRequest "https://nodejs.org/dist/$($release.version)/node-$($release.version)-x64.msi" -OutFile $msi -UseBasicParsing
  $p = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait -PassThru
  if ($p.ExitCode -notin 0, 3010) { throw "Node.js installer failed (exit code $($p.ExitCode))." }
  Update-SessionPath
}

function Ensure-Node {
  Write-Step "Node.js $MinNodeMajor or newer"
  $major = Get-NodeMajor
  if ($major -ge $MinNodeMajor) { Write-Ok "Node.js $(& node --version) is installed"; return }
  if ($major -gt 0) { Write-Warn2 "Node.js v$major is too old." } else { Write-Note 'Node.js is not installed.' }
  Install-Node
  if ((Get-NodeMajor) -lt $MinNodeMajor) { throw 'Node.js 20+ is still not available. Install it from https://nodejs.org and run this script again.' }
  Write-Ok "Node.js $(& node --version) installed"
}

# ---------------------------------------------------------------- 2. sqlcmd

function Ensure-Sqlcmd {
  Write-Step 'sqlcmd (SQL Server command line)'
  if (Test-Command 'sqlcmd') { Write-Ok 'sqlcmd is installed'; return }
  if (-not (Test-Command 'winget')) {
    throw 'sqlcmd is missing and winget is not available. Install "Microsoft.Sqlcmd" (go-sqlcmd) or the SQL Server command line utilities, then run this script again.'
  }
  Write-Note 'Installing sqlcmd with winget...'
  & winget install --id Microsoft.Sqlcmd -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
  Update-SessionPath
  if (-not (Test-Command 'sqlcmd')) { throw 'sqlcmd is still not on PATH after installation. Open a new Administrator PowerShell and run this script again.' }
  Write-Ok 'sqlcmd installed'
}

function Invoke-Sql([string]$Server, [string]$Query) {
  $out = & sqlcmd -S $Server -E -C -b -h -1 -W -Q $Query 2>&1
  if ($LASTEXITCODE -ne 0) { throw "sqlcmd failed against '$Server': $(($out | Out-String).Trim())" }
  ($out | Out-String).Trim()
}

# ---------------------------------------------------------------- 3. SQL Server

function Get-SqlInstances {
  $key = "$SqlRegRoot\Instance Names\SQL"
  if (-not (Test-Path $key)) { return @() }
  $props = Get-ItemProperty $key
  $list = @()
  foreach ($p in $props.PSObject.Properties) {
    if ($p.Name -like 'PS*') { continue }
    $ver = (Get-ItemProperty "$SqlRegRoot\$($p.Value)\Setup" -ErrorAction SilentlyContinue).Version
    $major = 0
    if ($ver -match '^(\d+)\.') { $major = [int]$Matches[1] }
    $list += [pscustomobject]@{ Name = $p.Name; Id = $p.Value; Version = $ver; Major = $major }
  }
  return $list
}

function Get-SqlServiceName([string]$Name) {
  if ($Name -eq 'MSSQLSERVER') { 'MSSQLSERVER' } else { "MSSQL`$$Name" }
}

function Install-SqlServer([string]$InstanceName) {
  $script:GeneratedSaPassword = New-RandomPassword
  $admin = "$env:USERDOMAIN\$env:USERNAME"
  $setupArgs = "/Q /IACCEPTSQLSERVERLICENSETERMS /ACTION=Install /FEATURES=SQLEngine /INSTANCENAME=$InstanceName " +
    "/SECURITYMODE=SQL /SAPWD=`"$($script:GeneratedSaPassword)`" /SQLSYSADMINACCOUNTS=`"$admin`" `"BUILTIN\Administrators`" " +
    "/TCPENABLED=1 /UPDATEENABLED=0"

  # Order: -SqlSetupPath, then the SQL Server media bundled in the repo, then winget.
  $media = $SqlSetupPath
  if (-not $media) {
    $bundled = Join-Path $Root 'SqlServer2025_Files'
    if (Test-Path $bundled) {
      $found = Get-ChildItem $bundled -Filter 'setup.exe' -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { Test-Path (Join-Path $_.DirectoryName 'x64\Setup') } | Select-Object -First 1
      if ($found) { $media = $found.FullName; Write-Note "Using the SQL Server media bundled in the repo: $media" }
    }
  }

  if ($media) {
    if (-not (Test-Path $media)) { throw "SQL Server setup not found: $media" }
    Write-Note "Installing SQL Server instance $InstanceName (this takes several minutes)..."
    $p = Start-Process $media -ArgumentList $setupArgs -WorkingDirectory (Split-Path $media) -Wait -PassThru
    if ($p.ExitCode -notin 0, 3010) { throw "SQL Server setup failed (exit code $($p.ExitCode)). See %ProgramFiles%\Microsoft SQL Server\*\Setup Bootstrap\Log\Summary.txt" }
    return
  }

  if (-not (Test-Command 'winget')) {
    throw "SQL Server $MinSqlMajor+ (2025) is not installed and winget is not available. Download SQL Server 2025 Express and run this script again with -SqlSetupPath <path to SQLEXPR_x64_ENU.exe or setup.exe>."
  }
  $wingetId = 'Microsoft.SQLServer.2025.Express'
  & winget show --id $wingetId -e --accept-source-agreements *> $null
  if ($LASTEXITCODE -ne 0) {
    throw "winget has no package '$wingetId'. Download SQL Server 2025 Express and run this script again with -SqlSetupPath <path to SQLEXPR_x64_ENU.exe or setup.exe>."
  }
  Write-Note "Installing SQL Server 2025 Express instance $InstanceName with winget (this takes several minutes)..."
  & winget install --id $wingetId -e --silent --accept-package-agreements --accept-source-agreements --override $setupArgs | Out-Host
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 3010) { Write-Warn2 "winget exit code $LASTEXITCODE (checking whether the instance exists anyway)." }
}

function Ensure-SqlServer {
  Write-Step "SQL Server $MinSqlMajor+ (2025)"
  $all = @(Get-SqlInstances)
  $eligible = @($all | Where-Object { $_.Major -ge $MinSqlMajor })

  if ($SqlInstance) {
    $chosen = $all | Where-Object { $_.Name -ieq $SqlInstance } | Select-Object -First 1
    if ($chosen -and $chosen.Major -lt $MinSqlMajor) { throw "Instance $SqlInstance is SQL Server $($chosen.Version); version $MinSqlMajor.x (2025) or newer is required." }
  }
  elseif ($eligible.Count -eq 1) { $chosen = $eligible[0] }
  elseif ($eligible.Count -gt 1) {
    Write-Note 'Several suitable SQL Server instances found:'
    for ($i = 0; $i -lt $eligible.Count; $i++) { Write-Note ("  {0}) {1}  ({2})" -f ($i + 1), $eligible[$i].Name, $eligible[$i].Version) }
    $pick = 1
    if (-not $NoPrompt) {
      $answer = Read-Host 'Use which one? [1]'
      if ($answer -match '^\d+$' -and [int]$answer -ge 1 -and [int]$answer -le $eligible.Count) { $pick = [int]$answer }
    }
    $chosen = $eligible[$pick - 1]
  }
  else { $chosen = $null }

  if (-not $chosen) {
    if ($all.Count -gt 0) { Write-Warn2 ('Existing instance(s) are older than SQL Server 2025: ' + (($all | ForEach-Object { "$($_.Name) $($_.Version)" }) -join ', ')) }
    $newName = if ($SqlInstance) { $SqlInstance } elseif ($all | Where-Object { $_.Name -ieq 'SQLEXPRESS' }) { 'HSCALESQL' } else { 'SQLEXPRESS' }
    if (-not (Confirm-Yes "Install SQL Server 2025 as a new instance named $newName now?")) { throw 'SQL Server 2025 is required. Aborting.' }
    Install-SqlServer $newName
    $chosen = @(Get-SqlInstances) | Where-Object { $_.Name -ieq $newName } | Select-Object -First 1
    if (-not $chosen) { throw "SQL Server instance $newName was not found after installation. Check the setup log under %ProgramFiles%\Microsoft SQL Server\*\Setup Bootstrap\Log." }
    Write-Ok "SQL Server instance $newName installed"
  }
  else {
    Write-Ok "Using SQL Server instance $($chosen.Name) ($($chosen.Version))"
  }
  return $chosen
}

# Mixed-mode authentication + a fixed TCP port, so the app can reach the instance as localhost,<port>.
function Set-SqlInstanceNetwork($Instance) {
  Write-Step 'SQL Server authentication mode and TCP port'
  $base = "$SqlRegRoot\$($Instance.Id)\MSSQLServer"
  $tcp = "$base\SuperSocketNetLib\Tcp"
  $ipAll = "$tcp\IPAll"
  $changed = $false

  if ((Get-ItemProperty $base).LoginMode -ne 2) {
    Write-Warn2 'Instance is Windows-authentication only; the app signs in with a SQL login.'
    if (-not (Confirm-Yes 'Switch the instance to mixed mode (SQL + Windows) authentication?')) { throw 'Mixed mode is required.' }
    Set-ItemProperty $base -Name LoginMode -Value 2
    $changed = $true
  }
  if ((Get-ItemProperty $tcp).Enabled -ne 1) { Set-ItemProperty $tcp -Name Enabled -Value 1; $changed = $true }

  $port = (Get-ItemProperty $ipAll).TcpPort
  if ([string]::IsNullOrWhiteSpace($port) -or $port -match ',') {
    $candidate = 1433
    while (-not (Test-PortFree $candidate)) { $candidate++ }
    Set-ItemProperty $ipAll -Name TcpPort -Value "$candidate"
    Set-ItemProperty $ipAll -Name TcpDynamicPorts -Value ''
    $port = "$candidate"
    $changed = $true
  }

  $svc = Get-SqlServiceName $Instance.Name
  if ($changed) {
    Write-Note "Restarting $svc to apply the change..."
    Restart-Service $svc -Force
  }
  elseif ((Get-Service $svc).Status -ne 'Running') {
    Start-Service $svc
  }
  (Get-Service $svc).WaitForStatus('Running', [TimeSpan]::FromSeconds(90))
  Write-Ok "Mixed mode on, TCP port $port, service $svc running"
  return [int]$port
}

# ---------------------------------------------------------------- 4. instance settings

function Get-FreePortPair {
  $n = 0
  while (-not ((Test-PortFree (5050 + $n)) -and (Test-PortFree (5443 + $n)))) { $n++ }
  return @((5050 + $n), (5443 + $n))
}

function Get-InstanceSettings {
  Write-Step 'Instance settings'
  Write-Note 'Use different values for every HScale instance installed on this machine.'

  $defaultService = 'HScaleExpress'
  $n = 2
  while (Get-Service -Name $defaultService -ErrorAction SilentlyContinue) { $defaultService = "HScaleExpress$n"; $n++ }

  $svcName = Resolve-Setting 'Windows service name' $ServiceName $defaultService {
    param($v)
    if ($v -notmatch '^[A-Za-z][A-Za-z0-9_]{1,63}$') { return 'Use 2-64 letters, digits or underscores, starting with a letter.' }
    if (Get-Service -Name $v -ErrorAction SilentlyContinue) { return "A service named '$v' already exists on this machine." }
    return $null
  }

  $pair = Get-FreePortPair
  $http = [int](Resolve-Setting 'HTTP port' $HttpPort $pair[0] {
    param($v)
    if ($v -notmatch '^\d+$' -or [int]$v -lt 1024 -or [int]$v -gt 65535) { return 'Enter a port between 1024 and 65535.' }
    if (-not (Test-PortFree ([int]$v))) { return "Port $v is already in use." }
    return $null
  })
  $https = [int](Resolve-Setting 'HTTPS port' $HttpsPort $pair[1] {
    param($v)
    if ($v -notmatch '^\d+$' -or [int]$v -lt 1024 -or [int]$v -gt 65535) { return 'Enter a port between 1024 and 65535.' }
    if ([int]$v -eq $http) { return 'HTTPS port must differ from the HTTP port.' }
    if (-not (Test-PortFree ([int]$v))) { return "Port $v is already in use." }
    return $null
  })

  $db = Resolve-Setting 'Database name' $DatabaseName 'HScale' {
    param($v)
    if ($v -notmatch '^[A-Za-z][A-Za-z0-9_]{0,59}$') { return 'Use up to 60 letters, digits or underscores, starting with a letter.' }
    return $null
  }

  return [pscustomobject]@{ ServiceName = $svcName; HttpPort = $http; HttpsPort = $https; Database = $db; DbUser = "$($db)_app" }
}

# ---------------------------------------------------------------- 5. .env

function Set-EnvValue([string]$Text, [string]$Key, [string]$Value) {
  $pattern = "(?m)^$([regex]::Escape($Key))=[^\r\n]*"
  $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{ param($m) "$Key=$Value" }
  if ([regex]::IsMatch($Text, $pattern)) { return [regex]::Replace($Text, $pattern, $evaluator) }
  return $Text.TrimEnd() + "`r`n$Key=$Value`r`n"
}

function Write-EnvFile($Settings, $Instance, [int]$SqlPort) {
  Write-Step 'Writing .env'
  $envPath = Join-Path $Root '.env'
  $examplePath = Join-Path $Root '.env.example'
  if (Test-Path $envPath) {
    $backup = "$envPath.bak"
    Copy-Item $envPath $backup -Force
    $text = [IO.File]::ReadAllText($envPath)
    $oldDb = [regex]::Match($text, '(?m)^DB_NAME=([^\r\n]*)').Groups[1].Value.Trim()
    if ($oldDb -eq $Settings.Database) {
      Write-Note 'Existing .env kept as .env.bak; its passwords are reused (same database).'
    }
    else {
      # An .env from another instance (e.g. a copied folder): never share its secrets with this one.
      $text = Set-EnvValue $text 'DB_PASSWORD' ''
      $text = Set-EnvValue $text 'JWT_SECRET' ''
      Write-Note 'Existing .env belongs to another database; kept as .env.bak and new passwords are generated.'
    }
  }
  else { $text = [IO.File]::ReadAllText($examplePath) }

  $sqlcmdServer = if ($Instance.Name -eq 'MSSQLSERVER') { '.' } else { ".\$($Instance.Name)" }
  $values = [ordered]@{
    SERVICE_NAME  = $Settings.ServiceName
    HTTP_PORT     = "$($Settings.HttpPort)"
    HTTPS_PORT    = "$($Settings.HttpsPort)"
    DB_SERVER     = 'localhost'
    DB_PORT       = "$SqlPort"
    DB_NAME       = $Settings.Database
    DB_USER       = $Settings.DbUser
    SQLCMD_SERVER = $sqlcmdServer
  }
  foreach ($k in $values.Keys) { $text = Set-EnvValue $text $k $values[$k] }
  # UTF-8 without BOM: a BOM would corrupt the first key for dotenv.
  [IO.File]::WriteAllText($envPath, $text, (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok '.env written (DB_PASSWORD and JWT_SECRET are generated by the next step)'
  return $sqlcmdServer
}

# ---------------------------------------------------------------- 6. app setup

function Invoke-Npm([string[]]$NpmArgs) {
  Push-Location $Root
  try {
    & npm @NpmArgs
    if ($LASTEXITCODE -ne 0) { throw "npm $($NpmArgs -join ' ') failed (exit code $LASTEXITCODE)." }
  }
  finally { Pop-Location }
}

function Install-AppService($Settings) {
  Write-Step "Installing Windows service $($Settings.ServiceName)"
  $npmCmd = (Get-Command npm.cmd).Source
  $p = Start-Process $npmCmd -ArgumentList 'run', 'service:install' -WorkingDirectory $Root -NoNewWindow -PassThru
  if (-not $p.WaitForExit(180000)) { $p.Kill(); Write-Warn2 'service:install did not exit in 3 minutes; checking the service anyway.' }

  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $svc = Get-Service -Name $Settings.ServiceName -ErrorAction SilentlyContinue
  } while ((-not $svc -or $svc.Status -ne 'Running') -and (Get-Date) -lt $deadline)
  if (-not $svc -or $svc.Status -ne 'Running') { throw "Service $($Settings.ServiceName) is not running. See logs\ and the daemon logs under backend\src\daemon\." }
  Write-Ok "Service $($Settings.ServiceName) is running"
}

function Add-FirewallRules($Settings) {
  $name = "$($Settings.ServiceName) (HTTP $($Settings.HttpPort) / HTTPS $($Settings.HttpsPort))"
  if (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue) { Write-Ok 'Firewall rule already present'; return }
  New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $Settings.HttpPort, $Settings.HttpsPort -Action Allow | Out-Null
  Write-Ok "Firewall rule added: $name"
}

function Test-AppHealth($Settings) {
  Write-Step 'Health check'
  $url = "http://localhost:$($Settings.HttpPort)/api/health"
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $r = Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 5
      if ($r.StatusCode -eq 200) { Write-Ok "$url answered 200"; return $true }
    }
    catch { Start-Sleep -Seconds 2 }
  }
  Write-Warn2 "$url did not answer. Check logs\hscale.log."
  return $false
}

# ================================================================ main

Write-Host 'HScale installer' -ForegroundColor White
Write-Host "Folder: $Root"
foreach ($f in 'package.json', 'database\setup.js', '.env.example') {
  if (-not (Test-Path (Join-Path $Root $f))) { throw "Run install.ps1 from the HScale folder (missing $f)." }
}

Ensure-Node
Ensure-Sqlcmd
$instance = Ensure-SqlServer
$sqlPort = Set-SqlInstanceNetwork $instance
$settings = Get-InstanceSettings

$sqlcmdServer = if ($instance.Name -eq 'MSSQLSERVER') { '.' } else { ".\$($instance.Name)" }
Write-Step 'Checking SQL Server access'
if ((Invoke-Sql $sqlcmdServer "SET NOCOUNT ON; SELECT IS_SRVROLEMEMBER('sysadmin')") -ne '1') {
  throw "Your Windows account ($env:USERDOMAIN\$env:USERNAME) is not a sysadmin on $sqlcmdServer. Add it as sysadmin, or run this script as an account that is."
}
Write-Ok "Signed in to $sqlcmdServer as sysadmin"
$dbExists = (Invoke-Sql $sqlcmdServer "SET NOCOUNT ON; SELECT COUNT(*) FROM sys.databases WHERE name = N'$($settings.Database)'") -ne '0'
if ($dbExists) {
  Write-Warn2 "Database '$($settings.Database)' already exists on this SQL Server. If another HScale instance uses it, choose a different name."
  if (-not (Confirm-Yes 'Reuse it (schema scripts are re-runnable; existing data is kept)?' $false)) { throw 'Aborted: choose another database name and run again.' }
}

Write-Host "`nAbout to install:" -ForegroundColor White
Write-Host "  Service   : $($settings.ServiceName)"
Write-Host "  HTTP/HTTPS: $($settings.HttpPort) / $($settings.HttpsPort)"
Write-Host "  Database  : $($settings.Database) on $sqlcmdServer (SQL login $($settings.DbUser), TCP $sqlPort)"
Write-Host "  Folder    : $Root"
if (-not (Confirm-Yes 'Continue?')) { Write-Host 'Cancelled.'; return }

[void](Write-EnvFile $settings $instance $sqlPort)

Write-Step 'Installing npm packages'
Invoke-Npm @('ci')
Write-Ok 'Packages installed'

Write-Step 'Creating the database and schema (npm run setup)'
if ($DemoUsers) { Invoke-Npm @('run', 'setup', '--', '--demo-users') } else { Invoke-Npm @('run', 'setup') }

Write-Step 'Testing the application login over TCP'
$envText = [IO.File]::ReadAllText((Join-Path $Root '.env'))
$dbPass = [regex]::Match($envText, '(?m)^DB_PASSWORD=([^\r\n]*)').Groups[1].Value.Trim()
$probe = & sqlcmd -S "tcp:localhost,$sqlPort" -U $settings.DbUser -P $dbPass -d $settings.Database -C -b -h -1 -W -Q 'SET NOCOUNT ON; SELECT 1' 2>&1
if ($LASTEXITCODE -ne 0) { throw "The app login $($settings.DbUser) cannot connect on localhost,$sqlPort : $(($probe | Out-String).Trim())" }
Write-Ok "$($settings.DbUser) can connect to $($settings.Database) on localhost,$sqlPort"

$healthy = $null
if (-not $SkipService) {
  Install-AppService $settings
  if (-not $SkipFirewall -and (Confirm-Yes "Open Windows Firewall for ports $($settings.HttpPort) and $($settings.HttpsPort)?")) { Add-FirewallRules $settings }
  $healthy = Test-AppHealth $settings
}

Write-Host "`n================ HScale is ready ================" -ForegroundColor Green
Write-Host "  HTTP    : http://localhost:$($settings.HttpPort)"
Write-Host "  HTTPS   : https://localhost:$($settings.HttpsPort)  (self-signed certificate)"
Write-Host '  Sign in : HSCALEADMIN / HSCALEADMIN  (change it after first sign-in)'
Write-Host "  Service : $($settings.ServiceName)   (remove with: npm run service:uninstall)"
if ($GeneratedSaPassword) {
  Write-Host "`n  SQL Server was installed by this script. Its 'sa' password (shown once, store it safely):" -ForegroundColor Yellow
  Write-Host "    $GeneratedSaPassword" -ForegroundColor Yellow
}
if ($SkipService) { Write-Host "`n  Service skipped. Start in the foreground with: npm start" }
elseif ($healthy -eq $false) { Write-Host "`n  The service is running but the health check failed - see logs\hscale.log." -ForegroundColor Yellow }
