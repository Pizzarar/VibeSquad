# Runs with plain pwsh (no Pester required). Tests parsing, helpers, and end-to-end logic with fake git/godot.
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $PSScriptRoot
$launcherPath = Join-Path $scriptDir "play-local.ps1"
$gamesJsonPath = Join-Path $scriptDir "games.json"

$script:passed = 0
$script:failed = 0

function Run-Test {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
        $script:passed++
        Write-Host "PASS: $Name"
    } catch {
        $script:failed++
        Write-Host "FAIL: $Name -> $($_.Exception.Message)"
    }
}

function Assert-True {
    param([bool]$Cond, [string]$Msg = "Expected true")
    if (-not $Cond) { throw $Msg }
}

function Assert-Equal {
    param($Actual, $Expected, [string]$Msg = "")
    if ($Actual -ne $Expected) {
        $prefix = if ($Msg) { "$Msg : " } else { "" }
        throw "${prefix}Expected '$Expected' but got '$Actual'"
    }
}

function Assert-Throws {
    param([scriptblock]$Body, [string]$Contains = "")
    $threw = $false
    $msg = ""
    try {
        & $Body | Out-Null
    } catch {
        $threw = $true
        $msg = $_.Exception.Message
    }
    if (-not $threw) { throw "Expected exception containing '$Contains', but nothing threw." }
    if ($Contains -and ($msg -notlike "*$Contains*")) {
        throw "Expected exception containing '$Contains', got '$msg'."
    }
}

