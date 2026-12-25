# Starts the gateway without a console window. The logon shortcut that
# `hfut-ai4s autostart on` creates runs this script. ASCII only: Windows
# PowerShell reads scripts without a BOM in the system code page.
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Entry,
  [Parameter(Mandatory = $true)][string]$Node
)
$ErrorActionPreference = 'Stop'
Start-Process -FilePath $Node -ArgumentList ('"' + $Entry + '"') -WorkingDirectory $Root -WindowStyle Hidden
