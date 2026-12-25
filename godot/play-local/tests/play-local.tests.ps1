# Runs with plain pwsh or Windows PowerShell 5.1 (no Pester required).
# Tests parsing, helpers, and end-to-end logic with fake git/godot.
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $PSScriptRoot
$launcherPath = Join-Path $scriptDir "play-local.ps1"
$cmdPath = Join-Path $scriptDir "play-local.cmd"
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
    param([string]$Path, [string]$Body, [string]$WinBody = "")
    if ($env:OS -eq "Windows_NT") {
        $outPath = if ($Path -match '\.cmd$') { $Path } else { "$Path.cmd" }
        $b = if ($WinBody) { $WinBody } else { $Body }
        [System.IO.File]::WriteAllText($outPath, "@echo off`r`n$b`r`n", (New-Object System.Text.UTF8Encoding($false)))
        return $outPath
    } else {
        [System.IO.File]::WriteAllText($Path, "#!/usr/bin/env bash`n$Body`n", (New-Object System.Text.UTF8Encoding($false)))
        & chmod +x $Path
        return $Path
    }
}

function New-FileUrl {
    param([string]$Path)
    $u = "file://" + ($Path.Replace("\", "/"))
    if ($u -notmatch '^file:///') {
        $u = "file:///" + ($Path.Replace("\", "/").TrimStart("/"))
    }
    return $u
}

function New-TestJunctionOrSymlink {
    param([string]$LinkPath, [string]$TargetPath)
    if ($env:OS -eq "Windows_NT") {
        $null = & cmd.exe /c "mklink /J `"$LinkPath`" `"$TargetPath`"" 2>&1
        if ($LASTEXITCODE -ne 0) { throw "Failed to create junction $LinkPath -> $TargetPath" }
    } else {
        $null = & ln -s "$TargetPath" "$LinkPath"
        if ($LASTEXITCODE -ne 0) { throw "Failed to create symlink $LinkPath -> $TargetPath" }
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

# 2. games.json schema & EFI first entry (M1)
Run-Test "games.json loads with efi-playtest-refresh defaultBranch, minPlaytestVersion, and pinned SHA-512" {
    $cfg = Load-GamesConfig -Path $gamesJsonPath
    Assert-Equal $cfg.defaultGame "efi"
    $entry = Resolve-GameEntry -Config $cfg -GameId ""
    Assert-Equal $entry.id "efi"
    Assert-Equal $entry.repoUrl ""
    Assert-Equal $entry.defaultBranch "efi-playtest-refresh"
    Assert-Equal $entry.minPlaytestVersion "0.1.0"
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

# 4b. Repo URL validation and resolution (gameRepos.<id>, existing clone origin, ask-once)
Run-Test "Assert-SafeRepoUrl allows https, git@, and file:// and rejects unsafe URLs" {
    Assert-Equal (Assert-SafeRepoUrl "  https://github.com/org/repo.git  ") "https://github.com/org/repo.git"
    Assert-Equal (Assert-SafeRepoUrl "git@github.com:org/repo.git") "git@github.com:org/repo.git"
    Assert-Equal (Assert-SafeRepoUrl "file:///path/to/origin.git") "file:///path/to/origin.git"
    Assert-Throws { Assert-SafeRepoUrl "" } "empty"
    Assert-Throws { Assert-SafeRepoUrl "http://github.com/org/repo.git" } "expected https://"
    Assert-Throws { Assert-SafeRepoUrl "ssh://git@github.com/org/repo.git" } "expected https://"
    Assert-Throws { Assert-SafeRepoUrl "https://user:pass@github.com/org/repo.git" } "userinfo"
    Assert-Throws { Assert-SafeRepoUrl "https://github.com/org/repo.git?x=1" } "query"
    Assert-Throws { Assert-SafeRepoUrl "https://github.com/org/repo.git#main" } "fragment"
    Assert-Throws { Assert-SafeRepoUrl "https://github.com/org/my repo.git" } "spaces"
    Assert-Throws { Assert-SafeRepoUrl "https://github.com:99999/org/repo.git" } "65535"
    Assert-Throws { Assert-SafeRepoUrl "https://github.com" } "must look like"
    Assert-Throws { Assert-SafeRepoUrl "git@github.com:org/my repo.git" } "spaces"
    Assert-Throws { Assert-SafeRepoUrl "https://github.com/org/repo.git`nInjected" } "control characters"
}

Run-Test "Resolve-GameRepoUrl prompts once, validates, saves gameRepos.<id>, and skips prompt next time" {
    $tmp = New-TempDir
    try {
        $sp = Join-Path $tmp "local-settings.json"
        $entry = [PSCustomObject]@{ id = "efi"; name = "Escape From Idle"; repoUrl = ""; godotVersion = "4.8-dev7" }
        $s1 = Load-LocalSettings -Path $sp

        # Invalid URL throws without saving
        Assert-Throws {
            Resolve-GameRepoUrl -GameId "efi" -GameName "EFI" -GameEntry $entry -Settings $s1 -SettingsPath $sp -PromptFunc { return "http://insecure.test/repo.git" }
        } "expected https://"
        Assert-True (-not (Test-Path -LiteralPath $sp)) "Invalid repo URL must not be saved"

        # Valid URL asks once, saves, and persists across reload
        $script:repoPromptCount = 0
        $r1 = Resolve-GameRepoUrl -GameId "efi" -GameName "EFI" -GameEntry $entry -Settings $s1 -SettingsPath $sp -PromptFunc { $script:repoPromptCount++; return "https://example.test/org/game.git" }
        Assert-Equal $r1 "https://example.test/org/game.git"
        Assert-Equal $script:repoPromptCount 1
        Assert-True (Test-Path -LiteralPath $sp) "Settings file should be saved"

        $s2 = Load-LocalSettings -Path $sp
        Assert-Equal $s2.gameRepos.efi "https://example.test/org/game.git"
        $r2 = Resolve-GameRepoUrl -GameId "efi" -GameName "EFI" -GameEntry $entry -Settings $s2 -SettingsPath $sp -PromptFunc { $script:repoPromptCount++; return "https://other.test/org/game.git" }
        Assert-Equal $r2 "https://example.test/org/game.git"
        Assert-Equal $script:repoPromptCount 1

        # Saved gameRepos.<id> overrides games.json repoUrl
        $entryWithUrl = [PSCustomObject]@{ id = "efi"; name = "EFI"; repoUrl = "https://config.test/org/game.git"; godotVersion = "4.8-dev7" }
        $r3 = Resolve-GameRepoUrl -GameId "efi" -GameName "EFI" -GameEntry $entryWithUrl -Settings $s2 -SettingsPath $sp -PromptFunc { $script:repoPromptCount++; return "https://other.test/org/game.git" }
        Assert-Equal $r3 "https://example.test/org/game.git"
        Assert-Equal $script:repoPromptCount 1

        # Unsafe saved gameRepos.<id> is rejected
        $sBad = Load-LocalSettings -Path $sp
        Set-ObjProp -Obj $sBad.gameRepos -Name "efi" -Value "https://user:pass@example.test/org/game.git"
        Assert-Throws {
            Resolve-GameRepoUrl -GameId "efi" -GameName "EFI" -GameEntry $entry -Settings $sBad -SettingsPath $sp
        } "userinfo"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Run-Test "Resolve-GameRepoUrl stops with plain message when missing and empty or non-interactive" {
    $tmp = New-TempDir
    try {
        $sp = Join-Path $tmp "local-settings.json"
        $entry = [PSCustomObject]@{ id = "efi"; name = "Escape From Idle"; repoUrl = ""; godotVersion = "4.8-dev7" }
        $s1 = Load-LocalSettings -Path $sp

        $emptyMsg = ""
        try {
            Resolve-GameRepoUrl -GameId "efi" -GameName "Escape From Idle" -GameEntry $entry -Settings $s1 -SettingsPath $sp -PromptFunc { return "   " } | Out-Null
        } catch {
            $emptyMsg = $_.Exception.Message
        }
        Assert-True ($emptyMsg -like "*gameRepos.efi*") "Empty answer must name gameRepos.efi, got: $emptyMsg"
        Assert-True ($emptyMsg -like "*$sp*") "Empty answer must name settings file, got: $emptyMsg"
        Assert-True ($emptyMsg -like "*https://github.com/your-name/your-game.git*") "Empty answer must include example URL, got: $emptyMsg"
        Assert-True (-not (Test-Path -LiteralPath $sp)) "Empty answer must not save settings"

        $nonIntMsg = ""
        try {
            Resolve-GameRepoUrl -GameId "efi" -GameName "Escape From Idle" -GameEntry $entry -Settings $s1 -SettingsPath $sp -PromptFunc {
                throw (New-Object System.Management.Automation.PSInvalidOperationException("PowerShell is in NonInteractive mode."))
            } | Out-Null
        } catch {
            $nonIntMsg = $_.Exception.Message
        }
        Assert-Equal $nonIntMsg $emptyMsg "Non-interactive prompt must stop with the same plain message"

        # End-to-end launcher invocation with -NonInteractive and missing gameRepos.efi
        $cfgPath = Join-Path $tmp "games.json"
        [System.IO.File]::WriteAllText($cfgPath, '{"defaultGame":"efi","games":{"efi":{"id":"efi","name":"EFI Test","repoUrl":"","defaultBranch":"main","godotVersion":"4.8-dev7"}}}')
        [System.IO.File]::WriteAllText($sp, '{"serverUrl":"https://example.test:4180"}')
        $psExe = if ($env:OS -eq "Windows_NT") { (Get-Command powershell.exe -ErrorAction SilentlyContinue).Source } else { (Get-Command pwsh).Source }
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $psExe
        $psi.Arguments = "-NoProfile -NonInteractive -File `"$launcherPath`" -RootDir `"$tmp`" -ConfigPath `"$cfgPath`" -SettingsPath `"$sp`" -NoPause -SkipLaunch"
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $proc = [System.Diagnostics.Process]::Start($psi)
        $out = $proc.StandardOutput.ReadToEnd()
        $err = $proc.StandardError.ReadToEnd()
        $proc.WaitForExit()
        Assert-Equal $proc.ExitCode 1 "Missing address should exit 1"
        $combined = "$out`n$err"
        Assert-True ($combined -like "*gameRepos.efi*") "Expected gameRepos.efi in output: $combined"
        Assert-True ($combined -like "*$sp*") "Expected settings path in output: $combined"
        Assert-True ($combined -like "*https://github.com/your-name/your-game.git*") "Expected example URL in output: $combined"
        Assert-True ($combined -notlike "*NonInteractive mode*") "Must not leak PowerShell NonInteractive error: $combined"
        Assert-True ($combined -notlike "*PSInvalidOperationException*") "Must not leak PowerShell exception type: $combined"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Run-Test "Resolve-GameRepoUrl migrates origin from existing launcher clone without prompting or re-cloning" {
    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCmd) { return }
    $git = $gitCmd.Source
    $tmp = New-TempDir
    try {
        $originBare = Join-Path $tmp "origin.git"
        $seedRepo = Join-Path $tmp "seed"
        $logDir = Join-Path $tmp "logs"
        $launcherRepo = Join-Path (Join-Path (Join-Path $tmp "games") "efi") "repo"
        $sp = Join-Path $tmp "local-settings.json"

        $null = Invoke-GitCapture -GitExe $git -GitArgs @("init", "--bare", "-b", "main", $originBare)
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originBare, $seedRepo)
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.email", "test@example.test")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.name", "Test")
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "project.godot"), "config_version=5`n")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "init")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "-u", "origin", "main")
        $originUrl = New-FileUrl -Path $originBare

        # Existing launcher clone from before gameRepos existed
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        $sentinelPath = Join-Path (Join-Path $launcherRepo ".git") "keep-existing-clone"
        [System.IO.File]::WriteAllText($sentinelPath, "ok")

        $entry = [PSCustomObject]@{ id = "efi"; name = "EFI"; repoUrl = ""; godotVersion = "4.8-dev7" }
        $settings = Load-LocalSettings -Path $sp
        $script:clonePromptCount = 0
        $resolved = Resolve-GameRepoUrl -GameId "efi" -GameName "EFI" -GameEntry $entry -Settings $settings -SettingsPath $sp -RepoDir $launcherRepo -GitExe $git -PromptFunc {
            $script:clonePromptCount++
            return "https://should-not-be-called.test/repo.git"
        }
        Assert-Equal $resolved $originUrl
        Assert-Equal $script:clonePromptCount 0 "Existing launcher clone must not prompt"

        # Persisted to local-settings.json and Sync-GameCheckout updates in place without re-cloning
        $reloaded = Load-LocalSettings -Path $sp
        Assert-Equal $reloaded.gameRepos.efi $originUrl
        Sync-GameCheckout -GitExe $git -RepoUrl $resolved -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        Assert-True (Test-Path -LiteralPath $sentinelPath) "Existing clone must not be re-cloned"

        # Unmarked clone must NOT be trusted/saved
        $unmarkedRepo = Join-Path (Join-Path (Join-Path $tmp "games") "unmarked") "repo"
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originUrl, $unmarkedRepo)
        $spUnmarked = Join-Path $tmp "unmarked-settings.json"
        $sUnmarked = Load-LocalSettings -Path $spUnmarked
        $script:unmarkedPromptCount = 0
        $rUnmarked = Resolve-GameRepoUrl -GameId "unmarked" -GameEntry $entry -Settings $sUnmarked -SettingsPath $spUnmarked -RepoDir $unmarkedRepo -GitExe $git -PromptFunc {
            $script:unmarkedPromptCount++
            return "https://example.test/org/unmarked.git"
        }
        Assert-Equal $rUnmarked "https://example.test/org/unmarked.git"
        Assert-Equal $script:unmarkedPromptCount 1 "Unmarked clone origin must not be silently adopted"

        # Symlink/junction clone must NOT be trusted/saved
        $linkRepo = Join-Path (Join-Path (Join-Path $tmp "games") "linked") "repo"
        New-Item -ItemType Directory -Path (Split-Path -Parent $linkRepo) -Force | Out-Null
        New-TestJunctionOrSymlink -LinkPath $linkRepo -TargetPath $launcherRepo
        $spLink = Join-Path $tmp "link-settings.json"
        $sLink = Load-LocalSettings -Path $spLink
        $script:linkPromptCount = 0
        $rLink = Resolve-GameRepoUrl -GameId "linked" -GameEntry $entry -Settings $sLink -SettingsPath $spLink -RepoDir $linkRepo -GitExe $git -PromptFunc {
            $script:linkPromptCount++
            return "https://example.test/org/linked.git"
        }
        Assert-Equal $rLink "https://example.test/org/linked.git"
        Assert-Equal $script:linkPromptCount 1 "Symlink/junction clone origin must not be silently adopted"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 5. Branch name & window size validation
Run-Test "Test-BranchName and Test-WindowSize accept valid and reject dangerous values" {
    Assert-True (Test-BranchName "main")
    Assert-True (Test-BranchName "efi-playtest-refresh")
    Assert-True (Test-BranchName "feat/playtest-1.2_a")
    Assert-True (-not (Test-BranchName "--upload-pack=evil"))
    Assert-True (-not (Test-BranchName "a..b"))
    Assert-True (-not (Test-BranchName "foo.lock"))
    Assert-True (-not (Test-BranchName "bad branch"))
    Assert-True (Test-WindowSize "1280x720")
    Assert-True (-not (Test-WindowSize "1280x720;calc"))
}

# 6. Godot version matching, console probe (M2), and engines\ recognition (M2)
Run-Test "Test-GodotVersionMatch matches hyphenated config to dot output" {
    Assert-True (Test-GodotVersionMatch "4.8.dev7.official.123456" "4.8-dev7")
    Assert-True (Test-GodotVersionMatch "4.8.dev7.mono.official.123456" "4.8-dev7")
    Assert-True (-not (Test-GodotVersionMatch "4.8.dev10.official.123456" "4.8-dev7"))
    Assert-True (-not (Test-GodotVersionMatch "4.7.2.stable.official.123456" "4.8-dev7"))
    Assert-True (-not (Test-GodotVersionMatch "" "4.8-dev7"))
}

Run-Test "Resolve-GodotConsoleExe and Get-GodotVersionOutput probe console exe beside GUI exe" {
    $tmp = New-TempDir
    try {
        $guiExe = Join-Path $tmp "Godot_v4.8-dev7_win64.exe"
        $consoleExe = Join-Path $tmp "Godot_v4.8-dev7_win64_console.exe"
        [System.IO.File]::WriteAllText($guiExe, "not-a-real-gui-exe")
        [System.IO.File]::WriteAllText($consoleExe, "fake-console")
        Assert-Equal (Resolve-GodotConsoleExe -GuiExePath $guiExe) $consoleExe
        Assert-Equal (Resolve-GodotConsoleExe -GuiExePath $consoleExe) $consoleExe

        # Fake console script checks that Get-GodotVersionOutput prefers console exe over GUI exe.
        $probeDir = Join-Path $tmp "probe"
        New-Item -ItemType Directory -Path $probeDir -Force | Out-Null
        if ($env:OS -eq "Windows_NT") {
            # On Windows use a .cmd helper to verify Get-GodotVersionOutput runs it cleanly.
            $fakeConsole = Write-FakeExe -Path (Join-Path $probeDir "fake_godot") -WinBody 'if "%1"=="--version" (echo 4.8.dev7.official.test& exit /b 0) else (exit /b 1)'
            $verOut = Get-GodotVersionOutput -ExePath $fakeConsole
            Assert-Equal $verOut "4.8.dev7.official.test"
        } else {
            # On Unix test both Resolve-GodotConsoleExe and Process-based probe.
            $fakeProbe = Write-FakeExe -Path (Join-Path $probeDir "fake_godot") -Body 'if [ "$1" = "--version" ]; then echo "4.8.dev7.official.test"; exit 0; fi; exit 1'
            $verOut = Get-GodotVersionOutput -ExePath $fakeProbe
            Assert-Equal $verOut "4.8.dev7.official.test"
        }
        # Confirm source calls Resolve-GodotConsoleExe inside Get-GodotVersionOutput
        $fnText = (Get-Command Get-GodotVersionOutput).ScriptBlock.ToString()
        Assert-True ($fnText -like "*Resolve-GodotConsoleExe*") "Get-GodotVersionOutput must call Resolve-GodotConsoleExe"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Run-Test "Find-MatchingGodot recognises engine already in engines\ (standard or nested/custom name) without prompting" {
    $tmp = New-TempDir
    try {
        $verDir = Join-Path (Join-Path $tmp "engines") "4.8-dev7"
        $nestedDir = Join-Path $verDir "custom-extract"
        New-Item -ItemType Directory -Path $nestedDir -Force | Out-Null
        $wrong = Join-Path $tmp "wrong.exe"
        $nested = Join-Path $nestedDir "Godot_v4.8-dev7_custom.exe"
        $nestedConsole = Join-Path $nestedDir "Godot_v4.8-dev7_custom_console.exe"
        [System.IO.File]::WriteAllText($wrong, "fake")
        [System.IO.File]::WriteAllText($nested, "fake")
        [System.IO.File]::WriteAllText($nestedConsole, "fake")
        $entry = [PSCustomObject]@{ godotVersion = "4.8-dev7"; godotExeCandidates = @("Godot_v4.8-dev7_win64.exe") }
        $settings = New-EmptySettings
        $script:extAsked = 0
        $found = Find-MatchingGodot -GameEntry $entry -Settings $settings -RootDir $tmp -ExplicitPath $wrong -VersionProbe {
            param($p)
            if ($p -eq $wrong) { return "4.7.2.stable.official.abc" }
            if ($p -eq $nested) { return "4.8.dev7.official.xyz" }
            return ""
        } -ConfirmExternalFunc { param($p, $v) $script:extAsked++; return $true }
        Assert-Equal $found $nested
        Assert-Equal $script:extAsked 0 "Engine inside engines\ must never prompt"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 7. External Godot ask-once & remember answer (L4)
Run-Test "Find-MatchingGodot asks once for Godot outside engines\ and remembers yes and no" {
    $tmp = New-TempDir
    try {
        $extDir = Join-Path $tmp "external"
        New-Item -ItemType Directory -Path $extDir -Force | Out-Null
        $ext1 = Join-Path $extDir "Godot_v4.8-dev7_win64.exe"
        [System.IO.File]::WriteAllText($ext1, "fake")
        $sp = Join-Path $tmp "local-settings.json"
        $entry = [PSCustomObject]@{ godotVersion = "4.8-dev7"; godotExeCandidates = @("Godot_v4.8-dev7_win64.exe") }

        # Case A: user declines -> remembered, returns "", does not ask again
        $sDeny = Load-LocalSettings -Path $sp
        $script:asked = 0
        $r1 = Find-MatchingGodot -GameEntry $entry -Settings $sDeny -RootDir $tmp -ExtraSearchDirs @($extDir) -SettingsPath $sp -VersionProbe {
            param($p) if ($p -eq $ext1) { return "4.8.dev7.official.ext" } return ""
        } -ConfirmExternalFunc { param($p, $v) $script:asked++; return $false }
        Assert-Equal $r1 ""
        Assert-Equal $script:asked 1 "Should ask once for external Godot"

        $sDeny2 = Load-LocalSettings -Path $sp
        $r2 = Find-MatchingGodot -GameEntry $entry -Settings $sDeny2 -RootDir $tmp -ExtraSearchDirs @($extDir) -SettingsPath $sp -VersionProbe {
            param($p) if ($p -eq $ext1) { return "4.8.dev7.official.ext" } return ""
        } -ConfirmExternalFunc { param($p, $v) $script:asked++; return $true }
        Assert-Equal $r2 "" "Declined external Godot must stay skipped"
        Assert-Equal $script:asked 1 "Must remember decline and not re-prompt"

        # Case B: fresh settings, user accepts -> remembered, returns path, does not ask again
        Remove-Item -LiteralPath $sp -Force
        $sAllow = Load-LocalSettings -Path $sp
        $script:asked = 0
        $r3 = Find-MatchingGodot -GameEntry $entry -Settings $sAllow -RootDir $tmp -ExtraSearchDirs @($extDir) -SettingsPath $sp -VersionProbe {
            param($p) if ($p -eq $ext1) { return "4.8.dev7.official.ext" } return ""
        } -ConfirmExternalFunc { param($p, $v) $script:asked++; return $true }
        Assert-Equal $r3 $ext1
        Assert-Equal $script:asked 1

        $sAllow2 = Load-LocalSettings -Path $sp
        $r4 = Find-MatchingGodot -GameEntry $entry -Settings $sAllow2 -RootDir $tmp -ExtraSearchDirs @($extDir) -SettingsPath $sp -VersionProbe {
            param($p) if ($p -eq $ext1) { return "4.8.dev7.official.ext" } return ""
        } -ConfirmExternalFunc { param($p, $v) $script:asked++; return $false }
        Assert-Equal $r4 $ext1 "Accepted external Godot must be reused"
        Assert-Equal $script:asked 1 "Must remember approval and not re-prompt"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 8. Quiet download silences ProgressPreference and formats size (M3)
Run-Test "Invoke-QuietDownload silences ProgressPreference, restores it, and formats byte sizes" {
    Assert-Equal (Format-ByteSize -Bytes 512) "512 B"
    Assert-Equal (Format-ByteSize -Bytes 2048) "2.0 KB"
    Assert-Equal (Format-ByteSize -Bytes (5 * 1024 * 1024)) "5.0 MB"
    $oldPref = $ProgressPreference
    $ProgressPreference = "Continue"
    $script:seenPref = ""
    try {
        Invoke-QuietDownload -Url "https://example.test/file.zip" -OutFile "unused" -Label "Godot test" -SizeBytes (62 * 1024 * 1024) -RequestFunc {
            param($u, $o)
            $script:seenPref = $ProgressPreference
        }
        Assert-Equal $script:seenPref "SilentlyContinue" "Download must silence progress bar"
        Assert-Equal $ProgressPreference "Continue" "ProgressPreference must be restored after download"
    } finally {
        $ProgressPreference = $oldPref
    }
}

# 9. Portable Godot download: cancel is OperationCanceledException (L3), mismatch cleanup, valid unpack
Run-Test "Install-PortableGodot cancels cleanly, deletes mismatched download, and unpacks valid zip" {
    $tmp = New-TempDir
    try {
        $fakeZipSrc = Join-Path $tmp "src"
        $fakeZip = Join-Path $tmp "fake.zip"
        New-Item -ItemType Directory -Path $fakeZipSrc -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $fakeZipSrc "Godot_v4.8-dev7_win64.exe"), "fake-godot-binary")
        $oldPref = $ProgressPreference
        $ProgressPreference = "SilentlyContinue"
        try {
            Compress-Archive -Path (Join-Path $fakeZipSrc "*") -DestinationPath $fakeZip -Force
        } finally {
            $ProgressPreference = $oldPref
        }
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
        $cancelEx = $null
        try {
            Install-PortableGodot -GameEntry $entryCancel -RootDir $tmp -ConfirmFunc { return $false } -DownloadFunc { param($u, $o) $script:dlCalled++ } | Out-Null
        } catch {
            $cancelEx = $_.Exception
        }
        Assert-True ($null -ne $cancelEx) "Declined download must throw OperationCanceledException"
        Assert-True ($cancelEx -is [System.OperationCanceledException]) "Expected OperationCanceledException, got $($cancelEx.GetType().FullName)"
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

# 10. L3: Single pause check (play-local.cmd has no second pause after calling ps1)
Run-Test "play-local.cmd does not pause a second time after play-local.ps1 exits" {
    $cmdText = Get-Content -LiteralPath $cmdPath -Raw
    $afterPsCall = $cmdText.Substring($cmdText.IndexOf('set "EXIT_CODE='))
    Assert-True ($afterPsCall -notmatch '(?mi)^\s*pause\b') "play-local.cmd must not run a second pause after play-local.ps1"
    $psText = Get-Content -LiteralPath $launcherPath -Raw
    Assert-True ($psText -match 'OperationCanceledException[\s\S]{0,300}exit 0') "Declined download must exit 0 cleanly"
}

# 11. M1: addons/vs_playtest/plugin.cfg presence and version checks
Run-Test "Assert-PlaytestAddonReady validates presence, prints version, and rejects older versions" {
    $tmp = New-TempDir
    try {
        # Missing plugin.cfg
        Assert-Throws {
            Assert-PlaytestAddonReady -RepoDir $tmp -Branch "main" -ExpectedVersion "0.1.0" -DefaultBranch "efi-playtest-refresh"
        } "missing addons/vs_playtest/plugin.cfg"

        $addonDir = Join-Path (Join-Path $tmp "addons") "vs_playtest"
        New-Item -ItemType Directory -Path $addonDir -Force | Out-Null
        $cfgFile = Join-Path $addonDir "plugin.cfg"

        # Missing version field
        [System.IO.File]::WriteAllText($cfgFile, "[plugin]`nname=`"VS Playtest`"`n")
        Assert-Throws {
            Assert-PlaytestAddonReady -RepoDir $tmp -Branch "main" -ExpectedVersion "0.1.0"
        } "no version number"

        # Older version
        [System.IO.File]::WriteAllText($cfgFile, "[plugin]`nname=`"VS Playtest`"`nversion=`"0.0.9`"`n")
        Assert-Throws {
            Assert-PlaytestAddonReady -RepoDir $tmp -Branch "efi-playtest-refresh" -ExpectedVersion "0.1.0"
        } "older than the expected v0.1.0"

        # Exact version
        [System.IO.File]::WriteAllText($cfgFile, "[plugin]`nname=`"VS Playtest`"`nversion=`"0.1.0`"`n")
        $v1 = Assert-PlaytestAddonReady -RepoDir $tmp -Branch "efi-playtest-refresh" -ExpectedVersion "0.1.0"
        Assert-Equal $v1 "0.1.0"

        # Newer version
        [System.IO.File]::WriteAllText($cfgFile, "[plugin]`nname=`"VS Playtest`"`nversion=`"0.2.0`"`n")
        $v2 = Assert-PlaytestAddonReady -RepoDir $tmp -Branch "efi-playtest-refresh" -ExpectedVersion "0.1.0"
        Assert-Equal $v2 "0.2.0"

        # SemVer prerelease comparison
        Assert-Equal (Compare-PlaytestVersion -Actual "0.1.0-beta1" -Expected "0.1.0") -1
        Assert-Equal (Compare-PlaytestVersion -Actual "0.1.0" -Expected "0.1.0-beta1") 1
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 12. M4 + L2: Invoke-GitCapture longpaths, GIT_TERMINAL_PROMPT=0, deadlock-free large I/O, progress stream
Run-Test "Invoke-GitCapture passes core.longpaths, sets GIT_TERMINAL_PROMPT=0, avoids deadlock, and streams progress" {
    $tmp = New-TempDir
    try {
        # Check environment & args via fake executable
        $shBody = 'echo "TERM_PROMPT=$GIT_TERMINAL_PROMPT GCM=$GCM_INTERACTIVE ARGS=$*"'
        $winBody = 'echo TERM_PROMPT=%GIT_TERMINAL_PROMPT% GCM=%GCM_INTERACTIVE% ARGS=%*'
        $fakeEnv = Write-FakeExe -Path (Join-Path $tmp "fake-git-env") -Body $shBody -WinBody $winBody
        $resEnv = Invoke-GitCapture -GitExe $fakeEnv -GitArgs @("status")
        Assert-Equal $resEnv.ExitCode 0
        Assert-True ($resEnv.StdOut -like "*TERM_PROMPT=0*") "GIT_TERMINAL_PROMPT must be 0: $($resEnv.StdOut)"
        Assert-True ($resEnv.StdOut -like "*core.longpaths=true*") "core.longpaths=true must be passed: $($resEnv.StdOut)"
        Assert-True ($resEnv.StdOut -notlike "*GCM=never*") "Must not disable Git Credential Manager"

        # Deadlock test: emit >120KB to stdout AND >120KB to stderr concurrently
        $psExe = if ($env:OS -eq "Windows_NT") { (Get-Command powershell.exe -ErrorAction SilentlyContinue).Source } else { (Get-Command pwsh).Source }
        $spamScript = Join-Path $tmp "spam.ps1"
        [System.IO.File]::WriteAllText($spamScript, @'
$chunk = "O" * 1024
$echunk = "E" * 1024
for ($i = 0; $i -lt 120; $i++) {
    [Console]::Out.WriteLine($chunk)
    [Console]::Error.WriteLine($echunk)
}
[Console]::Error.Write("Receiving objects: 100% (10/10), done.`r`n")
'@)
        $resSpam = Invoke-GitCapture -GitExe $psExe -NoLongPaths -GitArgs @("-NoProfile", "-File", $spamScript)
        Assert-Equal $resSpam.ExitCode 0
        Assert-True ($resSpam.StdOut.Length -ge 120000) "Stdout truncated: $($resSpam.StdOut.Length)"
        Assert-True ($resSpam.StdErr.Length -ge 120000) "Stderr truncated: $($resSpam.StdErr.Length)"

        $progressLines = New-Object System.Collections.Generic.List[string]
        $resStream = Invoke-GitCapture -GitExe $psExe -NoLongPaths -StreamProgress -ProgressWriter { param($l) [void]$progressLines.Add($l) } -GitArgs @("-NoProfile", "-File", $spamScript)
        Assert-Equal $resStream.ExitCode 0
        Assert-True ($resStream.StdOut.Length -ge 120000) "Streamed stdout truncated"
        Assert-True ($progressLines.Count -gt 0) "ProgressWriter should receive progress lines"
        Assert-True (($progressLines -join "`n") -like "*Receiving objects: 100%*") "Expected final progress line"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 13. Git error formatting, marker, origin match, junction refusal, .uid/.import allowance, error log (M4, L5)
Run-Test "Format-GitErrorMessage explains auth, access, and missing branch in one plain sentence" {
    $auth = Format-GitErrorMessage -RepoUrl "https://github.com/org/repo.git" -Branch "main" -Stderr "fatal: Authentication failed for 'https://github.com/org/repo.git'"
    Assert-True ($auth -like "*Sign in to GitHub*") "Got: $auth"
    Assert-True ($auth -like "*account has access*") "Got: $auth"
    $missing = Format-GitErrorMessage -RepoUrl "https://github.com/org/repo.git" -Branch "nope" -Stderr "fatal: couldn't find remote ref nope"
    Assert-True ($missing -like "*Branch 'nope' was not found*") "Got: $missing"

    $syncFn = (Get-Command Sync-GameCheckout).ScriptBlock.ToString()
    Assert-True ($syncFn -like "*Write-GitSignInHint*") "Sync-GameCheckout must print sign-in hint before clone/fetch"
    $hintFn = (Get-Command Write-GitSignInHint).ScriptBlock.ToString()
    Assert-True ($hintFn -like "*behind this window*") "Sign-in hint must warn window may appear behind console"
}

Run-Test "Get-BlockingDirtyEntries allows untracked .uid/.import and blocks real edits" {
    Assert-Equal @(Get-BlockingDirtyEntries -PorcelainZ "").Count 0
    $z = ("?? icon.svg.import", "?? scripts/main.gd.uid", "?? newdir/a.import") -join [char]0
    $z += [char]0
    Assert-Equal @(Get-BlockingDirtyEntries -PorcelainZ $z).Count 0

    $zMixed = ("?? ok.uid", " M tracked.import", "?? notes.txt", "A  staged.uid", "?? foo.import.bak", "R  new.txt", "old.txt") -join [char]0
    $zMixed += [char]0
    $blocked = @(Get-BlockingDirtyEntries -PorcelainZ $zMixed)
    Assert-Equal $blocked.Count 5 "Expected 5 blocking entries, got: $($blocked -join '; ')"
}

Run-Test "Sync-GameCheckout relaunches cleanly on unchanged clone and after remote moves" {
    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCmd) { return }
    $git = $gitCmd.Source
    $tmp = New-TempDir
    try {
        $originBare = Join-Path $tmp "origin.git"
        $seedRepo = Join-Path $tmp "seed"
        $logDir = Join-Path $tmp "logs"
        $launcherRepo = Join-Path (Join-Path (Join-Path $tmp "games") "clean") "repo"

        $null = Invoke-GitCapture -GitExe $git -GitArgs @("init", "--bare", "-b", "main", $originBare)
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originBare, $seedRepo)
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.email", "test@example.test")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.name", "Test")
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "project.godot"), "config_version=5`n")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "v1")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "-u", "origin", "main")
        $originUrl = New-FileUrl -Path $originBare

        # 1. First launch clones the repo
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        $sentinelPath = Join-Path (Join-Path $launcherRepo ".git") "same-clone"
        [System.IO.File]::WriteAllText($sentinelPath, "ok")
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "project.godot")) "First launch cloned repo"

        # Verify git status --porcelain -uall -z is genuinely empty
        $st = Invoke-GitCapture -GitExe $git -WorkingDirectory $launcherRepo -GitArgs @("status", "--porcelain", "-uall", "-z")
        Assert-Equal $st.StdOut "" "Fresh clone status must be empty"

        # 2. Second launch on unchanged clean clone succeeds without re-cloning
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        Assert-True (Test-Path -LiteralPath $sentinelPath) "Second launch must reuse existing clone"

        # 3. Third launch after remote moves fast-forwards cleanly
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "moved.txt"), "v2")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "v2")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "origin", "main")

        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "moved.txt")) "Third launch must pull remote update"
        Assert-True (Test-Path -LiteralPath $sentinelPath) "Third launch must reuse existing clone"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Run-Test "Sync-GameCheckout writes marker, checks origin, refuses junctions/unmarked folders, allows .uid/.import, logs errors" {
    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCmd) { return }
    $git = $gitCmd.Source
    $tmp = New-TempDir
    try {
        $originBare = Join-Path $tmp "origin.git"
        $otherBare = Join-Path $tmp "other.git"
        $seedRepo = Join-Path $tmp "seed"
        $siblingRepo = Join-Path $tmp "owner-existing"
        $logDir = Join-Path $tmp "logs"
        $launcherRepo = Join-Path (Join-Path (Join-Path $tmp "games") "demo") "repo"

        $null = Invoke-GitCapture -GitExe $git -GitArgs @("init", "--bare", "-b", "main", $originBare)
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("init", "--bare", "-b", "main", $otherBare)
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

        $originUrl = New-FileUrl -Path $originBare
        $otherUrl = New-FileUrl -Path $otherBare

        # Missing branch logs full error file and reports its path (M4)
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "does-not-exist" -RepoDir $launcherRepo -LogDir $logDir
        } "Full error log:"
        $logs = @(Get-ChildItem -LiteralPath $logDir -Filter "git-error-*.log" -File)
        Assert-True ($logs.Count -ge 1) "Expected a git error log file in $logDir"

        # First clone writes marker (L5)
        $cloneProgress = New-Object System.Collections.Generic.List[string]
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir -ProgressWriter { param($l) [void]$cloneProgress.Add($l) }
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "project.godot")) "Launcher repo cloned"
        Assert-True (Test-LauncherRepoMarker -RepoDir $launcherRepo) "Marker must be written on clone"

        # Untracked .uid and .import files (incl. in new dir) must NOT block later updates (L5)
        [System.IO.File]::WriteAllText((Join-Path $launcherRepo "icon.svg.import"), "[remap]`n")
        $genDir = Join-Path $launcherRepo "generated"
        New-Item -ItemType Directory -Path $genDir -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $genDir "foo.gd.uid"), "uid://abc`n")

        [System.IO.File]::WriteAllText((Join-Path $seedRepo "update.txt"), "v2")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "v2")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "origin", "main")
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "update.txt")) "Launcher repo updated despite .uid/.import files"

        # Mismatched origin must be refused (L5)
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $otherUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        } "origin"

        # Unmarked clone must be refused (L5)
        $unmarkedDir = Join-Path (Join-Path (Join-Path $tmp "games") "unmarked") "repo"
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originUrl, $unmarkedDir)
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $unmarkedDir -LogDir $logDir
        } "missing marker"

        # Junction/symlink at repo path must be refused (L5)
        $linkRepo = Join-Path (Join-Path (Join-Path $tmp "games") "linked") "repo"
        New-Item -ItemType Directory -Path (Split-Path -Parent $linkRepo) -Force | Out-Null
        New-TestJunctionOrSymlink -LinkPath $linkRepo -TargetPath $siblingRepo
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $linkRepo -LogDir $logDir
        } "junction or symlink"

        # override.cfg + .git/info/exclude keeps git status clean (blocking check stays 0)
        Write-PlaytestOverride -RepoDir $launcherRepo -ServerUrl "https://example.test:4180" -TeamId "team-demo"
        $ov = Get-Content -LiteralPath (Join-Path $launcherRepo "override.cfg") -Raw
        Assert-True ($ov -like '*server_url="https://example.test:4180"*') "override.cfg missing server_url"
        Assert-True ($ov -like '*team_id="team-demo"*') "override.cfg missing team_id"
        $st = Invoke-GitCapture -GitExe $git -WorkingDirectory $launcherRepo -GitArgs @("status", "--porcelain", "-uall", "-z")
        Assert-Equal @(Get-BlockingDirtyEntries -PorcelainZ $st.StdOut).Count 0 "override.cfg + .uid/.import must not block"

        # Real dirty file refuses update without resetting (L5)
        [System.IO.File]::WriteAllText((Join-Path $launcherRepo "dirty.txt"), "mine")
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        } "uncommitted changes"
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "dirty.txt")) "Must not delete dirty file"
        Remove-Item -LiteralPath (Join-Path $launcherRepo "dirty.txt") -Force

        # Second branch switch creates local tracking branch without touching origin/main
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("checkout", "-b", "feat/demo")
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "feat.txt"), "branch-v1")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "feat")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "-u", "origin", "feat/demo")
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "feat/demo" -RepoDir $launcherRepo -LogDir $logDir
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