function New-TempDir {
    $base = if ($env:VS_TEST_TMPDIR) { $env:VS_TEST_TMPDIR } elseif ($env:TMPDIR) { $env:TMPDIR } else { [System.IO.Path]::GetTempPath() }
    $d = Join-Path $base ("vs-play-local-test-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $d -Force | Out-Null
    return $d
}

function Write-FakeExe {
    param([string]$Path, [string]$Body)
    if ($env:OS -eq "Windows_NT") {
        $cmdPath = "$Path.cmd"
        [System.IO.File]::WriteAllText($cmdPath, "@echo off`r`n$Body`r`n", (New-Object System.Text.UTF8Encoding($false)))
        return $cmdPath
    } else {
        [System.IO.File]::WriteAllText($Path, "#!/usr/bin/env bash`n$Body`n", (New-Object System.Text.UTF8Encoding($false)))
        & chmod +x $Path
        return $Path
    }
}

# 1. Syntax parse check
Run-Test "play-local.ps1 parses with zero errors" {
    $tokens = $null; $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($launcherPath, [ref]$tokens, [ref]$errors)
    Assert-Equal $errors.Count 0 ("Parse errors: " + (($errors | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) -join "; "))
}

# Dot-source helpers
. $launcherPath

# 2. games.json schema & EFI first entry
Run-Test "games.json loads with efi default and pinned 128-hex SHA-512" {
    $cfg = Load-GamesConfig -Path $gamesJsonPath
    Assert-Equal $cfg.defaultGame "efi"
    $entry = Resolve-GameEntry -Config $cfg -GameId ""
    Assert-Equal $entry.id "efi"
    Assert-Equal $entry.godotVersion "4.8-dev7"
    Assert-True ($entry.godotDownloadUrl.StartsWith("https://")) "Download URL must be https"
    Assert-True ($entry.godotSha512 -match '^[0-9a-f]{128}$') "SHA-512 must be 128 lowercase hex"
    Assert-Throws { Resolve-GameEntry -Config $cfg -GameId "no-such-game" } "not listed"
    Assert-Throws { Resolve-GameEntry -Config $cfg -GameId "../bad" } "Invalid game id"
}

# 3. Server URL validation
Run-Test "Normalize-ServerUrl allows https remote and http loopback only" {
    Assert-Equal (Normalize-ServerUrl "https://example.test:4180/") "https://example.test:4180"
    Assert-Equal (Normalize-ServerUrl "http://127.0.0.1:4180") "http://127.0.0.1:4180"
    Assert-Equal (Normalize-ServerUrl "http://localhost:4180/") "http://localhost:4180"
    Assert-Throws { Normalize-ServerUrl "http://example.test:4180" } "https://"
    Assert-Throws { Normalize-ServerUrl "https://user:pass@example.test:4180" } "userinfo"
    Assert-Throws { Normalize-ServerUrl "https://example.test:4180?x=1" } "query"
    Assert-Throws { Normalize-ServerUrl "https://example.test:99999" } "65535"
    Assert-Throws { Normalize-ServerUrl "" } "empty"
}

# 4. Ask-once local-settings.json persistence
Run-Test "Resolve-ServerUrl asks once, saves, and skips prompt next time" {
    $tmp = New-TempDir
    try {
        $sp = Join-Path $tmp "local-settings.json"
        $script:promptCount = 0
        $s1 = Load-LocalSettings -Path $sp
        $u1 = Resolve-ServerUrl -Settings $s1 -SettingsPath $sp -PromptFunc { $script:promptCount++; return "https://example.test:4180" }
        Assert-Equal $u1 "https://example.test:4180"
        Assert-Equal $script:promptCount 1
        Assert-True (Test-Path -LiteralPath $sp) "Settings file should be saved"

        $s2 = Load-LocalSettings -Path $sp
        $u2 = Resolve-ServerUrl -Settings $s2 -SettingsPath $sp -PromptFunc { $script:promptCount++; return "https://other.test:4180" }
        Assert-Equal $u2 "https://example.test:4180"
        Assert-Equal $script:promptCount 1
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 5. Branch name & window size validation
Run-Test "Test-BranchName and Test-WindowSize accept valid and reject dangerous values" {
    Assert-True (Test-BranchName "main")
    Assert-True (Test-BranchName "feat/playtest-1.2_a")
    Assert-True (-not (Test-BranchName "--upload-pack=evil"))
    Assert-True (-not (Test-BranchName "a..b"))
    Assert-True (-not (Test-BranchName "foo.lock"))
    Assert-True (-not (Test-BranchName "bad branch"))
    Assert-True (Test-WindowSize "1280x720")
    Assert-True (-not (Test-WindowSize "1280x720;calc"))
}

# 6. Godot version matching & discovery
Run-Test "Test-GodotVersionMatch matches hyphenated config to dot output" {
    Assert-True (Test-GodotVersionMatch "4.8.dev7.official.123456" "4.8-dev7")
    Assert-True (Test-GodotVersionMatch "4.8.dev7.mono.official.123456" "4.8-dev7")
    Assert-True (-not (Test-GodotVersionMatch "4.8.dev10.official.123456" "4.8-dev7"))
    Assert-True (-not (Test-GodotVersionMatch "4.7.2.stable.official.123456" "4.8-dev7"))
}

Run-Test "Find-MatchingGodot skips wrong version and finds matching engine" {
    $tmp = New-TempDir
    try {
        $dir = Join-Path $tmp "engines"
        $verDir = Join-Path $dir "4.8-dev7"
        New-Item -ItemType Directory -Path $verDir -Force | Out-Null
        $wrong = Join-Path $tmp "wrong.exe"
        $good = Join-Path $verDir "Godot_v4.8-dev7_win64.exe"
        [System.IO.File]::WriteAllText($wrong, "fake")
        [System.IO.File]::WriteAllText($good, "fake")
        $entry = [PSCustomObject]@{ godotVersion = "4.8-dev7"; godotExeCandidates = @("Godot_v4.8-dev7_win64.exe") }
        $settings = New-EmptySettings
        $found = Find-MatchingGodot -GameEntry $entry -Settings $settings -RootDir $tmp -ExplicitPath $wrong -VersionProbe {
            param($p)
            if ($p -eq $wrong) { return "4.7.2.stable.official.abc" }
            if ($p -eq $good) { return "4.8.dev7.official.xyz" }
            return ""
        }
        Assert-Equal $found $good
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 7. Portable Godot download: cancel, checksum mismatch cleanup, checksum match unpack
Run-Test "Install-PortableGodot requires key confirmation and deletes mismatched download" {
    $tmp = New-TempDir
    try {
        $fakeZipSrc = Join-Path $tmp "src"
        $fakeZip = Join-Path $tmp "fake.zip"
        New-Item -ItemType Directory -Path $fakeZipSrc -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $fakeZipSrc "Godot_v4.8-dev7_win64.exe"), "fake-godot-binary")
        $ProgressPreference = "SilentlyContinue"
        Compress-Archive -Path (Join-Path $fakeZipSrc "*") -DestinationPath $fakeZip -Force
        $goodHash = (Get-FileHash -LiteralPath $fakeZip -Algorithm SHA512).Hash.ToLowerInvariant()
        $badHash = "0" * 128

        $entryCancel = [PSCustomObject]@{
            godotVersion = "4.8-dev7"
            godotFlavor = "win64"
            godotZipFile = "Godot_v4.8-dev7_win64.exe.zip"
            godotDownloadUrl = "https://example.test/godot.zip"
            godotChecksumUrl = "https://example.test/SHA512-SUMS.txt"
            godotSha512 = $goodHash
            godotExeCandidates = @("Godot_v4.8-dev7_win64.exe")
        }
        $script:dlCalled = 0
        Assert-Throws {
            Install-PortableGodot -GameEntry $entryCancel -RootDir $tmp -ConfirmFunc { return $false } -DownloadFunc { param($u, $o) $script:dlCalled++ }
        } "Download cancelled"
        Assert-Equal $script:dlCalled 0 "Must not download without confirmation"

        $entryBad = $entryCancel.PSObject.Copy()
        $entryBad.godotSha512 = $badHash
        Assert-Throws {
            Install-PortableGodot -GameEntry $entryBad -RootDir $tmp -ConfirmFunc { return $true } -DownloadFunc { param($u, $o) Copy-Item -LiteralPath $fakeZip -Destination $o -Force }
        } "Checksum mismatch"
        $dlZip = Join-Path (Join-Path (Join-Path $tmp "engines") "_downloads") "Godot_v4.8-dev7_win64.exe.zip"
        Assert-True (-not (Test-Path -LiteralPath $dlZip)) "Mismatched zip must be deleted"
        Assert-True (-not (Test-Path -LiteralPath (Join-Path (Join-Path $tmp "engines") "4.8-dev7"))) "Must not unpack mismatched zip"

        $exe = Install-PortableGodot -GameEntry $entryCancel -RootDir $tmp -ConfirmFunc { return $true } -DownloadFunc { param($u, $o) Copy-Item -LiteralPath $fakeZip -Destination $o -Force }
        Assert-True (Test-Path -LiteralPath $exe) "Unpacked exe must exist"
        Assert-True (-not (Test-Path -LiteralPath $dlZip)) "Zip should be cleaned up after unpack"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 8. Git sync with real local bare repo (clone, update, dirty refusal, auth error formatting)
Run-Test "Format-GitErrorMessage explains auth and missing branch in one plain sentence" {
    $auth = Format-GitErrorMessage -RepoUrl "https://github.com/org/repo.git" -Branch "main" -Stderr "fatal: Authentication failed for 'https://github.com/org/repo.git'"
    Assert-True ($auth -like "*Sign in to GitHub*") "Got: $auth"
    $missing = Format-GitErrorMessage -RepoUrl "https://github.com/org/repo.git" -Branch "nope" -Stderr "fatal: couldn't find remote ref nope"
    Assert-True ($missing -like "*Branch 'nope' was not found*") "Got: $missing"
}

Run-Test "Sync-GameCheckout clones, updates, refuses dirty copy, and never touches sibling repo" {
    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCmd) { return }
    $git = $gitCmd.Source
    $tmp = New-TempDir
    try {
        $originBare = Join-Path $tmp "origin.git"
        $seedRepo = Join-Path $tmp "seed"
        $siblingRepo = Join-Path $tmp "owner-existing"
        $launcherRepo = Join-Path (Join-Path (Join-Path $tmp "games") "demo") "repo"

        $null = Invoke-GitCapture -GitExe $git -GitArgs @("init", "--bare", "-b", "main", $originBare)
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originBare, $seedRepo)
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.email", "test@example.test")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.name", "Test")
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "project.godot"), "config_version=5`n")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "init")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "-u", "origin", "main")

        # Separate owner repo that launcher must never touch
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originBare, $siblingRepo)
        [System.IO.File]::WriteAllText((Join-Path $siblingRepo "owner-work.txt"), "keep-me")

        # First clone
        $originUrl = "file://" + ($originBare.Replace("\", "/"))
        if ($originUrl -notmatch '^file:///') { $originUrl = "file:///" + ($originBare.Replace("\", "/").TrimStart("/")) }
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "project.godot")) "Launcher repo cloned"

        # New commit on origin; update fast-forwards launcher copy
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "update.txt"), "v2")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "v2")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "origin", "main")
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "update.txt")) "Launcher repo updated"

        # override.cfg + .git/info/exclude keeps git status clean
        Write-PlaytestOverride -RepoDir $launcherRepo -ServerUrl "https://example.test:4180" -TeamId "team-demo"
        $ov = Get-Content -LiteralPath (Join-Path $launcherRepo "override.cfg") -Raw
        Assert-True ($ov -like '*server_url="https://example.test:4180"*') "override.cfg missing server_url"
        Assert-True ($ov -like '*team_id="team-demo"*') "override.cfg missing team_id"
        $st = Invoke-GitCapture -GitExe $git -WorkingDirectory $launcherRepo -GitArgs @("status", "--porcelain")
        Assert-Equal $st.StdOut.Trim() "" "override.cfg should be excluded from git status"

        # Dirty launcher copy refuses update without resetting
        [System.IO.File]::WriteAllText((Join-Path $launcherRepo "dirty.txt"), "mine")
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo
        } "uncommitted changes"
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "dirty.txt")) "Must not delete dirty file"
        Remove-Item -LiteralPath (Join-Path $launcherRepo "dirty.txt") -Force

        # Second branch switch creates local tracking branch without touching origin/main
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("checkout", "-b", "feat/demo")
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "feat.txt"), "branch-v1")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "feat")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "-u", "origin", "feat/demo")
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "feat/demo" -RepoDir $launcherRepo
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "feat.txt")) "Switched to feat/demo"

        # Refuse overwriting unmanaged override.cfg
        $ovPath = Join-Path $launcherRepo "override.cfg"
        [System.IO.File]::WriteAllText($ovPath, "[display]`nwindow/size/mode=0`n")
        Assert-Throws {
            Write-PlaytestOverride -RepoDir $launcherRepo -ServerUrl "https://example.test:4180"
        } "not created by godot/play-local"

        # Owner sibling untouched
        Assert-True (Test-Path -LiteralPath (Join-Path $siblingRepo "owner-work.txt")) "Owner sibling untouched"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 9. End-to-end with fake godot (first-run import, skip import on second run, launch)
