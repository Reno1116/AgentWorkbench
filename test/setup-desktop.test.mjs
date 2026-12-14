import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('Windows desktop setup checks and rechecks dependencies without real installs', {
  skip: process.platform !== 'win32',
}, () => {
  assert.match(readFileSync('Setup.ps1', 'utf8'), /& \(Join-Path \$root 'integrations\\Setup-Desktop.ps1'\)/);
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    $env:PROCESSOR_ARCHITEW6432 = ''
    function Find-Cmd { 'Invoke-FakeDotnet' }
    function Invoke-FakeDotnet($option) {
      $global:LASTEXITCODE = 0
      if ($option -eq '--list-sdks') { $state.sdk } else { $state.runtime }
    }
    function Get-ItemPropertyValue($LiteralPath, $Name, $ErrorAction) {
      if ($LiteralPath -like 'HKCU:*') { $state.web } else { '0.0.0.0' }
    }
    function Add-Report($level, $item, $detail) { $results.Add($level) }
    function Try-WingetInstall($id, $label) {
      $calls.Add($id)
      if ($install) {
        if ($id -eq 'Microsoft.DotNet.SDK.10') {
          $state.sdk = '10.0.100 [sdk]'
          $state.runtime = 'Microsoft.WindowsDesktop.App 10.0.1 [shared]'
        }
        if ($id -eq 'Microsoft.EdgeWebView2Runtime') { $state.web = '150.0.1.2' }
      }
      return $true
    }
    function Verify($expected, $packages) {
      $calls = New-Object 'System.Collections.Generic.List[string]'
      $results = New-Object 'System.Collections.Generic.List[string]'
      & .\integrations\Setup-Desktop.ps1
      if (($results -join ',') -ne $expected -or ($calls -join ',') -ne $packages) {
        throw "unexpected results $results and calls $calls"
      }
    }
    $state = @{sdk='9.0.100 [sdk]'; runtime='Microsoft.NETCore.App 10.0.1 [shared]'; web='0.0.0.0'}
    $CheckOnly = $true
    Verify 'fail,fail,fail' ''
    $CheckOnly = $false
    $SkipWinget = $true
    Verify 'fail,fail,fail' ''
    $SkipWinget = $false
    Verify 'fail,fail,fail' 'Microsoft.DotNet.SDK.10,Microsoft.DotNet.DesktopRuntime.10,Microsoft.EdgeWebView2Runtime'
    $install = $true
    Verify 'ok,ok,ok' 'Microsoft.DotNet.SDK.10,Microsoft.EdgeWebView2Runtime'
    $state.sdk = '11.0.101 [sdk]'
    Verify 'ok,ok,ok' ''
    $state.runtime = 'Microsoft.WindowsDesktop.App 11.0.1 [shared]'
    Verify 'ok,fail,ok' 'Microsoft.DotNet.DesktopRuntime.10'
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsHide: true });
});
