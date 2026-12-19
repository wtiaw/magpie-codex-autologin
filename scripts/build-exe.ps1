#requires -Version 7.0
<#
.SYNOPSIS
  重新打包内置 payload 并发布单文件 Windows GUI exe。

.DESCRIPTION
  需要本机安装：
    - Node.js 20+（用于提供内嵌的 node.exe 与 playwright-core 依赖）
    - .NET 8 SDK（dotnet publish，自包含 win-x64 单文件）

.PARAMETER NodeExe
  指定要内嵌的 node.exe 路径，默认使用 PATH 中的 node。

.PARAMETER OutputDir
  输出目录，默认 dist。

.PARAMETER SkipNpmInstall
  跳过 node_modules 缺失时的 npm install。
#>
param(
  [string]$NodeExe = '',
  [string]$OutputDir = '',
  [switch]$SkipNpmInstall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

if (-not $NodeExe) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw '未找到 node，请安装 Node.js 20+，或通过 -NodeExe 指定 node.exe 路径'
  }
  $NodeExe = $nodeCmd.Source
}
if (-not (Test-Path -LiteralPath $NodeExe)) {
  throw "node.exe 不存在: $NodeExe"
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules\playwright-core'))) {
  if ($SkipNpmInstall) {
    throw '缺少 node_modules\playwright-core，请先执行 npm ci（或去掉 -SkipNpmInstall）'
  }
  & npm ci --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }
}

Write-Host '[1/3] 准备内置运行环境 payload.zip ...'
$stage = Join-Path $root 'desktop\obj\payload-stage'
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path `
  (Join-Path $stage 'app\src'), `
  (Join-Path $stage 'app\public'), `
  (Join-Path $stage 'app\node_modules') | Out-Null

Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $stage 'node.exe')
Copy-Item -LiteralPath (Join-Path $root 'server.mjs'), (Join-Path $root 'package.json') `
  -Destination (Join-Path $stage 'app')
Copy-Item -Path (Join-Path $root 'src\*.mjs') -Destination (Join-Path $stage 'app\src')
Copy-Item -Path (Join-Path $root 'public\*') -Destination (Join-Path $stage 'app\public')
Copy-Item -LiteralPath (Join-Path $root 'node_modules\playwright-core') `
  -Destination (Join-Path $stage 'app\node_modules\playwright-core') -Recurse

$resDir = Join-Path $root 'desktop\Resources'
New-Item -ItemType Directory -Force -Path $resDir | Out-Null
$zip = Join-Path $resDir 'payload.zip'
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
Remove-Item -LiteralPath $stage -Recurse -Force
Write-Host ("      payload.zip: {0:N1} MB" -f ((Get-Item -LiteralPath $zip).Length / 1MB))

Write-Host '[2/3] dotnet publish 单文件 exe ...'
if (-not $OutputDir) { $OutputDir = Join-Path $root 'dist' }
$outFull = [IO.Path]::GetFullPath($OutputDir)
if (Test-Path -LiteralPath $outFull) { Remove-Item -LiteralPath $outFull -Recurse -Force }

$project = Join-Path $root 'desktop\MagpieCodexAutoLogin.csproj'
& dotnet publish $project -c Release -r win-x64 --self-contained true `
  -p:PublishSingleFile=true `
  -p:IncludeNativeLibrariesForSelfExtract=true `
  -p:EnableCompressionInSingleFile=true `
  -p:DebugType=None -p:DebugSymbols=false -p:PublishReadyToRun=false `
  -o $outFull
if ($LASTEXITCODE -ne 0) { throw 'dotnet publish 失败' }

Get-ChildItem -LiteralPath $outFull -Filter '*.xml' -File -ErrorAction SilentlyContinue | Remove-Item -Force
Get-ChildItem -LiteralPath $outFull -Filter '*.pdb' -File -ErrorAction SilentlyContinue | Remove-Item -Force

Write-Host '[3/3] 完成'
$exePath = Join-Path $outFull 'MagpieCodexAutoLogin.exe'
if (-not (Test-Path -LiteralPath $exePath)) { throw "未找到发布产物: $exePath" }
Write-Host ("输出: {0} ({1:N1} MB)" -f $exePath, ((Get-Item -LiteralPath $exePath).Length / 1MB))