# 14. L1: Process Handle / ExitCode handling with fake godot (import marker, commit change, crash log, running check)
Run-Test "Invoke-GodotImportIfNeeded uses its own marker, ignores stale uid_cache.bin, and re-imports on commit change" {
    $tmp = New-TempDir
    try {
        $repo = Join-Path $tmp "repo"
        $log = Join-Path $tmp "godot.log"
        New-Item -ItemType Directory -Path $repo -Force | Out-Null
        $shBody = "echo `"`$@`" >> `"$log`"`nif [ `"`$1`" = `"--version`" ]; then echo `"4.8.dev7.official.fake`"; exit 0; fi`nmkdir -p `"$repo/.godot`"`ntouch `"$repo/.godot/uid_cache.bin`"`nexit 0"
        $winBody = "echo %* >> `"$log`"`nif `"%1`"==`"--version`" (echo 4.8.dev7.official.fake& exit /b 0)`nmkdir `"$repo\.godot`" 2>nul`necho. > `"$repo\.godot\uid_cache.bin`"`nexit /b 0"
        $fakeGodot = Write-FakeExe -Path (Join-Path $tmp "fake-godot") -Body $shBody -WinBody $winBody

        # Stale uid_cache.bin from a killed import must NOT skip import when marker is missing
        $godotDir = Join-Path $repo ".godot"
        New-Item -ItemType Directory -Path $godotDir -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $godotDir "uid_cache.bin"), "partial")

        $ran1 = Invoke-GodotImportIfNeeded -GodotExe $fakeGodot -RepoDir $repo -CommitSha "aaa111" -TimeoutSec 30
        Assert-True $ran1 "Import must run even if uid_cache.bin exists without marker"
        $markerPath = Get-ImportMarkerPath -RepoDir $repo
        Assert-True (Test-Path -LiteralPath $markerPath) "Import marker created after success"
        Assert-Equal (Read-ImportMarkerCommit -RepoDir $repo) "aaa111" "Marker records commit SHA"

        $ran2 = Invoke-GodotImportIfNeeded -GodotExe $fakeGodot -RepoDir $repo -CommitSha "aaa111" -TimeoutSec 30
        Assert-True (-not $ran2) "Second run at same commit must skip import"

        $ran3 = Invoke-GodotImportIfNeeded -GodotExe $fakeGodot -RepoDir $repo -CommitSha "bbb222" -TimeoutSec 30
        Assert-True $ran3 "Changed commit must trigger re-import"
        Assert-Equal (Read-ImportMarkerCommit -RepoDir $repo) "bbb222" "Marker updated to new commit"

        $lines = @(Get-Content -LiteralPath $log)
        Assert-Equal $lines.Count 2 "Fake godot should run twice (initial + changed commit)"

        # Failed import removes old marker and does not write a new one
        $fakeFail = Write-FakeExe -Path (Join-Path $tmp "fake-fail") -Body "exit 7" -WinBody "exit /b 7"
        Assert-Throws {
            Invoke-GodotImportIfNeeded -GodotExe $fakeFail -RepoDir $repo -CommitSha "ccc333" -TimeoutSec 30
        } "exit code 7"
        Assert-True (-not (Test-Path -LiteralPath $markerPath)) "Failed import must leave no valid marker"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Run-Test "Sync-GameCheckout clones into temp sibling, cleans only proven leftovers, and never strands half-clone" {
    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCmd) { return }
    $git = $gitCmd.Source
    $tmp = New-TempDir
    try {
        $originBare = Join-Path $tmp "origin.git"
        $seedRepo = Join-Path $tmp "seed"
        $logDir = Join-Path $tmp "logs"
        $gameParent = Join-Path (Join-Path $tmp "games") "demo"
        $launcherRepo = Join-Path $gameParent "repo"

        $null = Invoke-GitCapture -GitExe $git -GitArgs @("init", "--bare", "-b", "main", $originBare)
        $null = Invoke-GitCapture -GitExe $git -GitArgs @("clone", $originBare, $seedRepo)
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.email", "test@example.test")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("config", "user.name", "Test")
        [System.IO.File]::WriteAllText((Join-Path $seedRepo "project.godot"), "config_version=5`n")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("add", ".")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("commit", "-m", "init")
        $null = Invoke-GitCapture -GitExe $git -WorkingDirectory $seedRepo -GitArgs @("push", "-u", "origin", "main")
        $originUrl = New-FileUrl -Path $originBare

        New-Item -ItemType Directory -Path $gameParent -Force | Out-Null

        # Proven leftover temp clone (with marker) should be cleaned up
        $ownedLeftover = Join-Path $gameParent "repo.tmp.deadbeef1234"
        New-Item -ItemType Directory -Path $ownedLeftover -Force | Out-Null
        Write-TempCloneMarker -StagingDir $ownedLeftover -RepoUrl $originUrl
        [System.IO.File]::WriteAllText((Join-Path $ownedLeftover "partial.txt"), "interrupted")

        # Unproven folder matching name pattern (no marker) must NOT be deleted
        $foreignTemp = Join-Path $gameParent "repo.tmp.keepme"
        New-Item -ItemType Directory -Path $foreignTemp -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $foreignTemp "mine.txt"), "user-data")

        # Symlink/junction matching name pattern (even pointing to a dir with marker) must NOT be deleted
        $targetWithMarker = Join-Path $tmp "target-with-marker"
        New-Item -ItemType Directory -Path $targetWithMarker -Force | Out-Null
        Write-TempCloneMarker -StagingDir $targetWithMarker -RepoUrl $originUrl
        [System.IO.File]::WriteAllText((Join-Path $targetWithMarker "keep.txt"), "target")
        $linkTemp = Join-Path $gameParent "repo.tmp.linked"
        New-TestJunctionOrSymlink -LinkPath $linkTemp -TargetPath $targetWithMarker

        # Failed clone cleans up its own staging dir and leaves $launcherRepo absent
        Assert-Throws {
            Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "no-such-branch" -RepoDir $launcherRepo -LogDir $logDir
        } "Full error log:"
        Assert-True (-not (Test-Path -LiteralPath $launcherRepo)) "Failed clone must not leave half-cloned repo dir"
        Assert-True (-not (Test-Path -LiteralPath $ownedLeftover)) "Proven leftover temp clone must be cleaned up"
        Assert-True (Test-Path -LiteralPath (Join-Path $foreignTemp "mine.txt")) "Unmarked folder must not be deleted"
        Assert-True (Test-Path -LiteralPath $linkTemp) "Symlink/junction leftover must not be deleted"
        Assert-True (Test-Path -LiteralPath (Join-Path $targetWithMarker "keep.txt")) "Symlink target must not be touched"

        # Succeeding clone right after failed clone must work cleanly (no 'missing marker' refusal)
        Sync-GameCheckout -GitExe $git -RepoUrl $originUrl -Branch "main" -RepoDir $launcherRepo -LogDir $logDir
        Assert-True (Test-Path -LiteralPath (Join-Path $launcherRepo "project.godot")) "Clone succeeded after prior failure"
        Assert-True (Test-LauncherRepoMarker -RepoDir $launcherRepo) "Repo marker written"
        $remainingOwned = @(Get-ChildItem -LiteralPath $gameParent -Directory -Filter "repo.tmp.*" | Where-Object { Test-TempCloneMarker -StagingDir $_.FullName })
        Assert-Equal $remainingOwned.Count 0 "No owned temp dirs left after successful clone"
        Assert-True (Test-Path -LiteralPath (Join-Path $foreignTemp "mine.txt")) "Unmarked folder still intact"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Run-Test "Running game check detects matching repo before touching checkout; normal close has no error and crash logs path" {
    $tmp = New-TempDir
    try {
        $repo = Join-Path (Join-Path (Join-Path $tmp "games") "efi") "repo"
        $otherRepo = Join-Path (Join-Path (Join-Path $tmp "games") "efi") "repo2"
        $logDir = Join-Path $tmp "logs"
        New-Item -ItemType Directory -Path $repo -Force | Out-Null
        $pidFile = Get-GamePidFilePath -RepoDir $repo

        # Command-line matcher: exact match with quotes/slashes, rejects prefix match repo2
        Assert-True (Test-CommandLineTargetsRepo -CommandLine "Godot.exe --path `"$repo`" --windowed" -RepoDir $repo) "Quoted path should match"
        Assert-True (Test-CommandLineTargetsRepo -CommandLine "Godot.exe --path $repo/ --windowed" -RepoDir $repo) "Trailing slash should match"
        Assert-True (-not (Test-CommandLineTargetsRepo -CommandLine "Godot.exe --path `"$otherRepo`" --windowed" -RepoDir $repo)) "Prefix repo2 must not match repo"

        # ProcessListProvider detects matching repo and ignores non-matching repo
        $hit = Get-RunningGameProcess -RepoDir $repo -PidFile $pidFile -ProcessListProvider {
            return @(
                [PSCustomObject]@{ ProcessId = 999001; Name = "Godot.exe"; CommandLine = "Godot.exe --path `"$otherRepo`" --windowed" },
                [PSCustomObject]@{ ProcessId = 999002; Name = "Godot.exe"; CommandLine = "Godot.exe --path `"$repo`" --windowed" }
            )
        }
        Assert-True ($null -ne $hit) "Expected matching running process"
        Assert-Equal $hit.Id 999002

        # PID file detects live process and removes stale PID file
        [System.IO.File]::WriteAllText($pidFile, '{"pid":888888,"processName":"Godot","startTimeTicks":0}')
        $liveHit = Get-RunningGameProcess -RepoDir $repo -PidFile $pidFile -ProcessListProvider { @() } -ProcessByIdProvider {
            param($id) if ($id -eq 888888) { return [PSCustomObject]@{ Id = 888888; ProcessName = "Godot" } } return $null
        }
        Assert-True ($null -ne $liveHit) "Live PID file should be detected"
        Assert-Equal $liveHit.Id 888888

        $staleHit = Get-RunningGameProcess -RepoDir $repo -PidFile $pidFile -ProcessListProvider { @() } -ProcessByIdProvider { return $null }
        Assert-True ($null -eq $staleHit) "Stale PID file should return null"
        Assert-True (-not (Test-Path -LiteralPath $pidFile)) "Stale PID file should be removed"

        # Invoke-PlayLocal exits cleanly with OperationCanceledException BEFORE touching checkout
        $cfgPath = Join-Path $tmp "games.json"
        $settingsPath = Join-Path $tmp "local-settings.json"
        [System.IO.File]::WriteAllText($cfgPath, '{"defaultGame":"efi","games":{"efi":{"id":"efi","name":"EFI Test","repoUrl":"https://invalid.test/repo.git","defaultBranch":"main","godotVersion":"4.8-dev7"}}}')
        [System.IO.File]::WriteAllText($settingsPath, '{"serverUrl":"https://invalid.test:4180"}')
        $psExe = if ($env:OS -eq "Windows_NT") { (Get-Command powershell.exe -ErrorAction SilentlyContinue).Source } else { (Get-Command pwsh).Source }
        $holder = Start-Process -FilePath $psExe -ArgumentList "-NoProfile", "-Command", "Start-Sleep -Seconds 30" -PassThru
        try {
            $startTicks = [long]0
            try { $startTicks = $holder.StartTime.ToUniversalTime().Ticks } catch { }
            $meta = [PSCustomObject]@{ pid = $holder.Id; repoDir = $repo; processName = [string]$holder.ProcessName; startTimeTicks = $startTicks } | ConvertTo-Json -Compress
            [System.IO.File]::WriteAllText($pidFile, $meta)
            $canceled = $null
            try {
                Invoke-PlayLocal -RootDir $tmp -ConfigPath $cfgPath -SettingsPath $settingsPath -ServerUrl "https://invalid.test:4180" -NoPause -SkipLaunch
            } catch {
                $canceled = $_.Exception
            }
            Assert-True ($null -ne $canceled) "Already-running check must stop before checkout"
            Assert-True ($canceled -is [System.OperationCanceledException]) "Expected clean OperationCanceledException, got $($canceled.GetType().FullName): $($canceled.Message)"
            Assert-True ($canceled.Message -like "*already running*") "Expected plain 'already running' message, got: $($canceled.Message)"
            Assert-True (-not (Test-Path -LiteralPath (Join-Path $repo ".git"))) "Must not touch or clone checkout while game is running"
        } finally {
            if ($null -ne $holder -and -not $holder.HasExited) {
                Stop-Process -Id $holder.Id -Force -ErrorAction SilentlyContinue
            }
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }

        # Start-GodotGameWindow: exit 0 succeeds cleanly and cleans up PID file; non-zero throws one line with log path
        $fakeOk = Write-FakeExe -Path (Join-Path $tmp "fake-ok") -Body "exit 0" -WinBody "exit /b 0"
        $fakeFail = Write-FakeExe -Path (Join-Path $tmp "fake-fail") -Body "exit 7" -WinBody "exit /b 7"
        Start-GodotGameWindow -GodotExe $fakeOk -RepoDir $repo -WindowSize "1280x720" -LogDir $logDir -PidFile $pidFile
        Assert-True (-not (Test-Path -LiteralPath $pidFile)) "PID file removed after normal exit"

        $crashMsg = ""
        try {
            Start-GodotGameWindow -GodotExe $fakeFail -RepoDir $repo -WindowSize "1280x720" -LogDir $logDir -PidFile $pidFile
        } catch {
            $crashMsg = $_.Exception.Message
        }
        Assert-True ($crashMsg -like "*code 7*") "Expected exit code 7 in crash message, got: $crashMsg"
        Assert-True ($crashMsg -like "*Log:*") "Expected log path in crash message, got: $crashMsg"
        Assert-True ($crashMsg -notmatch "`n") "Crash message must be one plain line"
        $logPathMatch = ($crashMsg -replace '^.*Log:\s*', '').Trim()
        Assert-True (Test-Path -LiteralPath $logPathMatch -PathType Leaf) "Crash log path must exist on disk: $logPathMatch"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host ""
Write-Host "TOTAL: passed=$script:passed failed=$script:failed"
if ($script:failed -gt 0) { exit 1 }
exit 0
