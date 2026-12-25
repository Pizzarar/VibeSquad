<#
.SYNOPSIS
    Starts a game locally in Godot and connects its vs_playtest addon to a VibeSquad server.
.DESCRIPTION
    Per-game config lives in games.json; owner-specific settings (VibeSquad address, optional
    saved Godot path, branch overrides) live in local-settings.json (gitignored, asked once).
    Keeps its own portable Godot download under engines\ and its own separate game clone under
    games\<id>\repo so it never modifies any existing copy on this PC.
    Compatible with Windows PowerShell 5.1 and PowerShell 7+.
#>
[CmdletBinding()]
param(
    [string]$Game = "",
    [string]$Branch = "",
    [string]$ServerUrl = "",
    [string]$GodotPath = "",
    [string]$RootDir = "",
    [string]$ConfigPath = "",
    [string]$SettingsPath = "",
    [int]$ImportTimeoutSec = 600,
    [switch]$NoPause,
    [switch]$SkipLaunch
)

$ErrorActionPreference = "Stop"

# ---------------------------------------------------------------------------
# Pure helpers (safe to dot-source for unit tests; Windows PowerShell 5.1+)
# ---------------------------------------------------------------------------

function Get-ObjProp {
    param(
        [Parameter(Mandatory = $false)]$Obj,
        [Parameter(Mandatory = $true)][string]$Name,
        $Default = $null
    )
    if ($null -eq $Obj) { return $Default }
    if ($Obj -is [System.Collections.IDictionary]) {
        if ($Obj.Contains($Name)) { return $Obj[$Name] }
        return $Default
    }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -ne $prop) { return $prop.Value }
    return $Default
}

function Set-ObjProp {
    param(
        [Parameter(Mandatory = $true)]$Obj,
        [Parameter(Mandatory = $true)][string]$Name,
        $Value
    )
    if ($Obj -is [System.Collections.IDictionary]) {
        $Obj[$Name] = $Value
        return
    }
    if ($null -ne $Obj.PSObject.Properties[$Name]) {
        $Obj.$Name = $Value
    } else {
        $Obj | Add-Member -MemberType NoteProperty -Name $Name -Value $Value
    }
}

function New-EmptySettings {
    return [PSCustomObject]@{
        serverUrl    = ""
        godotPaths   = [PSCustomObject]@{}
        gameBranches = [PSCustomObject]@{}
        teamIds      = [PSCustomObject]@{}
    }
}

function Read-JsonFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Label
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Label not found: $Path"
    }
    $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($raw)) {
        throw "$Label is empty: $Path"
    }
    try {
        return ($raw | ConvertFrom-Json)
    } catch {
        throw "$Label is not valid JSON ($Path). Fix or delete it and try again. Details: $($_.Exception.Message)"
    }
}

function Load-GamesConfig {
    param([Parameter(Mandatory = $true)][string]$Path)
    $cfg = Read-JsonFile -Path $Path -Label "Game config"
    $games = Get-ObjProp -Obj $cfg -Name "games"
    if ($null -eq $games) {
        throw "Game config is missing a 'games' section: $Path"
    }
    return $cfg
}

function Resolve-GameEntry {
    param(
        [Parameter(Mandatory = $true)]$Config,
        [string]$GameId = ""
    )
    $id = $GameId.Trim()
    if ([string]::IsNullOrEmpty($id)) {
        $id = [string](Get-ObjProp -Obj $Config -Name "defaultGame" -Default "")
        $id = $id.Trim()
    }
    if ([string]::IsNullOrEmpty($id)) {
        throw "No game specified and games.json has no defaultGame."
    }
    if ($id -notmatch '^[a-z0-9][a-z0-9_-]{0,63}$') {
        throw "Invalid game id '$id'. Use only lowercase letters, digits, '-' or '_'."
    }
    $games = Get-ObjProp -Obj $Config -Name "games"
    $entry = Get-ObjProp -Obj $games -Name $id
    if ($null -eq $entry) {
        throw "Game '$id' is not listed in games.json."
    }
    $repoUrl = [string](Get-ObjProp -Obj $entry -Name "repoUrl" -Default "")
    $godotVer = [string](Get-ObjProp -Obj $entry -Name "godotVersion" -Default "")
    if ([string]::IsNullOrWhiteSpace($repoUrl)) {
        throw "Game '$id' is missing 'repoUrl' in games.json."
    }
    if ([string]::IsNullOrWhiteSpace($godotVer)) {
        throw "Game '$id' is missing 'godotVersion' in games.json."
    }
    return $entry
}