Run-Test "Invoke-GodotImportIfNeeded imports once and skips once uid_cache.bin exists" {
    $tmp = New-TempDir
    try {
        $repo = Join-Path $tmp "repo"
        $log = Join-Path $tmp "godot.log"
        New-Item -ItemType Directory -Path $repo -Force | Out-Null
        $body = "echo `"`$@`" >> `"$log`"`nif [ `"`$1`" = `"--version`" ]; then echo `"4.8.dev7.official.fake`"; exit 0; fi`nmkdir -p `"$repo/.godot`"`ntouch `"$repo/.godot/uid_cache.bin`"`nexit 0"
        $fakeGodot = Write-FakeExe -Path (Join-Path $tmp "fake-godot") -Body $body
        $ran1 = Invoke-GodotImportIfNeeded -GodotExe $fakeGodot -RepoDir $repo -TimeoutSec 30
        Assert-True $ran1 "First run must import"
        Assert-True (Test-Path -LiteralPath (Join-Path $repo ".godot/uid_cache.bin")) "uid_cache.bin created"
        $ran2 = Invoke-GodotImportIfNeeded -GodotExe $fakeGodot -RepoDir $repo -TimeoutSec 30
        Assert-True (-not $ran2) "Second run must skip import"
        $lines = @(Get-Content -LiteralPath $log)
        Assert-Equal $lines.Count 1 "Fake godot should only have run once for import"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host ""
Write-Host "TOTAL: passed=$script:passed failed=$script:failed"
if ($script:failed -gt 0) { exit 1 }
exit 0
