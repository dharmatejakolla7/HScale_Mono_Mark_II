<#
 Registers the on-demand Windows task that the "Update now" button starts.
 Run once from an elevated PowerShell:  powershell -ExecutionPolicy Bypass -File tools\install-update-task.ps1
 The task runs as you, with the highest privileges, because an update must stop the service and back up the database.
 By default it runs only while you are signed in to Windows. Add -StorePassword to let it run when you are signed out.
 Remove it with:  Unregister-ScheduledTask -TaskName HScaleUpdate -Confirm:$false
#>
param(
  [string]$TaskName = 'HScaleUpdate',
  [switch]$StorePassword,
  # For testing only, e.g. '--from-dir C:\path\to\clone --force'. Register again without it afterwards.
  [string]$UpdateArgs = ''
)

$ErrorActionPreference = 'Stop'
$principalCheck = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this from an elevated (Administrator) PowerShell.'
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$node = (Get-Command node -ErrorAction Stop).Source
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute $node -Argument ('tools\update.js --apply ' + $UpdateArgs).Trim() -WorkingDirectory $root
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

if ($StorePassword) {
  $cred = Get-Credential -UserName $user -Message 'Password for the account that runs HScale updates'
  $principal = New-ScheduledTaskPrincipal -UserId $cred.UserName -LogonType Password -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal -User $cred.UserName -Password $cred.GetNetworkCredential().Password -Force | Out-Null
} else {
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal -Force | Out-Null
}

Write-Host "Task '$TaskName' registered for $user. Folder: $root"