function Load-LocalSettings {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return (New-EmptySettings)
    }
    $obj = Read-JsonFile -Path $Path -Label "Local settings"
    if ($null -eq (Get-ObjProp -Obj $obj -Name "godotPaths")) {
        Set-ObjProp -Obj $obj -Name "godotPaths" -Value ([PSCustomObject]@{})
    }
    if ($null -eq (Get-ObjProp -Obj $obj -Name "gameBranches")) {
        Set-ObjProp -Obj $obj -Name "gameBranches" -Value ([PSCustomObject]@{})
    }
    if ($null -eq (Get-ObjProp -Obj $obj -Name "teamIds")) {
        Set-ObjProp -Obj $obj -Name "teamIds" -Value ([PSCustomObject]@{})
    }
    return $obj
}

function Save-LocalSettings {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Settings
    )
    $dir = Split-Path -Parent $Path
    if (-not [string]::IsNullOrEmpty($dir) -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $json = $Settings | ConvertTo-Json -Depth 6
    $tmp = "$Path.tmp.$([System.Guid]::NewGuid().ToString('N'))"
    try {
        [System.IO.File]::WriteAllText($tmp, $json + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

function Test-BranchName {
    param([Parameter(Mandatory = $true)][string]$Name)
    $b = $Name.Trim()
    if ([string]::IsNullOrEmpty($b)) { return $false }
    if ($b.StartsWith("-") -or $b.StartsWith("/") -or $b.EndsWith("/") -or $b.EndsWith(".")) { return $false }
    if ($b.EndsWith(".lock")) { return $false }
    if ($b.Contains("..") -or $b.Contains("//") -or $b.Contains("@{")) { return $false }
    return ($b -match '^[A-Za-z0-9][A-Za-z0-9._/-]*$')
}

function Test-WindowSize {
    param([string]$Size)
    if ([string]::IsNullOrWhiteSpace($Size)) { return $true }
    return ($Size -match '^[1-9][0-9]{2,4}x[1-9][0-9]{2,4}$')
}

function Test-IsLoopbackHost {
    param([Parameter(Mandatory = $true)][string]$HostName)
    $h = $HostName.Trim().ToLowerInvariant()
    return ($h -eq "localhost" -or $h -eq "127.0.0.1" -or $h -eq "[::1]" -or $h -eq "::1")
}

function Normalize-ServerUrl {
    <#
    .SYNOPSIS
        Validates a VibeSquad server URL. Mirrors godot/addons/vs_playtest/token.gd:
        remote hosts MUST use https://; http:// is allowed only for loopback.
        Rejects userinfo, query strings, fragments, backslashes, and whitespace.
    #>
    param([Parameter(Mandatory = $true)][string]$Url)
    $u = $Url.Trim().TrimEnd("/")
    if ([string]::IsNullOrEmpty($u)) {
        throw "VibeSquad address cannot be empty."
    }
    if ($u -match '[\s\\?#@]') {
        throw "VibeSquad address must not contain spaces, backslashes, userinfo (@), query (?), or fragment (#)."
    }
    if ($u -notmatch '^(https?)://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?$') {
        throw "VibeSquad address must look like https://your-host:4180 (got '$u')."
    }
    $scheme = $Matches[1].ToLowerInvariant()
    $hostName = $Matches[2].ToLowerInvariant()
    $portStr = $Matches[3]
    if (-not [string]::IsNullOrEmpty($portStr)) {
        $port = [int]$portStr
        if ($port -lt 1 -or $port -gt 65535) {
            throw "VibeSquad address port must be between 1 and 65535."
        }
    }
    if ($scheme -eq "http" -and -not (Test-IsLoopbackHost -HostName $hostName)) {
        throw "Remote VibeSquad addresses must start with https:// (plain http:// is only allowed for localhost/127.0.0.1)."
    }
    return $u.ToLowerInvariant()
}

function Resolve-ServerUrl {
    param(
        [Parameter(Mandatory = $true)]$Settings,
        [Parameter(Mandatory = $true)][string]$SettingsPath,
        [string]$Override = "",
        [scriptblock]$PromptFunc = $null
    )
    if (-not [string]::IsNullOrWhiteSpace($Override)) {
        return (Normalize-ServerUrl -Url $Override)
    }
    $saved = [string](Get-ObjProp -Obj $Settings -Name "serverUrl" -Default "")
    if (-not [string]::IsNullOrWhiteSpace($saved)) {
        return (Normalize-ServerUrl -Url $saved)
    }
    if ($null -eq $PromptFunc) {
        $PromptFunc = {
            Write-Host ""
            Write-Host "First-time setup: enter your VibeSquad server address." -ForegroundColor Cyan
            Write-Host "Example: https://your-forge-host:4180 (from VibeSquad -> Pair Device -> Playtest)"
            return (Read-Host "VibeSquad address")
        }
    }
    $entered = [string](& $PromptFunc)
    $clean = Normalize-ServerUrl -Url $entered
    Set-ObjProp -Obj $Settings -Name "serverUrl" -Value $clean
    Save-LocalSettings -Path $SettingsPath -Settings $Settings
    Write-Host "Saved VibeSquad address to $SettingsPath" -ForegroundColor Green
    return $clean
}

function Test-GodotVersionMatch {
    <#
    .SYNOPSIS
        Godot releases use a hyphen (4.8-dev7), while --version prints a dot (4.8.dev7.official.xxx).
    #>
    param(
        [Parameter(Mandatory = $true)][string]$VersionOutput,
        [Parameter(Mandatory = $true)][string]$RequiredVersion
    )
    if ([string]::IsNullOrWhiteSpace($VersionOutput) -or [string]::IsNullOrWhiteSpace($RequiredVersion)) {
        return $false
    }
    $firstLine = ($VersionOutput -split "(`r`n|`n|`r)")[0].Trim()
    $normalized = $RequiredVersion.Trim().Replace("-", ".")
    $escaped = [regex]::Escape($normalized)
    return ($firstLine -match "^$escaped(\.|$)")
}

function Get-GodotVersionOutput {
    param([Parameter(Mandatory = $true)][string]$ExePath)
    if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { return "" }
    try {
        $out = & $ExePath --version 2>$null
        if ($LASTEXITCODE -ne 0) { return "" }
        return (($out | Out-String).Trim())
    } catch {
        return ""
    }
}

function Get-GodotCandidates {
    param(
        [Parameter(Mandatory = $true)]$GameEntry,
        [Parameter(Mandatory = $true)]$Settings,
        [Parameter(Mandatory = $true)][string]$RootDir,
        [string]$ExplicitPath = "",
        [string[]]$ExtraSearchDirs = @()
    )
    $ver = [string](Get-ObjProp -Obj $GameEntry -Name "godotVersion")
    $list = New-Object System.Collections.Generic.List[string]
    $addIf = {
        param([string]$p)
        if (-not [string]::IsNullOrWhiteSpace($p) -and -not $list.Contains($p)) {
            [void]$list.Add($p)
        }
    }

    # 1. Explicit CLI override
    & $addIf $ExplicitPath

    # 2. Saved path in local-settings.json
    $savedPaths = Get-ObjProp -Obj $Settings -Name "godotPaths"
    & $addIf ([string](Get-ObjProp -Obj $savedPaths -Name $ver -Default ""))

    # 3. Portable copy inside this launcher's own engines\<version>\ folder
    $exeNames = @(Get-ObjProp -Obj $GameEntry -Name "godotExeCandidates" -Default @())
    if ($exeNames.Count -eq 0) {
        $exeNames = @("Godot_v${ver}_win64.exe", "Godot_v${ver}_mono_win64.exe")
    }
    $localEngineDir = Join-Path (Join-Path $RootDir "engines") $ver
    if (Test-Path -LiteralPath $localEngineDir -PathType Container) {
        foreach ($name in $exeNames) {
            & $addIf (Join-Path $localEngineDir $name)
        }
        # Some official zips extract into a single nested subfolder (e.g. Godot_v4.8-dev7_mono_win64\)
        $subDirs = Get-ChildItem -LiteralPath $localEngineDir -Directory -ErrorAction SilentlyContinue
        foreach ($sd in $subDirs) {
            foreach ($name in $exeNames) {
                & $addIf (Join-Path $sd.FullName $name)
            }
        }
    }

    # 4. Configured env vars from games.json + standard GODOT_BIN / GODOT_PATH
    $envVars = New-Object System.Collections.Generic.List[string]
    foreach ($ev in @(Get-ObjProp -Obj $GameEntry -Name "godotEnvVars" -Default @())) {
        if (-not [string]::IsNullOrWhiteSpace([string]$ev)) { [void]$envVars.Add([string]$ev) }
    }
    foreach ($ev in @("GODOT_BIN", "GODOT_PATH")) {
        if (-not $envVars.Contains($ev)) { [void]$envVars.Add($ev) }
    }
    foreach ($ev in $envVars) {
        $val = [System.Environment]::GetEnvironmentVariable($ev)
        & $addIf $val
    }

    # 5. PATH
    foreach ($cmdName in (@("godot", "godot4") + $exeNames)) {
        $found = Get-Command -Name $cmdName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $found) {
            & $addIf $found.Source
        }
    }

    # 6. Normal Windows folders (bounded depth, no full-disk scan)
    $searchDirs = New-Object System.Collections.Generic.List[string]
    foreach ($d in $ExtraSearchDirs) {
        if (-not [string]::IsNullOrWhiteSpace($d)) { [void]$searchDirs.Add($d) }
    }
    if ($env:OS -eq "Windows_NT") {
        foreach ($d in @(
            "C:\Dev\Engines",
            $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs\Godot" }),
            $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE "Godot" }),
            $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE "Downloads" }),
            "C:\Program Files\Godot"
        )) {
            if (-not [string]::IsNullOrWhiteSpace($d)) { [void]$searchDirs.Add($d) }
        }
    }
    foreach ($dir in $searchDirs) {
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        foreach ($name in $exeNames) {
            & $addIf (Join-Path $dir $name)
        }
        $subDirs = Get-ChildItem -LiteralPath $dir -Directory -Filter "*Godot*" -ErrorAction SilentlyContinue
        foreach ($sd in $subDirs) {
            foreach ($name in $exeNames) {
                & $addIf (Join-Path $sd.FullName $name)
            }
        }
    }

    return ,$list.ToArray()
}

