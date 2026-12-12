$ErrorActionPreference='Stop'
$bridgeSource=$PSScriptRoot
$bridgeTarget=Join-Path $env:LOCALAPPDATA 'CodexBridge'
. (Join-Path $bridgeSource 'scripts\Installation-State.ps1')
$bridgeHadInstallation=Test-Path -LiteralPath (Join-Path $bridgeTarget 'runtime\installation.json')
$bridgeConfig=Get-BridgeUpgradeConfig -SourceRoot $bridgeSource -TargetRoot $bridgeTarget
if($bridgeSource -eq $bridgeTarget){throw 'Run the installer from the source project.'}
if((Test-Path -LiteralPath $bridgeTarget) -and -not (Test-Path -LiteralPath (Join-Path $bridgeTarget 'runtime\installation.json'))){throw 'The installation folder already exists but is not a managed Bridge installation.'}
$bridgeRuntime=Join-Path $bridgeTarget 'runtime'
$bridgeStateRoot=if($bridgeHadInstallation){$bridgeTarget}else{$bridgeSource}
$bridgeDurableFiles=@('access-token','backend-token','backend.json','receipts.jsonl','schedules.json','storage-key.dpapi','storage-policy.json','schedule-signing-key.pem','schedules.json.unsigned-backup','restore-review.json','restored-manifest.json','phone-read-events.jsonl','native-owners.json','scheduled-editor-starts.json','server-private.cblog','devices.json','device-audit.jsonl','local-action-key.pem','local-action-device.json','supervisors.json')
$bridgeDurableFiles+=@('phone-access.cbe','upload-lifecycle.cbe','composer-intents.cbe')
$bridgeDurableFiles+=@(Get-ChildItem -LiteralPath (Join-Path $bridgeStateRoot 'runtime') -Filter 'upload-guard-*.cbe' -File | ForEach-Object {
  if($_.Name -notmatch '^upload-guard-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.cbe$'){throw 'Unrecognized upload retention guard. Preserve it for recovery before installing.'}
  $_.Name
})
$bridgeDurableFiles+=@(Get-ChildItem -LiteralPath (Join-Path $bridgeStateRoot 'runtime') -Filter 'supervisor-request-*.cbe' -File | ForEach-Object {
  if($_.Name -notmatch '^supervisor-request-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.cbe$'){throw 'Unrecognized prepared supervisor request. Preserve it for recovery before installing.'}
  $_.Name
})
$bridgeDurableDirectories=@('uploads','backups','drafts')
# Keep this preflight before installation writes. A partially migrated target
# needs reconciliation, not a merge that could pair prompts with a foreign key.
function Assert-BridgeStateCopySafe([string]$From,[string]$To,[string[]]$Files,[string[]]$Directories){
  $bridgeFromRoot=[IO.Path]::GetFullPath($From).TrimEnd([char[]]'\/')
  $bridgeToRoot=[IO.Path]::GetFullPath($To).TrimEnd([char[]]'\/')
  if([string]::Equals($bridgeFromRoot,$bridgeToRoot,[StringComparison]::OrdinalIgnoreCase)){return}
  foreach($bridgeRoot in @($bridgeFromRoot,$bridgeToRoot)){
    if(Test-Path -LiteralPath $bridgeRoot){
      $bridgeRootItem=Get-Item -LiteralPath $bridgeRoot -Force
      if(-not $bridgeRootItem.PSIsContainer -or ($bridgeRootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'State migration requires ordinary runtime directories.'}
    }
  }
  foreach($bridgeName in $Files){
    $bridgeFromFile=Join-Path $bridgeFromRoot $bridgeName
    $bridgeToFile=Join-Path $bridgeToRoot $bridgeName
    $bridgeFromExists=Test-Path -LiteralPath $bridgeFromFile
    $bridgeToExists=Test-Path -LiteralPath $bridgeToFile
    foreach($bridgeCandidate in @($bridgeFromFile,$bridgeToFile)){
      if(Test-Path -LiteralPath $bridgeCandidate){
        $bridgeItem=Get-Item -LiteralPath $bridgeCandidate -Force
        if($bridgeItem.PSIsContainer -or ($bridgeItem.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'State migration requires ordinary durable files.'}
      }
    }
    if($bridgeToExists -and (-not $bridgeFromExists -or (Get-FileHash -LiteralPath $bridgeFromFile).Hash -ne (Get-FileHash -LiteralPath $bridgeToFile).Hash)){throw 'Destination contains conflicting Bridge state. Reconcile it before installing; no durable files were replaced.'}
  }
  foreach($bridgeName in $Directories){
    $bridgeFromDirectory=Join-Path $bridgeFromRoot $bridgeName
    $bridgeToDirectory=Join-Path $bridgeToRoot $bridgeName
    foreach($bridgeCandidate in @($bridgeFromDirectory,$bridgeToDirectory)){
      if(Test-Path -LiteralPath $bridgeCandidate){
        $bridgeItem=Get-Item -LiteralPath $bridgeCandidate -Force
        if(-not $bridgeItem.PSIsContainer -or ($bridgeItem.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'State migration requires ordinary data directories.'}
      }
    }
    if((Test-Path -LiteralPath $bridgeToDirectory) -and @(Get-ChildItem -LiteralPath $bridgeToDirectory -Force).Count){throw 'Destination data directory is not empty. Refusing to merge uploads or backups.'}
    if(Test-Path -LiteralPath $bridgeFromDirectory){
      foreach($bridgeEntry in Get-ChildItem -LiteralPath $bridgeFromDirectory -Recurse -Force){
        if($bridgeEntry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'State migration cannot copy linked data entries.'}
      }
    }
  }
}
# End state migration preflight helper.
Assert-BridgeStateCopySafe (Join-Path $bridgeStateRoot 'runtime') $bridgeRuntime $bridgeDurableFiles $bridgeDurableDirectories
function Copy-BridgeFolder([string]$From,[string]$To){
  New-Item -ItemType Directory -Path $To -Force|Out-Null
  $null=& robocopy.exe $From $To /E /COPY:DAT /DCOPY:DAT /R:2 /W:1 /NFL /NDL /NJH /NJS /NP /XJ
  if($LASTEXITCODE -ge 8){throw "Could not copy $From"}
}
function Write-BridgeJson([string]$File,$Value){[IO.File]::WriteAllText($File,($Value|ConvertTo-Json -Depth 20),(New-Object Text.UTF8Encoding($false)))}
New-Item -ItemType Directory -Path (Join-Path $bridgeTarget 'runtime') -Force|Out-Null
$bridgeSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $bridgeRuntime /inheritance:r /grant:r "*$($bridgeSid):(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
if($LASTEXITCODE -ne 0){throw 'Could not protect the installation data.'}
if(-not (Test-Path -LiteralPath (Join-Path $bridgeRuntime 'installation.json'))){Write-BridgeJson (Join-Path $bridgeRuntime 'installation.json') @{sourceRoot=$bridgeSource;root=$bridgeTarget;stage='preparing'}}
Write-BridgeJson (Join-Path $bridgeRuntime 'maintenance.json') @{expiresAt=[DateTimeOffset]::UtcNow.AddMinutes(10).ToUnixTimeMilliseconds()}
foreach($bridgeFolder in @('src','public','scripts','editor-owner','docs')){Copy-BridgeFolder (Join-Path $bridgeSource $bridgeFolder) (Join-Path $bridgeTarget $bridgeFolder)}
foreach($bridgeFile in @('package.json','package-lock.json','README.md','LICENSE','SECURITY.md','CONTRIBUTING.md','AGENTS.md','Start-Bridge.ps1','Open-Bridge-VSCode.ps1','Connect-Phone.ps1','Install-Shortcuts.ps1','Open Codex Bridge.cmd','Open VS Code through Bridge.cmd','Connect Phone.cmd')){Copy-Item -LiteralPath (Join-Path $bridgeSource $bridgeFile) -Destination (Join-Path $bridgeTarget $bridgeFile) -Force}
$bridgePackages=(& (Get-Command node.exe).Source (Join-Path $bridgeSource 'scripts\production-packages.mjs'))|ConvertFrom-Json
foreach($bridgePackage in $bridgePackages){Copy-BridgeFolder (Join-Path $bridgeSource $bridgePackage) (Join-Path $bridgeTarget $bridgePackage)}
New-Item -ItemType Directory -Path (Join-Path $bridgeTarget 'bin') -Force|Out-Null
$bridgeNodeSource=(Get-Command node.exe).Source
$bridgeNode=Join-Path $bridgeTarget 'bin\node.exe'
if(-not (Test-Path -LiteralPath $bridgeNode)){Copy-Item -LiteralPath $bridgeNodeSource -Destination $bridgeNode}
$bridgeEngineVersion=(& $bridgeConfig.codexPath --version).Trim() -replace '[^a-zA-Z0-9._-]','-'
$bridgeEngineFolder=Join-Path $bridgeRuntime ('engine\'+$bridgeEngineVersion)
if(-not (Test-Path -LiteralPath (Join-Path $bridgeEngineFolder 'codex.exe'))){Copy-BridgeFolder (Split-Path -Parent $bridgeConfig.codexPath) $bridgeEngineFolder}
$bridgePinnedEngine=Join-Path $bridgeEngineFolder 'codex.exe'
if((Get-FileHash -LiteralPath $bridgePinnedEngine).Hash -ne (Get-FileHash -LiteralPath $bridgeConfig.codexPath).Hash){throw 'Pinned Codex binary did not match the installed engine.'}
$bridgeExtension=Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $bridgeConfig.codexPath))
if(Test-Path -LiteralPath (Join-Path $bridgeExtension 'package.json')){Copy-BridgeFolder $bridgeExtension (Join-Path $bridgeRuntime ('extensions\'+(Split-Path -Leaf $bridgeExtension)))}
if(Test-Path -LiteralPath (Join-Path $bridgeSource 'runtime\editor\Code.exe')){Copy-BridgeFolder (Join-Path $bridgeSource 'runtime\editor') (Join-Path $bridgeRuntime 'editor')}
New-Item -ItemType Directory -Path (Join-Path $bridgeRuntime 'vscode-data\User') -Force|Out-Null
$bridgeSettingsFile=Join-Path $bridgeStateRoot 'runtime\vscode-data\User\settings.json'
$bridgeSettings=Get-Content -LiteralPath $bridgeSettingsFile -Raw|ConvertFrom-Json
$bridgeLauncherHash=(Get-FileHash -LiteralPath (Join-Path $bridgeTarget 'scripts\Launcher.cs')).Hash.ToLowerInvariant()
$bridgeAdapter=Join-Path $bridgeTarget ('bin\codex-bridge-'+$bridgeLauncherHash.Substring(0,12)+'.exe')
$bridgeSettings.'chatgpt.cliExecutable'=$bridgeAdapter
Write-BridgeJson (Join-Path $bridgeRuntime 'vscode-data\User\settings.json') $bridgeSettings
Write-BridgeJson (Join-Path $bridgeTarget 'bin\launcher.json') @{node=$bridgeNode;script=(Join-Path $bridgeTarget 'src\proxy.mjs')}
$bridgeCompiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if(-not (Test-Path -LiteralPath $bridgeAdapter)){
  & $bridgeCompiler /nologo /target:exe /r:System.Web.Extensions.dll (('/out:')+$bridgeAdapter) (Join-Path $bridgeTarget 'scripts\Launcher.cs')
  if($LASTEXITCODE -ne 0){throw 'Could not compile the installed transport adapter.'}
}
# Freeze only this app's web process before copying its durable state. The
# detached Codex engine and every unrelated process keep running.
$bridgeStateFile=Join-Path $bridgeStateRoot 'runtime\bridge.json'
if(Test-Path -LiteralPath $bridgeStateFile){
  $bridgeState=Get-Content -LiteralPath $bridgeStateFile -Raw|ConvertFrom-Json
  $bridgeProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$($bridgeState.pid)" -ErrorAction SilentlyContinue
  if($bridgeProcess){
    if($bridgeProcess.Name -ne 'node.exe' -or -not $bridgeProcess.CommandLine.Contains((Join-Path $bridgeStateRoot 'src\server.mjs'))){throw 'Refusing to stop a process that is not this Bridge web server.'}
    Stop-Process -Id $bridgeState.pid
    Wait-Process -Id $bridgeState.pid -Timeout 10 -ErrorAction SilentlyContinue
  }
}
Assert-BridgeStateCopySafe (Join-Path $bridgeStateRoot 'runtime') $bridgeRuntime $bridgeDurableFiles $bridgeDurableDirectories
foreach($bridgeFile in $bridgeDurableFiles){
  $bridgeFrom=Join-Path $bridgeStateRoot ('runtime\'+$bridgeFile)
  $bridgeTo=Join-Path $bridgeRuntime $bridgeFile
  if($bridgeFrom -ne $bridgeTo -and (Test-Path -LiteralPath $bridgeFrom)){Copy-Item -LiteralPath $bridgeFrom -Destination $bridgeTo -Force}
}
if(-not [string]::Equals([IO.Path]::GetFullPath($bridgeStateRoot),[IO.Path]::GetFullPath($bridgeTarget),[StringComparison]::OrdinalIgnoreCase)){
  foreach($bridgeDirectory in $bridgeDurableDirectories){
    $bridgeFrom=Join-Path $bridgeStateRoot ('runtime\'+$bridgeDirectory)
    $bridgeTo=Join-Path $bridgeRuntime $bridgeDirectory
    if(Test-Path -LiteralPath $bridgeFrom){Copy-BridgeFolder $bridgeFrom $bridgeTo}
  }
}
$bridgeConfig=Set-BridgeManagedEngine -Config $bridgeConfig -CodexPath $bridgePinnedEngine
Write-BridgeJson (Join-Path $bridgeRuntime 'config.json') $bridgeConfig
Write-BridgeJson (Join-Path $bridgeRuntime 'installation.json') @{sourceRoot=$bridgeSource;root=$bridgeTarget;installedAt=[DateTimeOffset]::UtcNow.ToString('o');nodePath=$bridgeNode;codexPath=$bridgePinnedEngine;publicOrigin=$bridgeConfig.publicOrigin}
$bridgePowerShell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$bridgeBackground=Join-Path $bridgeTarget 'scripts\Start-Background.ps1'
$bridgeArguments='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$bridgeBackground+'"'
$bridgeTaskName='Codex Bridge Background'
$bridgeTaskInstalled=$false
try{
  $bridgeExistingTask=Get-ScheduledTask -TaskName $bridgeTaskName -ErrorAction SilentlyContinue
  if($bridgeExistingTask -and $bridgeExistingTask.Actions.Arguments -notlike ('*'+$bridgeBackground+'*')){throw 'The task name belongs to another installation.'}
  $bridgePrincipal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  $bridgeTriggers=@((New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)),(New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)))
  $bridgeTaskSettings=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  $bridgeAction=New-ScheduledTaskAction -Execute $bridgePowerShell -Argument $bridgeArguments -WorkingDirectory $bridgeTarget
  Register-ScheduledTask -TaskName $bridgeTaskName -Action $bridgeAction -Trigger $bridgeTriggers -Principal $bridgePrincipal -Settings $bridgeTaskSettings -Force | Out-Null
  $bridgeTaskInstalled=$true
}catch{Write-Output 'Using the protected sign-in startup entry; scheduled task registration was unavailable.'}
$bridgeVbs=Join-Path $bridgeTarget 'Start-Background.vbs'
$bridgePowerCommand='"'+$bridgePowerShell+'" '+$bridgeArguments
[IO.File]::WriteAllText($bridgeVbs,('CreateObject("WScript.Shell").Run "'+$bridgePowerCommand.Replace('"','""')+'", 0, False'),[Text.Encoding]::Unicode)
New-Item -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Force|Out-Null
New-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'Codex Bridge' -Value ('"'+(Join-Path $env:SystemRoot 'System32\wscript.exe')+'" "'+$bridgeVbs+'"') -PropertyType String -Force|Out-Null
Remove-Item -LiteralPath (Join-Path $bridgeRuntime 'maintenance.json') -Force
Start-Process -FilePath $bridgePowerShell -ArgumentList $bridgeArguments -WorkingDirectory $bridgeTarget -WindowStyle Hidden|Out-Null
& (Join-Path $bridgeTarget 'Start-Bridge.ps1')
& (Join-Path $bridgeTarget 'Install-Shortcuts.ps1') -PreviousRoot $bridgeSource
Write-BridgeJson (Join-Path $bridgeSource 'runtime\installed-location.json') @{root=$bridgeTarget}
Write-BridgeJson (Join-Path $bridgeSource 'runtime\config.json') $bridgeConfig
# Older, already-open Bridge editor windows use the new stable adapter on
# their next transport launch, without reloading their current running work.
Write-BridgeJson (Join-Path $bridgeSource 'bin\launcher.json') @{node=$bridgeNode;script=(Join-Path $bridgeTarget 'src\proxy.mjs')}
Write-BridgeJson (Join-Path $bridgeRuntime 'startup.json') @{scheduledTask=$bridgeTaskInstalled;signInStartup=$true;taskName=$bridgeTaskName;keepAwakeOnAc=$true;keepAwakeOnBattery=$true}
Write-Output ('Installed automatic Bridge recovery at '+$bridgeTarget+'. The private URL and access credentials are unchanged.')
