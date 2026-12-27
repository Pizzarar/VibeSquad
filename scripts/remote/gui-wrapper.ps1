# idea-1395 B4: one-shot GUI launch wrapper for `vs remote <host> --gui` (cli/remote-gui.mjs).
# Runs as a scheduled task created with `schtasks /create /it /rl LIMITED`, so it lives in the owner's logged-in
# desktop session at standard (not elevated) rights. It reads spec.json next to itself:
#   { "exe": "<program>", "args": "<already-quoted argument string>", "timeoutSec": N, "screenshotSec": N }
# and writes, in the same folder: pids.txt (tracked "pid,startTicksUtc" lines, for the forge-side cleanup), stdout.txt,
# stderr.txt, shot.png (optional) and, last, done.json { exitCode, timedOut, secs, shot, shotError, killed, error }.
# Nothing from the caller's environment is passed in: the spec holds only the program, its arguments and two times.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$dir = $PSScriptRoot
$done = Join-Path $dir 'done.json'
$pidsFile = Join-Path $dir 'pids.txt'
$res = [ordered]@{ exitCode = $null; timedOut = $false; secs = 0; shot = $null; shotError = $null; killed = 0; error = $null }
$sw = [Diagnostics.Stopwatch]::StartNew()
$tracked = @{}   # pid -> start ticks (UTC); a pid is only ours while its start time still matches (pid reuse)
$start = (Get-Date).ToUniversalTime().AddSeconds(-1)

function Save-Pids {
  $lines = @($tracked.GetEnumerator() | ForEach-Object { "$($_.Key),$($_.Value)" })
  Set-Content -LiteralPath $pidsFile -Value $lines -Encoding Ascii
}

function Test-Ours([int]$id) {
  $q = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $q) { return $false }
  try { return $q.StartTime.ToUniversalTime().Ticks -eq $tracked[$id] } catch { return $false }
}

# Adds processes started after launch that descend from a tracked pid, or that share the program's name in this session
# (a launcher such as the Windows 11 notepad.exe stub hands its window to a new process and exits).
function Update-Tracked([string]$name, [int]$sid) {
  try { $all = @(Get-CimInstance Win32_Process -Filter "SessionId=$sid" -ErrorAction Stop) } catch { return }
  $changed = $false
  do {
    $added = $false
    foreach ($w in $all) {
      $id = [int]$w.ProcessId
      if ($tracked.ContainsKey($id) -or -not $w.CreationDate) { continue }
      $born = $w.CreationDate.ToUniversalTime()
      if ($born -lt $start) { continue }
      $child = $tracked.ContainsKey([int]$w.ParentProcessId)
      $same = [IO.Path]::GetFileNameWithoutExtension([string]$w.Name) -ieq $name
      if ($child -or $same) {
        $q = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($q) { try { $tracked[$id] = $q.StartTime.ToUniversalTime().Ticks; $added = $true; $changed = $true } catch {} }
      }
    }
  } while ($added)
  if ($changed) { Save-Pids }
}

function Save-Shot([string]$png) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
    $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
}

try {
  $specJson = [System.IO.File]::ReadAllText((Join-Path $dir 'spec.json'), [System.Text.UTF8Encoding]::new($false)).TrimStart([char]0xFEFF)
  $spec = $specJson | ConvertFrom-Json
  $timeoutMs = [int]([double]$spec.timeoutSec * 1000)
  $shotMs = [int]([double]$spec.screenshotSec * 1000)
  if ($timeoutMs -le 0) { throw 'timeoutSec must be > 0' }
  $name = [IO.Path]::GetFileNameWithoutExtension([string]$spec.exe)
  $sid = (Get-Process -Id $PID).SessionId
  $sp = @{
    FilePath = [string]$spec.exe
    PassThru = $true
    RedirectStandardOutput = (Join-Path $dir 'stdout.txt')
    RedirectStandardError = (Join-Path $dir 'stderr.txt')
  }
  if ([string]$spec.args) { $sp.ArgumentList = [string]$spec.args }
  $p = Start-Process @sp
  $null = $p.Handle # keeps ExitCode readable after exit (Windows PowerShell 5.1)
  $tracked[$p.Id] = $p.StartTime.ToUniversalTime().Ticks
  Save-Pids
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    Update-Tracked $name $sid
    if ($shotMs -gt 0 -and -not $res.shot -and -not $res.shotError -and $sw.ElapsedMilliseconds -ge $shotMs) {
      try { Save-Shot (Join-Path $dir 'shot.png'); $res.shot = 'shot.png' } catch { $res.shotError = "$($_.Exception.Message)" }
    }
    $alive = @($tracked.Keys | Where-Object { Test-Ours $_ })
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  Update-Tracked $name $sid
  foreach ($id in @($tracked.Keys)) {
    if (Test-Ours $id) {
      $res.timedOut = $true
      & taskkill.exe /T /F /PID $id 2>&1 | Out-Null
      $res.killed++
    }
  }
  if ($shotMs -gt 0 -and -not $res.shot -and -not $res.shotError) { $res.shotError = 'program exited before the screenshot time' }
  if ($p.HasExited) { $res.exitCode = $p.ExitCode }
} catch {
  $res.error = "$($_.Exception.Message)"
} finally {
  $res.secs = [math]::Round($sw.Elapsed.TotalSeconds, 2)
  $tmp = "$done.tmp"
  ($res | ConvertTo-Json -Compress) | Set-Content -LiteralPath $tmp -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination $done -Force
}