function Find-MatchingGodot {
    param(
        [Parameter(Mandatory = $true)]$GameEntry,
        [Parameter(Mandatory = $true)]$Settings,
        [Parameter(Mandatory = $true)][string]$RootDir,
        [string]$ExplicitPath = "",
        [string[]]$ExtraSearchDirs = @(),
        [scriptblock]$VersionProbe = $null
    )
    if ($null -eq $VersionProbe) {
        $VersionProbe = { param($p) Get-GodotVersionOutput -ExePath $p }
    }
    $ver = [string](Get-ObjProp -Obj $GameEntry -Name "godotVersion")
    $candidates = Get-GodotCandidates -GameEntry $GameEntry -Settings $Settings -RootDir $RootDir -ExplicitPath $ExplicitPath -ExtraSearchDirs $ExtraSearchDirs
    foreach ($cand in $candidates) {
        if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
        $out = [string](& $VersionProbe $cand)
        if (Test-GodotVersionMatch -VersionOutput $out -RequiredVersion $ver) {
            return $cand
        }
    }
    return ""
}

function Resolve-GodotConsoleExe {
    <#
    .SYNOPSIS
        For headless --import, prefer the matching *_console.exe sibling if present so output shows in terminal.
    #>
    param([Parameter(Mandatory = $true)][string]$GuiExePath)
    if ($GuiExePath -match '_console\.exe$') { return $GuiExePath }
    if ($GuiExePath -match '\.exe$') {
        $consolePath = $GuiExePath -replace '\.exe$', '_console.exe'
        if (Test-Path -LiteralPath $consolePath -PathType Leaf) {
            return $consolePath
        }
    }
    return $GuiExePath
}

