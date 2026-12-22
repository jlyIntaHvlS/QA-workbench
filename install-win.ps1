param([string]$Src = 'https://pin-beside-autumn-bureau.trycloudflare.com/pub')
# Shangbao Advisor - blank Windows machine one-command installer
# 两种用法：
#   A) 离线包（推荐）：把整个 pub 目录拷到新机器，直接右键「使用 PowerShell 运行」本脚本，
#      同目录下有 server.js 等文件就优先本地复制，完全不依赖隧道。
#   B) 在线分发：只拷本脚本，运行时从 -Src 指定的 cloudflared 隧道下载（隧道每次重启换址，
#      部署前需先起本地隧道并同步 $Src）。
# Self-elevate to Administrator (needed for firewall + SYSTEM scheduled task)
$id=[Security.Principal.WindowsIdentity]::GetCurrent()
$pr=New-Object Security.Principal.WindowsPrincipal($id)
if(-not $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){
  Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$PSCommandPath`"","-Src","`"$Src`""
  exit
}
$ErrorActionPreference='Stop'
$Here = Split-Path -Parent $PSCommandPath
$dir='C:\shangbao'
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
New-Item -ItemType Directory -Force -Path "$dir\node" | Out-Null

# 1) app files (local copy first, tunnel download as fallback)
$appFiles = 'server.js','index.html','extract_text.py','workbench.json','product-links.json','wiki.json','kb.json','embeddings.json'
foreach($f in $appFiles){
  $local = Join-Path $Here $f
  if(Test-Path $local){
    Copy-Item $local "$dir\$f" -Force
    Write-Output "OK $f (local)"
  } else {
    Invoke-WebRequest -UseBasicParsing -Uri "$Src/$f" -OutFile "$dir\$f" -TimeoutSec 900
    Write-Output "OK $f (download)"
  }
}

# 2) portable node (npmmirror CDN, no install into system)
if(-not (Test-Path "$dir\node\node.exe")){
  $nz="$dir\node\node.zip"
  $localZip = Join-Path $Here 'node.zip'
  if(Test-Path $localZip){ Copy-Item $localZip $nz -Force }
  else { Invoke-WebRequest -UseBasicParsing -Uri 'https://cdn.npmmirror.com/binaries/node/v22.22.2/node-v22.22.2-win-x64.zip' -OutFile $nz -TimeoutSec 1800 }
  Expand-Archive -Path $nz -DestinationPath "$dir\node\unz" -Force
  $exe = Get-ChildItem "$dir\node\unz" -Recurse -Filter node.exe | Select-Object -First 1 -ExpandProperty FullName
  Copy-Item $exe "$dir\node\node.exe" -Force
  Remove-Item "$dir\node\unz" -Recurse -Force
  Remove-Item $nz -Force
  Write-Output 'OK node'
}

# 2.5) Python for PDF/Word text extraction (optional, best effort)
$pyCmd = 'python'
if($env:PYTHON_BIN -and (Test-Path $env:PYTHON_BIN)){
  $pyCmd = $env:PYTHON_BIN
} else {
  $pyExe = $null
  try { $pyExe = (Get-Command python -ErrorAction Stop).Source } catch {}
  if(-not $pyExe){
    foreach($c in @('C:\Python313\python.exe','C:\Python312\python.exe','C:\Python311\python.exe',"$env:LOCALAPPDATA\Programs\Python\Python312\python.exe")){
      if($c -and (Test-Path $c)){ $pyExe=$c; break }
    }
  }
  if($pyExe){
    try {
      & $pyExe -m venv "$dir\venv" 2>$null | Out-Null
      if(Test-Path "$dir\venv\Scripts\python.exe"){
        & "$dir\venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q pypdf pymupdf 2>$null | Out-Null
        $pyCmd = "$dir\venv\Scripts\python.exe"
        Write-Output 'OK python venv (pypdf + pymupdf)'
      }
    } catch { Write-Output 'WARN python PDF deps unavailable; TXT/MD/DOCX still OK' }
  } else { Write-Output 'WARN python not found; PDF upload unavailable, TXT/MD/DOCX still OK' }
}

# 3) firewall rule for port 80
netsh advfirewall firewall delete rule name="ShangbaoAdvisor" 2>$null | Out-Null
netsh advfirewall firewall add rule name="ShangbaoAdvisor" dir=in action=allow protocol=TCP localport=80 | Out-Null
Write-Output 'OK firewall'

# 4) auto-start scheduled task (SYSTEM, at boot) + start now
Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
schtasks /Delete /TN ShangbaoAdvisor /F 2>$null | Out-Null
schtasks /Create /TN ShangbaoAdvisor /TR "cmd /c cd /d C:\shangbao && set PORT=80 && set `"PYTHON_BIN=$pyCmd`" && C:\shangbao\node\node.exe C:\shangbao\server.js >> C:\shangbao\app.log 2>&1" /SC ONSTART /RU SYSTEM /RL HIGHEST /F | Out-Null
schtasks /Run /TN ShangbaoAdvisor | Out-Null
Start-Sleep -Seconds 10

# 5) health check
try { $h=(Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:80/api/health' -TimeoutSec 20).Content } catch { $h="ERR $($_.Exception.Message)" }
Write-Output "INSTALL_DONE $h"
Write-Output "TIP: open cloud security group inbound TCP 80 if not reachable from outside."
