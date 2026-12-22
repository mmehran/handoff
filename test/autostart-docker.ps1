# "stop", "restart" and "uninstall" in scripts\autostart.ps1 end what Handoff started, but not Docker
# Desktop. Uses stand-ins, its own task name and a copy of the script in a temp folder: autostart.ps1
# finds Handoff by its folder, so run from here it would stop a real Handoff in this folder.
$ErrorActionPreference = 'Stop'
$task = 'HandoffDockerTest'
$root = Join-Path ([IO.Path]::GetTempPath()) "handoff-autostart-$PID"
New-Item -ItemType Directory "$root\src", "$root\scripts", "$root\bin" | Out-Null
$script = "$root\scripts\autostart.ps1"
Copy-Item (Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\autostart.ps1') $script
$node = (Get-Command node).Source
foreach ($n in 'Docker Desktop', 'cloudflared', 'claude') { Copy-Item $node "$root\bin\$n.exe" }
Set-Content "$root\package.json" '{"type":"module"}'
# a stand-in Handoff: starts Docker Desktop the way src\repair.js does; each stand-in has a child of its own
Set-Content "$root\src\index.js" @'
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const bin = new URL('../bin/', import.meta.url), pids = new URL('../pids.txt', import.meta.url);
const child = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'ignore', windowsHide: true }); require('fs').appendFileSync(process.env.PIDS, [process.env.WHO, process.pid, c.pid].join() + '\\n'); setInterval(() => {}, 1e3)";
fs.writeFileSync(pids, '');
for (const who of ['Docker Desktop', 'cloudflared', 'claude']) {
  spawn(process.platform === 'win32' ? decodeURIComponent(new URL(who + '.exe', bin).pathname.slice(1)) : who, ['-e', child], {
    detached: who === 'Docker Desktop', stdio: 'ignore', windowsHide: true, env: { ...process.env, WHO: who, PIDS: decodeURIComponent(pids.pathname.slice(1)) }
  }).unref();
}
setInterval(() => {}, 1e3);
'@
$docker = @() # every Docker stand-in started so far
$other = @()

function Run($action) { & powershell -NoProfile -ExecutionPolicy Bypass -File $script $action -TaskName $task; if ($LASTEXITCODE) { throw "autostart.ps1 $action failed" } }
function Alive($ids) { @($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }) }
function Started {
  for ($i = 0; $i -lt 30; $i++) {
    $lines = @(Get-Content "$root\pids.txt" -ErrorAction SilentlyContinue)
    if ($lines.Count -eq 3) {
      foreach ($l in $lines) { $who, $a, $b = $l -split ','; if ($who -eq 'Docker Desktop') { $script:docker += $a, $b } else { $script:other += $a, $b } }
      if ((Alive $script:other).Count -ne 4) { throw 'FAIL: the stand-ins are not running' }
      return
    }
    Start-Sleep 1
  }
  throw 'FAIL: the stand-in Handoff did not start'
}
function Check($what, $gone) {
  Start-Sleep 1
  $left = Alive $gone
  if ($left.Count) { throw "FAIL: $what left cloudflared/claude running ($left)" }
  if ((Alive $docker).Count -ne $docker.Count) { throw "FAIL: $what ended Docker Desktop" }
  "OK: ${what}: cloudflared and claude ended, Docker Desktop still running"
}

try {
  Run install
  Run start; Started
  Run stop; Check 'stop' $other
  Remove-Item "$root\pids.txt"
  $other = @(); Run start; Started
  $before = $other
  Remove-Item "$root\pids.txt"
  Run restart; Check 'restart' $before
  $other = @(); Started
  Run uninstall; Check 'uninstall' $other
} finally {
  try { Run uninstall } catch { "$_" }
  Alive ($docker + $other) | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
  Start-Sleep 1
  Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
}