function Assert-Sha512Match {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string]$ExpectedSha512
    )
    $expected = $ExpectedSha512.Trim().ToLowerInvariant()
    if ($expected -notmatch '^[0-9a-f]{128}$') {
        throw "Invalid pinned SHA-512 checksum in games.json (expected 128 hex characters)."
    }
    $actual = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA512).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        throw "Checksum mismatch! Expected SHA-512 $expected but got $actual. The download was deleted for safety."
    }
    return $actual
}

function Install-PortableGodot {
    param(
        [Parameter(Mandatory = $true)]$GameEntry,
        [Parameter(Mandatory = $true)][string]$RootDir,
        [scriptblock]$ConfirmFunc = $null,
        [scriptblock]$DownloadFunc = $null
    )
    $ver = [string](Get-ObjProp -Obj $GameEntry -Name "godotVersion")
    $flavor = [string](Get-ObjProp -Obj $GameEntry -Name "godotFlavor" -Default "win64")
    $url = [string](Get-ObjProp -Obj $GameEntry -Name "godotDownloadUrl" -Default "")
    $checksumUrl = [string](Get-ObjProp -Obj $GameEntry -Name "godotChecksumUrl" -Default "")
    $sha512 = [string](Get-ObjProp -Obj $GameEntry -Name "godotSha512" -Default "")
    $zipName = [string](Get-ObjProp -Obj $GameEntry -Name "godotZipFile" -Default "Godot_v${ver}_${flavor}.zip")

    if ([string]::IsNullOrWhiteSpace($url) -or -not $url.StartsWith("https://")) {
        throw "Godot $ver was not found, and games.json has no valid https:// download URL."
    }
    if ([string]::IsNullOrWhiteSpace($sha512)) {
        throw "Godot $ver was not found, and games.json has no pinned SHA-512 checksum. Refusing unverified download."
    }

    $enginesDir = Join-Path $RootDir "engines"
    $destDir = Join-Path $enginesDir $ver
    $dlDir = Join-Path $enginesDir "_downloads"
    $zipPath = Join-Path $dlDir $zipName
    $tmpExtract = Join-Path $enginesDir ("$ver.tmp." + [System.Guid]::NewGuid().ToString("N"))

    Write-Host ""
    Write-Host "Godot $ver ($flavor) was not found on this PC." -ForegroundColor Yellow
    Write-Host "Official download : $url"
    if (-not [string]::IsNullOrWhiteSpace($checksumUrl)) {
        Write-Host "Official checksums: $checksumUrl"
    }
    Write-Host "Pinned SHA-512    : $sha512"
    Write-Host "Unpack folder     : $destDir (portable, no install, no admin rights)"

    if ($null -eq $ConfirmFunc) {
        $ConfirmFunc = {
            Write-Host ""
            Write-Host "Press Y to download, verify, and unpack Godot now (any other key cancels): " -NoNewline
            $key = [Console]::ReadKey($true)
            Write-Host $key.KeyChar
            return ($key.Key -eq [ConsoleKey]::Y)
        }
    }
    $approved = [bool](& $ConfirmFunc)
    if (-not $approved) {
        throw "Download cancelled. Install Godot $ver manually or save its path in local-settings.json under godotPaths."
    }

    New-Item -ItemType Directory -Path $dlDir -Force | Out-Null
    try {
        if ($null -eq $DownloadFunc) {
            $DownloadFunc = {
                param($u, $out)
                try {
                    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
                } catch { }
                Write-Host "Downloading $u ..." -ForegroundColor Cyan
                Invoke-WebRequest -Uri $u -OutFile $out -UseBasicParsing
            }
        }
        & $DownloadFunc $url $zipPath
        Write-Host "Verifying SHA-512 checksum..." -ForegroundColor Cyan
        $null = Assert-Sha512Match -FilePath $zipPath -ExpectedSha512 $sha512

        if (Test-Path -LiteralPath $tmpExtract) {
            Remove-Item -LiteralPath $tmpExtract -Recurse -Force
        }
        New-Item -ItemType Directory -Path $tmpExtract -Force | Out-Null
        Write-Host "Unpacking into $destDir ..." -ForegroundColor Cyan
        $oldProgress = $ProgressPreference
        try {
            $ProgressPreference = "SilentlyContinue"
            Expand-Archive -LiteralPath $zipPath -DestinationPath $tmpExtract -Force
        } finally {
            $ProgressPreference = $oldProgress
        }

        $exeNames = @(Get-ObjProp -Obj $GameEntry -Name "godotExeCandidates" -Default @("Godot_v${ver}_win64.exe"))
        $foundExe = $null
        foreach ($name in $exeNames) {
            $hit = Get-ChildItem -LiteralPath $tmpExtract -Filter $name -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $hit) { $foundExe = $hit; break }
        }
        if ($null -eq $foundExe) {
            throw "Unpacked archive did not contain the expected Godot executable ($($exeNames -join ', '))."
        }

        if (Test-Path -LiteralPath $destDir) {
            $backup = "$destDir.old.$([System.Guid]::NewGuid().ToString('N'))"
            Move-Item -LiteralPath $destDir -Destination $backup -Force
            Move-Item -LiteralPath $tmpExtract -Destination $destDir -Force
            Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
        } else {
            Move-Item -LiteralPath $tmpExtract -Destination $destDir -Force
        }

        $finalExe = Get-ChildItem -LiteralPath $destDir -Filter $foundExe.Name -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
        Write-Host "Godot $ver is ready at $($finalExe.FullName)" -ForegroundColor Green
        return $finalExe.FullName
    } finally {
        if (Test-Path -LiteralPath $zipPath) {
            Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $tmpExtract) {
            Remove-Item -LiteralPath $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Format-GitErrorMessage {
    param(
        [Parameter(Mandatory = $true)][string]$RepoUrl,
        [Parameter(Mandatory = $true)][string]$Branch,
        [string]$Stderr = ""
    )
    $s = $Stderr.ToLowerInvariant()
    if ($s -match 'authentication failed|permission denied|could not read from remote repository|repository not found|terminal prompts disabled|403|401') {
        return "Git could not access $RepoUrl. Sign in to GitHub with Git Credential Manager or 'gh auth login', then try again."
    }
    if ($s -match "couldn't find remote ref|remote branch .* not found|pathspec .* did not match") {
        return "Branch '$Branch' was not found on $RepoUrl. Check the branch name and try again."
    }
    $snippet = ($Stderr.Trim() -replace '(\r?\n)+', ' ')
    if ($snippet.Length -gt 220) { $snippet = $snippet.Substring(0, 220) + "..." }
    if ([string]::IsNullOrEmpty($snippet)) {
        return "Git failed while updating $RepoUrl (branch '$Branch')."
    }
    return "Git failed while updating $RepoUrl (branch '$Branch'): $snippet"
}

function Invoke-GitCapture {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string[]]$GitArgs,
        [string]$WorkingDirectory = ""
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $GitExe
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    if (-not [string]::IsNullOrEmpty($WorkingDirectory)) {
        $psi.WorkingDirectory = $WorkingDirectory
    }
    # Quote each argument safely for both Windows PowerShell 5.1 and PowerShell 7+
    $quoted = $GitArgs | ForEach-Object {
        $a = [string]$_
        if ($a -match '[\s"]') {
            '"' + ($a -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
        } elseif ($a -eq "") {
            '""'
        } else {
            $a
        }
    }
    $psi.Arguments = ($quoted -join " ")
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    return [PSCustomObject]@{
        ExitCode = $proc.ExitCode
        StdOut   = $stdout
        StdErr   = $stderr
    }
}

function Resolve-GitExe {
    $cmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $cmd) {
        throw "Git is not installed or not on PATH. Install Git for Windows (https://git-scm.com/download/win) and run this launcher again."
    }
    return $cmd.Source
}

function Sync-GameCheckout {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string]$RepoUrl,
        [Parameter(Mandatory = $true)][string]$Branch,
        [Parameter(Mandatory = $true)][string]$RepoDir
    )
    if (-not (Test-BranchName -Name $Branch)) {
        throw "Invalid branch name '$Branch'."
    }
    if (-not ($RepoUrl -match '^(https://|git@|file://)')) {
        throw "Refusing unsupported repo URL '$RepoUrl' (expected https://, git@, or file://)."
    }

    $parent = Split-Path -Parent $RepoDir
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }

    $gitDir = Join-Path $RepoDir ".git"
    if (-not (Test-Path -LiteralPath $gitDir)) {
        if ((Test-Path -LiteralPath $RepoDir) -and @(Get-ChildItem -LiteralPath $RepoDir -Force -ErrorAction SilentlyContinue).Count -gt 0) {
            throw "Launcher folder $RepoDir already exists and is not a git clone. Move or rename it so the launcher does not touch your files."
        }
        Write-Host "Cloning $RepoUrl (branch '$Branch') into launcher folder $RepoDir ..." -ForegroundColor Cyan
        $clone = Invoke-GitCapture -GitExe $GitExe -GitArgs @("clone", "--branch", $Branch, "--single-branch", "--", $RepoUrl, $RepoDir)
        if ($clone.ExitCode -ne 0) {
            if (Test-Path -LiteralPath $RepoDir) {
                Remove-Item -LiteralPath $RepoDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            throw (Format-GitErrorMessage -RepoUrl $RepoUrl -Branch $Branch -Stderr $clone.StdErr)
        }
        return
    }

    # Existing launcher-owned clone: never reset, clean, or overwrite local edits.
    $dirty = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("status", "--porcelain")
    if ($dirty.ExitCode -ne 0) {
        throw (Format-GitErrorMessage -RepoUrl $RepoUrl -Branch $Branch -Stderr $dirty.StdErr)
    }
    if (-not [string]::IsNullOrWhiteSpace($dirty.StdOut)) {
        throw "The launcher's own copy at $RepoDir has uncommitted changes. Clean or move those changes yourself and run this launcher again (the launcher never resets or wipes files)."
    }

    Write-Host "Updating launcher copy on branch '$Branch'..." -ForegroundColor Cyan
    $fetch = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("fetch", "origin", "refs/heads/${Branch}:refs/remotes/origin/${Branch}")
    if ($fetch.ExitCode -ne 0) {
        throw (Format-GitErrorMessage -RepoUrl $RepoUrl -Branch $Branch -Stderr $fetch.StdErr)
    }

    $hasLocal = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("show-ref", "--verify", "--quiet", "refs/heads/$Branch")
    if ($hasLocal.ExitCode -eq 0) {
        $sw = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("checkout", $Branch, "--")
        if ($sw.ExitCode -ne 0) {
            throw (Format-GitErrorMessage -RepoUrl $RepoUrl -Branch $Branch -Stderr $sw.StdErr)
        }
        $ff = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("merge", "--ff-only", "refs/remotes/origin/$Branch")
        if ($ff.ExitCode -ne 0) {
            throw "Branch '$Branch' in $RepoDir has diverged from origin/$Branch. The launcher will not force-reset it; delete $RepoDir if you want a fresh copy."
        }
    } else {
        $co = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("checkout", "-b", $Branch, "--no-track", "refs/remotes/origin/$Branch")
        if ($co.ExitCode -ne 0) {
            throw (Format-GitErrorMessage -RepoUrl $RepoUrl -Branch $Branch -Stderr $co.StdErr)
        }
    }
}

