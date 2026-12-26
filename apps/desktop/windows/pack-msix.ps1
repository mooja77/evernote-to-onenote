param(
    [Parameter(Mandatory)][string]$Payload,
    [Parameter(Mandatory)][string]$Assets,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][string]$MakeAppx,
    [string]$IdentityName = 'JMSDevLab.EvernoteToOneNote.Test',
    [string]$Publisher = 'CN=JMSDevLabTest',
    [string]$PublisherDisplayName = 'JMS Dev Lab'
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Payload).Path
$logoDir = (Resolve-Path -LiteralPath $Assets).Path
$tool = (Resolve-Path -LiteralPath $MakeAppx).Path
if (!(Test-Path -LiteralPath (Join-Path $source 'Evernote to OneNote.exe') -PathType Leaf)) {
    throw 'Select the x64 Electron win-unpacked folder.'
}

$output = New-Item -ItemType Directory -Path $OutputDirectory
$stage = Join-Path $output.FullName 'staged'
$assetStage = Join-Path $stage 'Assets'
$package = Join-Path $output.FullName 'EvernoteToOneNote-x64.msix'
New-Item -ItemType Directory -Path $assetStage | Out-Null
Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination $stage -Recurse
foreach ($logo in 'StoreLogo.png', 'Square150x150Logo.png', 'Square44x44Logo.png') {
    Copy-Item -LiteralPath (Join-Path $logoDir $logo) -Destination $assetStage
}

[xml]$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw
$appPackage = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../package.json') -Raw | ConvertFrom-Json
if ($appPackage.version -notmatch '^\d+\.\d+\.\d+$') {
    throw 'A three-part app version is required to build the Store package.'
}
$manifest.Package.Identity.Name = $IdentityName
$manifest.Package.Identity.Publisher = $Publisher
$manifest.Package.Identity.Version = $appPackage.version + '.0'
$manifest.Package.Properties.PublisherDisplayName = $PublisherDisplayName
$manifest.Save((Join-Path $stage 'AppxManifest.xml'))

& $tool pack /d $stage /p $package
if ($LASTEXITCODE -ne 0) { throw 'MakeAppx pack failed.' }
& $tool unpack /p $package /d (Join-Path $output.FullName 'unpacked')
if ($LASTEXITCODE -ne 0) { throw 'MakeAppx round trip failed.' }
Get-FileHash -LiteralPath $package -Algorithm SHA256