function Write-PlaytestOverride {
    <#
    .SYNOPSIS
        Writes override.cfg inside the launcher's own clone so vs_playtest points at the VibeSquad
        address without editing tracked project.godot. Adds override.cfg to .git/info/exclude so
        tracked .gitignore is untouched and git status stays clean.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [Parameter(Mandatory = $true)][string]$ServerUrl,
        [string]$TeamId = ""
    )
    $marker = "; Managed by godot/play-local"
    $overridePath = Join-Path $RepoDir "override.cfg"
    if (Test-Path -LiteralPath $overridePath -PathType Leaf) {
        $first = (Get-Content -LiteralPath $overridePath -TotalCount 1 -Encoding UTF8)
        if ($first -ne $marker) {
            throw "Refusing to overwrite $overridePath because it was not created by godot/play-local."
        }
    }
    $escUrl = $ServerUrl.Replace("\", "\\").Replace('"', '\"')
    $lines = @(
        $marker,
        "[vs_playtest]",
        "server_url=`"$escUrl`""
    )
    if (-not [string]::IsNullOrWhiteSpace($TeamId)) {
        $escTeam = $TeamId.Trim().Replace("\", "\\").Replace('"', '\"')
        $lines += "team_id=`"$escTeam`""
    }
    $content = ($lines -join "`n") + "`n"
    [System.IO.File]::WriteAllText($overridePath, $content, (New-Object System.Text.UTF8Encoding($false)))

    $excludePath = Join-Path (Join-Path (Join-Path $RepoDir ".git") "info") "exclude"
    if (Test-Path -LiteralPath (Split-Path -Parent $excludePath) -PathType Container) {
        $existing = if (Test-Path -LiteralPath $excludePath -PathType Leaf) {
            Get-Content -LiteralPath $excludePath -Encoding UTF8
        } else {
            @()
        }
        if ($existing -notcontains "override.cfg") {
            $newLines = @($existing) + @("override.cfg")
            [System.IO.File]::WriteAllText($excludePath, (($newLines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
        }
    }
}

function Invoke-GodotImportIfNeeded {
    param(
        [Parameter(Mandatory = $true)][string]$GodotExe,
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [int]$TimeoutSec = 600
    )
    $uidCache = Join-Path (Join-Path $RepoDir ".godot") "uid_cache.bin"
    if (Test-Path -LiteralPath $uidCache -PathType Leaf) {
        return $false
    }
    $importExe = Resolve-GodotConsoleExe -GuiExePath $GodotExe
    Write-Host "First run: importing game assets (this can take a minute or two)..." -ForegroundColor Cyan
    $proc = $null
    try {
        $argStr = "--headless --path `"$RepoDir`" --editor --import"
        $proc = Start-Process -FilePath $importExe -ArgumentList $argStr -NoNewWindow -PassThru
        $finished = $proc.WaitForExit($TimeoutSec * 1000)
        if (-not $finished) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
            throw "Godot asset import timed out after $TimeoutSec seconds. Run the launcher again or inspect the game folder."
        }
        if ($proc.ExitCode -ne 0) {
            throw "Godot asset import failed with exit code $($proc.ExitCode)."
        }
        return $true
    } finally {
        if ($null -ne $proc -and -not $proc.HasExited) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
}

function Start-GodotGameWindow {
    param(
        [Parameter(Mandatory = $true)][string]$GodotExe,
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [string]$WindowSize = "1280x720"
    )
    if (-not (Test-WindowSize -Size $WindowSize)) {
        throw "Invalid windowSize '$WindowSize' in games.json (expected WIDTHxHEIGHT, e.g. 1280x720)."
    }
    $argList = "--path `"$RepoDir`" --windowed"
    if (-not [string]::IsNullOrWhiteSpace($WindowSize)) {
        $argList = "$argList --resolution $WindowSize"
    }
    Write-Host "Starting game window... (close the game window when you are done)" -ForegroundColor Green
    $proc = $null
    try {
        $proc = Start-Process -FilePath $GodotExe -ArgumentList $argList -WorkingDirectory $RepoDir -PassThru
        $proc.WaitForExit()
        if ($proc.ExitCode -ne 0) {
            throw "Game exited with code $($proc.ExitCode)."
        }
    } finally {
        if ($null -ne $proc -and -not $proc.HasExited) {
            Write-Host "Closing game process..." -ForegroundColor Yellow
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
}

function Invoke-PlayLocal {
    param(
        [string]$Game = "",
        [string]$Branch = "",
        [string]$ServerUrl = "",
        [string]$GodotPath = "",
        [string]$RootDir = "",
        [string]$ConfigPath = "",
        [string]$SettingsPath = "",
        [int]$ImportTimeoutSec = 600,
        [switch]$NoPause,
        [switch]$SkipLaunch
    )
    if ([string]::IsNullOrWhiteSpace($RootDir)) { $RootDir = $PSScriptRoot }
    if ([string]::IsNullOrWhiteSpace($ConfigPath)) { $ConfigPath = Join-Path $RootDir "games.json" }
    if ([string]::IsNullOrWhiteSpace($SettingsPath)) { $SettingsPath = Join-Path $RootDir "local-settings.json" }

    $cfg = Load-GamesConfig -Path $ConfigPath
    $entry = Resolve-GameEntry -Config $cfg -GameId $Game
    $gameId = [string](Get-ObjProp -Obj $entry -Name "id" -Default $Game)
    if ([string]::IsNullOrWhiteSpace($gameId)) {
        $gameId = [string](Get-ObjProp -Obj $cfg -Name "defaultGame")
    }
    $gameName = [string](Get-ObjProp -Obj $entry -Name "name" -Default $gameId)
    $repoUrl = [string](Get-ObjProp -Obj $entry -Name "repoUrl")
    $settings = Load-LocalSettings -Path $SettingsPath

    $chosenBranch = $Branch.Trim()
    if ([string]::IsNullOrEmpty($chosenBranch)) {
        $savedBranches = Get-ObjProp -Obj $settings -Name "gameBranches"
        $chosenBranch = [string](Get-ObjProp -Obj $savedBranches -Name $gameId -Default "")
    }
    if ([string]::IsNullOrEmpty($chosenBranch)) {
        $chosenBranch = [string](Get-ObjProp -Obj $entry -Name "defaultBranch" -Default "main")
    }
    if (-not (Test-BranchName -Name $chosenBranch)) {
        throw "Invalid branch name '$chosenBranch'."
    }

    Write-Host "=== VibeSquad Play Local: $gameName ($chosenBranch) ===" -ForegroundColor Cyan

    $resolvedUrl = Resolve-ServerUrl -Settings $settings -SettingsPath $SettingsPath -Override $ServerUrl
    $gitExe = Resolve-GitExe

    $godotExe = Find-MatchingGodot -GameEntry $entry -Settings $settings -RootDir $RootDir -ExplicitPath $GodotPath
    if ([string]::IsNullOrEmpty($godotExe)) {
        $godotExe = Install-PortableGodot -GameEntry $entry -RootDir $RootDir
    } else {
        Write-Host "Using Godot: $godotExe" -ForegroundColor Green
    }

    $repoDir = Join-Path (Join-Path $RootDir "games") (Join-Path $gameId "repo")
    Sync-GameCheckout -GitExe $gitExe -RepoUrl $repoUrl -Branch $chosenBranch -RepoDir $repoDir

    $savedTeams = Get-ObjProp -Obj $settings -Name "teamIds"
    $teamId = [string](Get-ObjProp -Obj $savedTeams -Name $gameId -Default "")
    if ([string]::IsNullOrWhiteSpace($teamId)) {
        $teamId = [string](Get-ObjProp -Obj $entry -Name "teamId" -Default "")
    }
    Write-PlaytestOverride -RepoDir $repoDir -ServerUrl $resolvedUrl -TeamId $teamId

    $null = Invoke-GodotImportIfNeeded -GodotExe $godotExe -RepoDir $repoDir -TimeoutSec $ImportTimeoutSec
    if (-not $SkipLaunch) {
        $windowSize = [string](Get-ObjProp -Obj $entry -Name "windowSize" -Default "1280x720")
        Start-GodotGameWindow -GodotExe $godotExe -RepoDir $repoDir -WindowSize $windowSize
    }
    Write-Host "Done. Nothing left running in the background." -ForegroundColor Green
}

# Only run automatically when executed directly (not dot-sourced by tests)
if ($MyInvocation.InvocationName -ne ".") {
    try {
        Invoke-PlayLocal `
            -Game $Game `
            -Branch $Branch `
            -ServerUrl $ServerUrl `
            -GodotPath $GodotPath `
            -RootDir $RootDir `
            -ConfigPath $ConfigPath `
            -SettingsPath $SettingsPath `
            -ImportTimeoutSec $ImportTimeoutSec `
            -NoPause:$NoPause `
            -SkipLaunch:$SkipLaunch
        exit 0
    } catch {
        Write-Host ""
        Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
        if (-not $NoPause) {
            Write-Host ""
            Write-Host "Press Enter to close..."
            [void](Read-Host)
        }
        exit 1
    }
}
