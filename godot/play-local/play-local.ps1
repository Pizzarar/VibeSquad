<#
.SYNOPSIS
    Starts a game locally in Godot and connects its vs_playtest addon to a VibeSquad server.
.DESCRIPTION
    Per-game config lives in games.json; owner-specific settings (VibeSquad address, game repo
    addresses, optional saved Godot path, branch overrides) live in local-settings.json (gitignored, asked once).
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
        serverUrl      = ""
        godotPaths     = [PSCustomObject]@{}
        godotApprovals = [PSCustomObject]@{}
        gameBranches   = [PSCustomObject]@{}
        gameRepos      = [PSCustomObject]@{}
        teamIds        = [PSCustomObject]@{}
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
    $godotVer = [string](Get-ObjProp -Obj $entry -Name "godotVersion" -Default "")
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
    if ($null -eq (Get-ObjProp -Obj $obj -Name "godotApprovals")) {
        Set-ObjProp -Obj $obj -Name "godotApprovals" -Value ([PSCustomObject]@{})
    }
    if ($null -eq (Get-ObjProp -Obj $obj -Name "gameBranches")) {
        Set-ObjProp -Obj $obj -Name "gameBranches" -Value ([PSCustomObject]@{})
    }
    if ($null -eq (Get-ObjProp -Obj $obj -Name "gameRepos")) {
        Set-ObjProp -Obj $obj -Name "gameRepos" -Value ([PSCustomObject]@{})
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

function Assert-SafeRepoUrl {
    <#
    .SYNOPSIS
        Validates a game Git repository URL from local-settings.json, games.json, an existing
        clone origin, or first-run prompt. Allows only https://, git@, or file:// URLs.
    #>
    param([Parameter(Mandatory = $true)][string]$Url)
    $u = $Url.Trim()
    if ([string]::IsNullOrWhiteSpace($u)) {
        throw "Game repo URL cannot be empty."
    }
    if ($u -match '[\r\n\0]') {
        throw "Refusing unsupported repo URL (contains control characters)."
    }
    if (-not ($u -match '^(https://|git@|file://)')) {
        throw "Refusing unsupported repo URL '$u' (expected https://, git@, or file://)."
    }
    if ($u -match '^https://') {
        if ($u -match '[\s\\?#@]') {
            throw "Game repo URL must not contain spaces, backslashes, userinfo (@), query (?), or fragment (#)."
        }
        if ($u -notmatch '^https://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?/[A-Za-z0-9._~/%-]+$') {
            throw "Game repo URL must look like https://github.com/org/repo.git (got '$u')."
        }
        $portStr = $Matches[2]
        if (-not [string]::IsNullOrEmpty($portStr)) {
            $port = [int]$portStr
            if ($port -lt 1 -or $port -gt 65535) {
                throw "Game repo URL port must be between 1 and 65535."
            }
        }
    } elseif ($u -match '^git@') {
        if ($u -match '\s') {
            throw "Game repo URL must not contain spaces."
        }
        if ($u -notmatch '^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$') {
            throw "Game repo URL must look like git@github.com:org/repo.git (got '$u')."
        }
    }
    return $u
}

function Get-ExistingCloneOriginUrl {
    param(
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [Parameter(Mandatory = $true)][string]$GitExe
    )
    if ([string]::IsNullOrWhiteSpace($RepoDir) -or [string]::IsNullOrWhiteSpace($GitExe)) { return "" }
    $parent = Split-Path -Parent $RepoDir
    if (-not [string]::IsNullOrEmpty($parent) -and (Test-IsReparsePoint -Path $parent)) { return "" }
    if (-not (Test-Path -LiteralPath $RepoDir -PathType Container)) { return "" }
    if (Test-IsReparsePoint -Path $RepoDir) { return "" }
    $gitDir = Join-Path $RepoDir ".git"
    if (-not (Test-Path -LiteralPath $gitDir -PathType Container)) { return "" }
    if (Test-IsReparsePoint -Path $gitDir) { return "" }
    if (-not (Test-LauncherRepoMarker -RepoDir $RepoDir)) { return "" }
    $origin = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("remote", "get-url", "origin")
    if ($origin.ExitCode -ne 0) { return "" }
    return $origin.StdOut.Trim()
}

function Resolve-GameRepoUrl {
    param(
        [Parameter(Mandatory = $true)][string]$GameId,
        [string]$GameName = "",
        [Parameter(Mandatory = $false)]$GameEntry = $null,
        [Parameter(Mandatory = $true)]$Settings,
        [Parameter(Mandatory = $true)][string]$SettingsPath,
        [string]$RepoDir = "",
        [string]$GitExe = "",
        [string]$Override = "",
        [scriptblock]$PromptFunc = $null
    )
    if (-not [string]::IsNullOrWhiteSpace($Override)) {
        return (Assert-SafeRepoUrl -Url $Override)
    }
    $savedRepos = Get-ObjProp -Obj $Settings -Name "gameRepos"
    if ($null -eq $savedRepos) {
        $savedRepos = [PSCustomObject]@{}
        Set-ObjProp -Obj $Settings -Name "gameRepos" -Value $savedRepos
    }
    $saved = [string](Get-ObjProp -Obj $savedRepos -Name $GameId -Default "")
    if (-not [string]::IsNullOrWhiteSpace($saved)) {
        return (Assert-SafeRepoUrl -Url $saved)
    }
    $fromConfig = [string](Get-ObjProp -Obj $GameEntry -Name "repoUrl" -Default "")
    if (-not [string]::IsNullOrWhiteSpace($fromConfig)) {
        return (Assert-SafeRepoUrl -Url $fromConfig)
    }
    if (-not [string]::IsNullOrWhiteSpace($RepoDir) -and -not [string]::IsNullOrWhiteSpace($GitExe)) {
        $existingOrigin = Get-ExistingCloneOriginUrl -RepoDir $RepoDir -GitExe $GitExe
        if (-not [string]::IsNullOrWhiteSpace($existingOrigin)) {
            $cleanExisting = Assert-SafeRepoUrl -Url $existingOrigin
            Set-ObjProp -Obj $savedRepos -Name $GameId -Value $cleanExisting
            Save-LocalSettings -Path $SettingsPath -Settings $Settings
            Write-Host "Saved existing game repo address for '$GameId' to $SettingsPath" -ForegroundColor Green
            return $cleanExisting
        }
    }
    $label = if (-not [string]::IsNullOrWhiteSpace($GameName)) { $GameName } else { $GameId }
    $missingMsg = "Missing Git repository address for $label (gameRepos.$GameId in $SettingsPath is not set, and there is no existing clone). Paste an address such as https://github.com/your-name/your-game.git or git@github.com:your-name/your-game.git (saved to $SettingsPath under gameRepos.$GameId)."
    if ($null -eq $PromptFunc) {
        $PromptFunc = {
            Write-Host ""
            Write-Host $missingMsg -ForegroundColor Cyan
            try {
                return (Read-Host "Game repo address")
            } catch {
                return ""
            }
        }
    }
    $entered = ""
    try {
        $entered = [string](& $PromptFunc)
    } catch {
        if ($_.Exception -is [System.Management.Automation.PSInvalidOperationException] -or $_.Exception -is [System.InvalidOperationException]) {
            throw $missingMsg
        }
        throw
    }
    if ([string]::IsNullOrWhiteSpace($entered)) {
        throw $missingMsg
    }
    $clean = Assert-SafeRepoUrl -Url $entered
    Set-ObjProp -Obj $savedRepos -Name $GameId -Value $clean
    Save-LocalSettings -Path $SettingsPath -Settings $Settings
    Write-Host "Saved game repo address for '$GameId' to $SettingsPath" -ForegroundColor Green
    return $clean
}

function Test-GodotVersionMatch {
    <#
    .SYNOPSIS
        Godot releases use a hyphen (4.8-dev7), while --version prints a dot (4.8.dev7.official.xxx).
    #>
    param(
        [Parameter(Mandatory = $false)][AllowEmptyString()][string]$VersionOutput = "",
        [Parameter(Mandatory = $false)][AllowEmptyString()][string]$RequiredVersion = ""
    )
    if ([string]::IsNullOrWhiteSpace($VersionOutput) -or [string]::IsNullOrWhiteSpace($RequiredVersion)) {
        return $false
    }
    $firstLine = ($VersionOutput -split "(`r`n|`n|`r)")[0].Trim()
    $normalized = $RequiredVersion.Trim().Replace("-", ".")
    $escaped = [regex]::Escape($normalized)
    return ($firstLine -match "^$escaped(\.|$)")
}

function Test-IsPathInsideDir {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Dir
    )
    if ([string]::IsNullOrWhiteSpace($Path) -or [string]::IsNullOrWhiteSpace($Dir)) { return $false }
    try {
        $sep = [System.IO.Path]::DirectorySeparatorChar
        $altSep = [System.IO.Path]::AltDirectorySeparatorChar
        $fullPath = [System.IO.Path]::GetFullPath($Path).TrimEnd($sep, $altSep)
        $fullDir = [System.IO.Path]::GetFullPath($Dir).TrimEnd($sep, $altSep)
        $cmp = if ($env:OS -eq "Windows_NT") { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
        if ($fullPath.Equals($fullDir, $cmp)) { return $true }
        return $fullPath.StartsWith($fullDir + $sep, $cmp)
    } catch {
        return $false
    }
}

function Get-ApprovalKey {
    param([Parameter(Mandatory = $true)][string]$Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    if ($env:OS -eq "Windows_NT") { return $full.ToLowerInvariant() }
    return $full
}

function Test-IsReparsePoint {
    param([Parameter(Mandatory = $true)][string]$Path)
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        return ([bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint))
    } catch {
        return $false
    }
}

function Get-GodotVersionOutput {
    param(
        [Parameter(Mandatory = $true)][string]$ExePath,
        [string[]]$ConsoleCandidates = @(),
        [int]$TimeoutSec = 15
    )
    if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { return "" }
    $probeExe = Resolve-GodotConsoleExe -GuiExePath $ExePath -ConsoleCandidates $ConsoleCandidates
    $proc = $null
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $probeExe
        $psi.Arguments = "--version"
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        [void]$proc.Start()
        try { $null = $proc.Handle } catch { }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $finished = $proc.WaitForExit($TimeoutSec * 1000)
        if (-not $finished) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
            return ""
        }
        $proc.WaitForExit()
        $out = $stdoutTask.GetAwaiter().GetResult()
        $null = $stderrTask.GetAwaiter().GetResult()
        if ($null -ne $proc.ExitCode -and $proc.ExitCode -ne 0) { return "" }
        return ($out.Trim())
    } catch {
        return ""
    } finally {
        if ($null -ne $proc -and -not $proc.HasExited) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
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
    $seen = New-Object 'System.Collections.Generic.HashSet[string]'
    $addIf = {
        param([string]$p)
        if ([string]::IsNullOrWhiteSpace($p)) { return }
        $key = try { Get-ApprovalKey -Path $p } catch { $p }
        if ($seen.Add($key)) {
            [void]$list.Add($p)
        }
    }

    # 1. Explicit CLI override
    & $addIf $ExplicitPath

    # 2. Saved path in local-settings.json
    $savedPaths = Get-ObjProp -Obj $Settings -Name "godotPaths"
    & $addIf ([string](Get-ObjProp -Obj $savedPaths -Name $ver -Default ""))

    # 3. Portable copy inside this launcher's own engines\<version>\ (or engines\) folder
    $exeNames = @(Get-ObjProp -Obj $GameEntry -Name "godotExeCandidates" -Default @())
    if ($exeNames.Count -eq 0) {
        $exeNames = @("Godot_v${ver}_win64.exe", "Godot_v${ver}_mono_win64.exe")
    }
    $enginesRoot = Join-Path $RootDir "engines"
    $localEngineDir = Join-Path $enginesRoot $ver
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
        # Fallback: any Godot*.exe (excluding *_console.exe) inside engines\<version>\ up to depth 2
        $fallbackExes = Get-ChildItem -LiteralPath $localEngineDir -Filter "*.exe" -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like "Godot*" -and $_.Name -notmatch '_console\.exe$' }
        foreach ($fe in $fallbackExes) { & $addIf $fe.FullName }
        foreach ($sd in $subDirs) {
            $subExes = Get-ChildItem -LiteralPath $sd.FullName -Filter "*.exe" -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -like "Godot*" -and $_.Name -notmatch '_console\.exe$' }
            foreach ($fe in $subExes) { & $addIf $fe.FullName }
        }
    }
    if (Test-Path -LiteralPath $enginesRoot -PathType Container) {
        foreach ($name in $exeNames) {
            & $addIf (Join-Path $enginesRoot $name)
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
            $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE "Documents\Dev\Engines" }),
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
        [scriptblock]$VersionProbe = $null,
        [string]$SettingsPath = "",
        [scriptblock]$ConfirmExternalFunc = $null
    )
    $consoleCandidates = @(Get-ObjProp -Obj $GameEntry -Name "godotConsoleCandidates" -Default @())
    if ($null -eq $VersionProbe) {
        $VersionProbe = { param($p) Get-GodotVersionOutput -ExePath $p -ConsoleCandidates $consoleCandidates }
    }
    $ver = [string](Get-ObjProp -Obj $GameEntry -Name "godotVersion")
    $enginesDir = Join-Path $RootDir "engines"
    $savedPaths = Get-ObjProp -Obj $Settings -Name "godotPaths"
    $savedForVer = [string](Get-ObjProp -Obj $savedPaths -Name $ver -Default "")
    $approvals = Get-ObjProp -Obj $Settings -Name "godotApprovals"
    if ($null -eq $approvals) {
        $approvals = [PSCustomObject]@{}
        Set-ObjProp -Obj $Settings -Name "godotApprovals" -Value $approvals
    }
    $savedKey = if (-not [string]::IsNullOrWhiteSpace($savedForVer)) { Get-ApprovalKey -Path $savedForVer } else { "" }
    $explicitKey = if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) { Get-ApprovalKey -Path $ExplicitPath } else { "" }

    $candidates = Get-GodotCandidates -GameEntry $GameEntry -Settings $Settings -RootDir $RootDir -ExplicitPath $ExplicitPath -ExtraSearchDirs $ExtraSearchDirs
    foreach ($cand in $candidates) {
        if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
        $out = [string](& $VersionProbe $cand)
        if ([string]::IsNullOrWhiteSpace($out)) { continue }
        if (-not (Test-GodotVersionMatch -VersionOutput $out -RequiredVersion $ver)) { continue }

        $candKey = Get-ApprovalKey -Path $cand
        $isExplicit = ($explicitKey -ne "" -and $candKey -eq $explicitKey)
        $isSaved = ($savedKey -ne "" -and $candKey -eq $savedKey)
        $isManagedEngine = Test-IsPathInsideDir -Path $cand -Dir $enginesDir
        $decision = [string](Get-ObjProp -Obj $approvals -Name $candKey -Default "")

        if ($isExplicit -or $isManagedEngine -or $isSaved -or $decision -eq "allow") {
            return $cand
        }
        if ($decision -eq "deny") {
            continue
        }

        # Found outside engines\ and not yet decided: ask once and remember the answer.
        if ($null -eq $ConfirmExternalFunc) {
            $ConfirmExternalFunc = {
                param($p, $v)
                Write-Host ""
                Write-Host "Found Godot outside engines\: $p" -ForegroundColor Yellow
                if (-not [string]::IsNullOrWhiteSpace($v)) {
                    Write-Host "Detected version: $v"
                }
                Write-Host "Press Y to use this Godot and remember it, or any other key to skip it and remember: " -NoNewline
                $key = [Console]::ReadKey($true)
                Write-Host $key.KeyChar
                return ($key.Key -eq [ConsoleKey]::Y)
            }
        }
        $verLine = ($out -split "(`r`n|`n|`r)")[0].Trim()
        $useIt = [bool](& $ConfirmExternalFunc $cand $verLine)
        if ($useIt) {
            Set-ObjProp -Obj $approvals -Name $candKey -Value "allow"
            Set-ObjProp -Obj $savedPaths -Name $ver -Value $cand
            if (-not [string]::IsNullOrWhiteSpace($SettingsPath)) {
                Save-LocalSettings -Path $SettingsPath -Settings $Settings
            }
            return $cand
        } else {
            Set-ObjProp -Obj $approvals -Name $candKey -Value "deny"
            if (-not [string]::IsNullOrWhiteSpace($SettingsPath)) {
                Save-LocalSettings -Path $SettingsPath -Settings $Settings
            }
            continue
        }
    }
    return ""
}

function Resolve-GodotConsoleExe {
    <#
    .SYNOPSIS
        For --version probing and headless --import, prefer the matching *_console.exe sibling if present
        so output is captured reliably and shows in the terminal on Windows PowerShell 5.1.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$GuiExePath,
        [string[]]$ConsoleCandidates = @()
    )
    if ($GuiExePath -match '_console\.exe$') { return $GuiExePath }
    if ($GuiExePath -match '\.exe$') {
        $consolePath = $GuiExePath -replace '\.exe$', '_console.exe'
        if (Test-Path -LiteralPath $consolePath -PathType Leaf) {
            return $consolePath
        }
    }
    if ($ConsoleCandidates.Count -gt 0) {
        $dir = Split-Path -Parent $GuiExePath
        if (-not [string]::IsNullOrEmpty($dir)) {
            foreach ($name in $ConsoleCandidates) {
                $cand = Join-Path $dir $name
                if (Test-Path -LiteralPath $cand -PathType Leaf) {
                    return $cand
                }
            }
        }
    }
    return $GuiExePath
}

function Format-ByteSize {
    param([long]$Bytes)
    if ($Bytes -lt 1024) { return "$Bytes B" }
    if ($Bytes -lt 1MB) { return ("{0:N1} KB" -f ($Bytes / 1KB)) }
    if ($Bytes -lt 1GB) { return ("{0:N1} MB" -f ($Bytes / 1MB)) }
    return ("{0:N2} GB" -f ($Bytes / 1GB))
}

function Get-RemoteFileSize {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [int]$TimeoutMs = 10000
    )
    try {
        $req = [System.Net.WebRequest]::Create($Url)
        $req.Method = "HEAD"
        $req.Timeout = $TimeoutMs
        $resp = $req.GetResponse()
        try {
            if ($resp.ContentLength -gt 0) {
                return [long]$resp.ContentLength
            }
        } finally {
            $resp.Close()
        }
    } catch { }
    return [long]0
}

function Invoke-QuietDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$OutFile,
        [string]$Label = "",
        [long]$SizeBytes = -1,
        [scriptblock]$RequestFunc = $null
    )
    try {
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
    } catch { }
    if ($SizeBytes -lt 0 -and $null -eq $RequestFunc) {
        $SizeBytes = Get-RemoteFileSize -Url $Url
    }
    $what = if (-not [string]::IsNullOrWhiteSpace($Label)) { $Label } else { $Url }
    if ($SizeBytes -gt 0) {
        Write-Host "Downloading $what ($(Format-ByteSize -Bytes $SizeBytes))..." -ForegroundColor Cyan
    } else {
        Write-Host "Downloading $what..." -ForegroundColor Cyan
    }
    $oldProgress = $ProgressPreference
    try {
        $ProgressPreference = "SilentlyContinue"
        if ($null -ne $RequestFunc) {
            & $RequestFunc $Url $OutFile
        } else {
            Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
        }
    } finally {
        $ProgressPreference = $oldProgress
    }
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
        throw (New-Object System.OperationCanceledException("Download cancelled. Nothing was downloaded. Install Godot $ver manually or save its path in local-settings.json under godotPaths."))
    }

    New-Item -ItemType Directory -Path $dlDir -Force | Out-Null
    try {
        if ($null -eq $DownloadFunc) {
            $DownloadFunc = {
                param($u, $out)
                Invoke-QuietDownload -Url $u -OutFile $out -Label "Godot $ver ($flavor)"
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
        return "Git could not access $RepoUrl. Sign in to GitHub with Git Credential Manager or 'gh auth login', or check that your account has access to this repository, then try again."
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

function Write-GitErrorLog {
    param(
        [Parameter(Mandatory = $true)][string]$LogDir,
        [Parameter(Mandatory = $true)][string[]]$GitArgs,
        [string]$WorkingDirectory = "",
        [int]$ExitCode = -1,
        [string]$StdOut = "",
        [string]$StdErr = ""
    )
    if (-not (Test-Path -LiteralPath $LogDir)) {
        New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    }
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss-fff")
    $logPath = Join-Path $LogDir "git-error-$stamp.log"
    $lines = @(
        "Timestamp (UTC): $((Get-Date).ToUniversalTime().ToString('o'))",
        "WorkingDirectory: $WorkingDirectory",
        "Command: git $($GitArgs -join ' ')",
        "ExitCode: $ExitCode",
        "",
        "--- STDOUT ---",
        $StdOut,
        "",
        "--- STDERR ---",
        $StdErr
    )
    [System.IO.File]::WriteAllText($logPath, ($lines -join [Environment]::NewLine) + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    return $logPath
}

function Invoke-GitCapture {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string[]]$GitArgs,
        [string]$WorkingDirectory = "",
        [switch]$NoLongPaths,
        [switch]$StreamProgress,
        [scriptblock]$ProgressWriter = $null
    )
    $effectiveArgs = if ($NoLongPaths) { $GitArgs } else { @("-c", "core.longpaths=true") + $GitArgs }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $GitExe
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    # Prevent hanging on console username/password prompts while still allowing
    # Git Credential Manager's own GUI sign-in window to open.
    $psi.EnvironmentVariables["GIT_TERMINAL_PROMPT"] = "0"
    if (-not [string]::IsNullOrEmpty($WorkingDirectory)) {
        $psi.WorkingDirectory = $WorkingDirectory
    }
    # Quote each argument safely for both Windows PowerShell 5.1 and PowerShell 7+
    $quoted = $effectiveArgs | ForEach-Object {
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
    try { $null = $proc.Handle } catch { }

    $stdout = ""
    $stderr = ""
    if ($StreamProgress) {
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $errBuilder = New-Object System.Text.StringBuilder
        $lineBuf = New-Object System.Text.StringBuilder
        $buf = New-Object char[] 4096
        $lastPrinted = ""
        $lastPhase = ""
        $lastPrintAt = [DateTime]::UtcNow.AddSeconds(-10)
        $emitProgress = {
            param([string]$Text, [bool]$IsNewline)
            $seg = $Text.Trim()
            if ($seg.Length -eq 0 -or $seg -eq $lastPrinted) { return }
            $phase = ($seg -split ':')[0].Trim()
            $now = [DateTime]::UtcNow
            $shouldPrint = $IsNewline -or ($phase -ne $lastPhase) -or ($seg -match '\b100%\b|\bdone\b') -or (($now - $lastPrintAt).TotalMilliseconds -ge 1000)
            if ($shouldPrint) {
                $lastPrinted = $seg
                $lastPhase = $phase
                $lastPrintAt = $now
                if ($null -ne $ProgressWriter) {
                    & $ProgressWriter $seg
                } else {
                    Write-Host "  $seg" -ForegroundColor DarkGray
                }
            }
        }
        while (($n = $proc.StandardError.Read($buf, 0, $buf.Length)) -gt 0) {
            [void]$errBuilder.Append($buf, 0, $n)
            for ($i = 0; $i -lt $n; $i++) {
                $ch = $buf[$i]
                if ($ch -eq "`r" -or $ch -eq "`n") {
                    $txt = $lineBuf.ToString()
                    [void]$lineBuf.Clear()
                    & $emitProgress $txt ($ch -eq "`n")
                } else {
                    [void]$lineBuf.Append($ch)
                }
            }
        }
        if ($lineBuf.Length -gt 0) {
            & $emitProgress $lineBuf.ToString() $true
        }
        $proc.WaitForExit()
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $errBuilder.ToString()
    } else {
        # Drain stdout and stderr concurrently to avoid pipe buffer deadlocks.
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
    }
    return [PSCustomObject]@{
        ExitCode = $proc.ExitCode
        StdOut   = $stdout
        StdErr   = $stderr
        Args     = $effectiveArgs
    }
}

function Normalize-RepoUrl {
    param([Parameter(Mandatory = $true)][string]$Url)
    $u = $Url.Trim()
    if ($u -match '^file://(.*)$') {
        $rest = $Matches[1].Replace("\", "/").TrimEnd("/")
        if ($rest -match '^//([A-Za-z]:/.*)$') { $rest = "/" + $Matches[1] }
        elseif ($rest -notmatch '^/') { $rest = "/" + $rest }
        $u = "file://" + $rest
        if ($env:OS -eq "Windows_NT") { return $u.ToLowerInvariant() }
        return $u
    }
    if ($u -match '^(https?)://([^/]+)(/.*)?$') {
        $scheme = $Matches[1].ToLowerInvariant()
        $authority = $Matches[2].ToLowerInvariant()
        $path = [string]$Matches[3]
        $path = $path.TrimEnd("/")
        if ($path.EndsWith(".git", [System.StringComparison]::OrdinalIgnoreCase)) {
            $path = $path.Substring(0, $path.Length - 4)
        }
        return "${scheme}://${authority}${path}"
    }
    return $u.TrimEnd("/")
}

function Write-GitSignInHint {
    param([Parameter(Mandatory = $true)][string]$RepoUrl)
    if ($RepoUrl -match '^https://') {
        Write-Host "If prompted, a GitHub sign-in window may open (it may appear behind this window)." -ForegroundColor DarkGray
    }
}

function Write-TempCloneMarker {
    param(
        [Parameter(Mandatory = $true)][string]$StagingDir,
        [Parameter(Mandatory = $true)][string]$RepoUrl
    )
    $markerPath = Join-Path $StagingDir "vs-play-local-clone.marker"
    $lines = @(
        "managed-by=godot/play-local",
        "purpose=temp-clone",
        "repo-url=$RepoUrl"
    )
    [System.IO.File]::WriteAllText($markerPath, ($lines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Test-TempCloneMarker {
    param([Parameter(Mandatory = $true)][string]$StagingDir)
    if (Test-IsReparsePoint -Path $StagingDir) { return $false }
    if (-not (Test-Path -LiteralPath $StagingDir -PathType Container)) { return $false }
    $markerPath = Join-Path $StagingDir "vs-play-local-clone.marker"
    if (Test-IsReparsePoint -Path $markerPath) { return $false }
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return $false }
    $lines = @(Get-Content -LiteralPath $markerPath -Encoding UTF8)
    return (($lines -contains "managed-by=godot/play-local") -and ($lines -contains "purpose=temp-clone"))
}

function Remove-OwnedTempClones {
    param(
        [Parameter(Mandatory = $true)][string]$ParentDir,
        [Parameter(Mandatory = $true)][string]$RepoLeaf
    )
    if (-not (Test-Path -LiteralPath $ParentDir -PathType Container)) { return }
    $pattern = "$RepoLeaf.tmp.*"
    $candidates = @(Get-ChildItem -LiteralPath $ParentDir -Directory -Filter $pattern -Force -ErrorAction SilentlyContinue)
    foreach ($dir in $candidates) {
        if (Test-TempCloneMarker -StagingDir $dir.FullName) {
            Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Write-LauncherRepoMarker {
    param(
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [Parameter(Mandatory = $true)][string]$RepoUrl
    )
    $gitDir = Join-Path $RepoDir ".git"
    $markerPath = Join-Path $gitDir "vs-play-local.marker"
    $lines = @(
        "managed-by=godot/play-local",
        "repo-url=$RepoUrl"
    )
    [System.IO.File]::WriteAllText($markerPath, ($lines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Test-LauncherRepoMarker {
    param([Parameter(Mandatory = $true)][string]$RepoDir)
    $markerPath = Join-Path (Join-Path $RepoDir ".git") "vs-play-local.marker"
    if (Test-IsReparsePoint -Path $markerPath) { return $false }
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return $false }
    $lines = @(Get-Content -LiteralPath $markerPath -Encoding UTF8)
    return ($lines -contains "managed-by=godot/play-local")
}

function Get-BlockingDirtyEntries {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$PorcelainZ)
    $blocking = New-Object System.Collections.Generic.List[string]
    if ([string]::IsNullOrEmpty($PorcelainZ)) { return $blocking.ToArray() }
    $parts = $PorcelainZ.Split([char]0)
    $i = 0
    while ($i -lt $parts.Length) {
        $entry = $parts[$i]
        $i++
        if ($entry.Length -lt 4) { continue }
        $status = $entry.Substring(0, 2)
        $path = $entry.Substring(3)
        # Rename/copy entries emit an extra NUL-terminated original path right after.
        if ($status[0] -eq 'R' -or $status[0] -eq 'C' -or $status[1] -eq 'R' -or $status[1] -eq 'C') {
            $i++
        }
        # Untracked .uid / .import files generated by Godot import must not block updates.
        if ($status -eq "??" -and $path -match '\.(uid|import)$') {
            continue
        }
        [void]$blocking.Add("$status $path")
    }
    return $blocking.ToArray()
}

function Get-PlaytestAddonVersion {
    param([Parameter(Mandatory = $true)][string]$RepoDir)
    $cfgPath = Join-Path (Join-Path (Join-Path $RepoDir "addons") "vs_playtest") "plugin.cfg"
    if (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) {
        return $null
    }
    $lines = @(Get-Content -LiteralPath $cfgPath -Encoding UTF8)
    $inPlugin = $false
    foreach ($raw in $lines) {
        $line = $raw.Trim()
        if ($line -match '^\[([^\]]+)\]$') {
            $inPlugin = ($Matches[1].Trim().ToLowerInvariant() -eq "plugin")
            continue
        }
        if ($inPlugin -and $line -match '^version\s*=\s*"?([^"\r\n#;]+)"?\s*$') {
            return $Matches[1].Trim()
        }
    }
    return ""
}

function Compare-PlaytestVersion {
    param(
        [Parameter(Mandatory = $true)][string]$Actual,
        [Parameter(Mandatory = $true)][string]$Expected
    )
    $pat = '^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$'
    if ($Actual.Trim() -notmatch $pat) { return $null }
    $aMaj = [int]$Matches[1]; $aMin = [int]$Matches[2]
    $aPat = if ($Matches[3]) { [int]$Matches[3] } else { 0 }
    $aPre = [string]$Matches[4]

    if ($Expected.Trim() -notmatch $pat) { return $null }
    $eMaj = [int]$Matches[1]; $eMin = [int]$Matches[2]
    $ePat = if ($Matches[3]) { [int]$Matches[3] } else { 0 }
    $ePre = [string]$Matches[4]

    if ($aMaj -ne $eMaj) { return [Math]::Sign($aMaj - $eMaj) }
    if ($aMin -ne $eMin) { return [Math]::Sign($aMin - $eMin) }
    if ($aPat -ne $ePat) { return [Math]::Sign($aPat - $ePat) }
    if ($aPre -eq $ePre) { return 0 }
    if ([string]::IsNullOrEmpty($aPre)) { return 1 }
    if ([string]::IsNullOrEmpty($ePre)) { return -1 }

    $aIds = $aPre.Split('.')
    $eIds = $ePre.Split('.')
    $count = [Math]::Min($aIds.Count, $eIds.Count)
    for ($i = 0; $i -lt $count; $i++) {
        $ai = $aIds[$i]; $ei = $eIds[$i]
        $aNum = 0; $eNum = 0
        $aIsNum = [int]::TryParse($ai, [ref]$aNum)
        $eIsNum = [int]::TryParse($ei, [ref]$eNum)
        if ($aIsNum -and $eIsNum) {
            if ($aNum -ne $eNum) { return [Math]::Sign($aNum - $eNum) }
        } elseif ($aIsNum) {
            return -1
        } elseif ($eIsNum) {
            return 1
        } else {
            $c = [string]::Compare($ai, $ei, [System.StringComparison]::Ordinal)
            if ($c -ne 0) { return [Math]::Sign($c) }
        }
    }
    return [Math]::Sign($aIds.Count - $eIds.Count)
}

function Assert-PlaytestAddonReady {
    param(
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [Parameter(Mandatory = $true)][string]$Branch,
        [string]$ExpectedVersion = "",
        [string]$DefaultBranch = ""
    )
    $ver = Get-PlaytestAddonVersion -RepoDir $RepoDir
    if ($null -eq $ver) {
        $hint = if (-not [string]::IsNullOrWhiteSpace($DefaultBranch)) { " (default branch with playtest: '$DefaultBranch')" } else { "" }
        throw "Branch '$Branch' is missing addons/vs_playtest/plugin.cfg. Choose a branch that includes the VS Playtest addon$hint."
    }
    if ([string]::IsNullOrWhiteSpace($ver)) {
        throw "Branch '$Branch' has addons/vs_playtest/plugin.cfg, but no version number was found in its [plugin] section."
    }
    Write-Host "VS Playtest tool version: v$ver (branch '$Branch')" -ForegroundColor Cyan
    if (-not [string]::IsNullOrWhiteSpace($ExpectedVersion)) {
        $cmp = Compare-PlaytestVersion -Actual $ver -Expected $ExpectedVersion
        if ($null -eq $cmp) {
            throw "Branch '$Branch' has VS Playtest version '$ver', which could not be compared with expected version '$ExpectedVersion'."
        }
        if ($cmp -lt 0) {
            throw "Branch '$Branch' has VS Playtest v$ver, which is older than the expected v$ExpectedVersion. Update branch '$Branch' or pick a newer branch before launching."
        }
    }
    return $ver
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
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [string]$LogDir = "",
        [scriptblock]$ProgressWriter = $null
    )
    if (-not (Test-BranchName -Name $Branch)) {
        throw "Invalid branch name '$Branch'."
    }
    $RepoUrl = Assert-SafeRepoUrl -Url $RepoUrl
    if ([string]::IsNullOrWhiteSpace($LogDir)) {
        $LogDir = Join-Path (Split-Path -Parent $RepoDir) "logs"
    }

    $parent = Split-Path -Parent $RepoDir
    if (Test-IsReparsePoint -Path $parent) {
        throw "Refusing to use $RepoDir because parent folder $parent is a junction or symlink."
    }
    if (Test-IsReparsePoint -Path $RepoDir) {
        throw "Refusing to use $RepoDir because it is a junction or symlink."
    }
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }

    $throwGitFailure = {
        param($Result, [string]$WorkDir)
        $logPath = Write-GitErrorLog -LogDir $LogDir -GitArgs $Result.Args -WorkingDirectory $WorkDir -ExitCode $Result.ExitCode -StdOut $Result.StdOut -StdErr $Result.StdErr
        $msg = Format-GitErrorMessage -RepoUrl $RepoUrl -Branch $Branch -Stderr $Result.StdErr
        throw "$msg Full error log: $logPath"
    }

    $gitDir = Join-Path $RepoDir ".git"
    $repoLeaf = Split-Path -Leaf $RepoDir
    if (-not (Test-Path -LiteralPath $gitDir)) {
        if ((Test-Path -LiteralPath $RepoDir) -and @(Get-ChildItem -LiteralPath $RepoDir -Force -ErrorAction SilentlyContinue).Count -gt 0) {
            throw "Launcher folder $RepoDir already exists and is not a git clone. Move or rename it so the launcher does not touch your files."
        }
        Remove-OwnedTempClones -ParentDir $parent -RepoLeaf $repoLeaf
        $stagingDir = Join-Path $parent ("$repoLeaf.tmp." + [System.Guid]::NewGuid().ToString("N").Substring(0, 12))
        $stagingRepo = Join-Path $stagingDir "r"
        Write-Host "Cloning $RepoUrl (branch '$Branch') into launcher folder $RepoDir ..." -ForegroundColor Cyan
        Write-GitSignInHint -RepoUrl $RepoUrl
        New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
        try {
            Write-TempCloneMarker -StagingDir $stagingDir -RepoUrl $RepoUrl
            $clone = Invoke-GitCapture -GitExe $GitExe -GitArgs @("clone", "--progress", "--branch", $Branch, "--single-branch", "--", $RepoUrl, $stagingRepo) -StreamProgress -ProgressWriter $ProgressWriter
            if ($clone.ExitCode -ne 0) {
                & $throwGitFailure $clone $parent
            }
            Write-LauncherRepoMarker -RepoDir $stagingRepo -RepoUrl $RepoUrl
            if ((Test-Path -LiteralPath $RepoDir -PathType Container) -and -not (Test-IsReparsePoint -Path $RepoDir)) {
                if (@(Get-ChildItem -LiteralPath $RepoDir -Force -ErrorAction SilentlyContinue).Count -eq 0) {
                    Remove-Item -LiteralPath $RepoDir -Force
                }
            }
            Move-Item -LiteralPath $stagingRepo -Destination $RepoDir
        } finally {
            if ((Test-Path -LiteralPath $stagingDir) -and -not (Test-IsReparsePoint -Path $stagingDir)) {
                Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        return
    }

    # Existing folder: verify it is a standalone launcher-owned clone whose origin matches repoUrl.
    if (Test-IsReparsePoint -Path $gitDir) {
        throw "Refusing to use $RepoDir because its .git entry is a junction or symlink."
    }
    if (-not (Test-Path -LiteralPath $gitDir -PathType Container)) {
        throw "Refusing to use $RepoDir because its .git is not a standalone repository directory."
    }
    if (-not (Test-LauncherRepoMarker -RepoDir $RepoDir)) {
        throw "Refusing to use $RepoDir because it was not created by godot/play-local (missing marker). If an earlier clone was interrupted, delete $RepoDir and run again; otherwise move or rename it so the launcher does not touch your files."
    }
    $origin = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("remote", "get-url", "origin")
    if ($origin.ExitCode -ne 0) {
        & $throwGitFailure $origin $RepoDir
    }
    $actualOrigin = $origin.StdOut.Trim()
    if ((Normalize-RepoUrl -Url $actualOrigin) -ne (Normalize-RepoUrl -Url $RepoUrl)) {
        throw "Refusing to use $RepoDir because its origin ('$actualOrigin') does not match expected '$RepoUrl'."
    }

    # Never reset, clean, or overwrite local edits. Untracked .uid/.import files are allowed.
    $dirty = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("status", "--porcelain", "-uall", "-z")
    if ($dirty.ExitCode -ne 0) {
        & $throwGitFailure $dirty $RepoDir
    }
    $blocking = @(Get-BlockingDirtyEntries -PorcelainZ $dirty.StdOut)
    if ($blocking.Count -gt 0) {
        $preview = ($blocking | Select-Object -First 5) -join ", "
        throw "The launcher's own copy at $RepoDir has uncommitted changes ($preview). Clean or move those changes yourself and run this launcher again (the launcher never resets or wipes files)."
    }

    Write-Host "Updating launcher copy on branch '$Branch'..." -ForegroundColor Cyan
    Write-GitSignInHint -RepoUrl $RepoUrl
    $fetch = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("fetch", "--progress", "origin", "refs/heads/${Branch}:refs/remotes/origin/${Branch}") -StreamProgress -ProgressWriter $ProgressWriter
    if ($fetch.ExitCode -ne 0) {
        & $throwGitFailure $fetch $RepoDir
    }

    $hasLocal = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("show-ref", "--verify", "--quiet", "refs/heads/$Branch")
    if ($hasLocal.ExitCode -eq 0) {
        $sw = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("checkout", $Branch, "--")
        if ($sw.ExitCode -ne 0) {
            & $throwGitFailure $sw $RepoDir
        }
        $ff = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("merge", "--ff-only", "refs/remotes/origin/$Branch")
        if ($ff.ExitCode -ne 0) {
            $logPath = Write-GitErrorLog -LogDir $LogDir -GitArgs $ff.Args -WorkingDirectory $RepoDir -ExitCode $ff.ExitCode -StdOut $ff.StdOut -StdErr $ff.StdErr
            throw "Branch '$Branch' in $RepoDir has diverged from origin/$Branch. The launcher will not force-reset it; delete $RepoDir if you want a fresh copy. Full error log: $logPath"
        }
    } else {
        $co = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("checkout", "-b", $Branch, "--no-track", "refs/remotes/origin/$Branch")
        if ($co.ExitCode -ne 0) {
            & $throwGitFailure $co $RepoDir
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

function Wait-KeyPressToClose {
    Write-Host ""
    Write-Host "Press any key to close..." -NoNewline
    try {
        [void][Console]::ReadKey($true)
        Write-Host ""
    } catch {
        Write-Host ""
        [void](Read-Host)
    }
}

function Get-RepoHeadCommit {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string]$RepoDir
    )
    if (-not (Test-Path -LiteralPath (Join-Path $RepoDir ".git"))) { return "" }
    $res = Invoke-GitCapture -GitExe $GitExe -WorkingDirectory $RepoDir -GitArgs @("rev-parse", "HEAD")
    if ($res.ExitCode -ne 0) { return "" }
    return $res.StdOut.Trim()
}

function Get-ImportMarkerPath {
    param([Parameter(Mandatory = $true)][string]$RepoDir)
    return (Join-Path (Join-Path $RepoDir ".godot") "vs-play-local-import.marker")
}

function Read-ImportMarkerCommit {
    param([Parameter(Mandatory = $true)][string]$RepoDir)
    $markerPath = Get-ImportMarkerPath -RepoDir $RepoDir
    if (Test-IsReparsePoint -Path $markerPath) { return $null }
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return $null }
    $lines = @(Get-Content -LiteralPath $markerPath -Encoding UTF8)
    if ($lines -notcontains "managed-by=godot/play-local") { return $null }
    foreach ($line in $lines) {
        if ($line -match '^commit=(.*)$') {
            return $Matches[1].Trim()
        }
    }
    return ""
}

function Write-ImportMarker {
    param(
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [string]$CommitSha = ""
    )
    $godotDir = Join-Path $RepoDir ".godot"
    if (-not (Test-Path -LiteralPath $godotDir -PathType Container)) {
        New-Item -ItemType Directory -Path $godotDir -Force | Out-Null
    }
    $markerPath = Get-ImportMarkerPath -RepoDir $RepoDir
    $lines = @(
        "managed-by=godot/play-local",
        "commit=$($CommitSha.Trim())"
    )
    [System.IO.File]::WriteAllText($markerPath, ($lines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Invoke-GodotImportIfNeeded {
    param(
        [Parameter(Mandatory = $true)][string]$GodotExe,
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [string]$CommitSha = "",
        [int]$TimeoutSec = 600,
        [string[]]$ConsoleCandidates = @()
    )
    $normalizedCommit = $CommitSha.Trim()
    $recordedCommit = Read-ImportMarkerCommit -RepoDir $RepoDir
    if ($null -ne $recordedCommit -and $recordedCommit -eq $normalizedCommit) {
        return $false
    }
    $markerPath = Get-ImportMarkerPath -RepoDir $RepoDir
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
        Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
    }
    $importExe = Resolve-GodotConsoleExe -GuiExePath $GodotExe -ConsoleCandidates $ConsoleCandidates
    if ($null -eq $recordedCommit) {
        Write-Host "First run: importing game assets (this can take a minute or two)..." -ForegroundColor Cyan
    } else {
        Write-Host "Game updated; re-importing changed assets..." -ForegroundColor Cyan
    }
    $proc = $null
    try {
        $argStr = "--headless --path `"$RepoDir`" --editor --import"
        $proc = Start-Process -FilePath $importExe -ArgumentList $argStr -NoNewWindow -PassThru
        # Read Handle right after Start-Process so ExitCode is populated on Windows PowerShell 5.1.
        try { $null = $proc.Handle } catch { }
        $finished = $proc.WaitForExit($TimeoutSec * 1000)
        if (-not $finished) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
            throw "Godot asset import timed out after $TimeoutSec seconds. Run the launcher again or inspect the game folder."
        }
        $proc.WaitForExit()
        if ($proc.ExitCode -ne 0) {
            throw "Godot asset import failed with exit code $($proc.ExitCode)."
        }
        Write-ImportMarker -RepoDir $RepoDir -CommitSha $normalizedCommit
        return $true
    } finally {
        if ($null -ne $proc -and -not $proc.HasExited) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
}

function Get-GamePidFilePath {
    param([Parameter(Mandatory = $true)][string]$RepoDir)
    return (Join-Path (Split-Path -Parent $RepoDir) ".game-running.pid")
}

function Test-CommandLineTargetsRepo {
    param(
        [Parameter(Mandatory = $false)][AllowEmptyString()][string]$CommandLine = "",
        [Parameter(Mandatory = $true)][string]$RepoDir
    )
    if ([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($RepoDir)) {
        return $false
    }
    $normTarget = [System.IO.Path]::GetFullPath($RepoDir).Replace("/", "\").TrimEnd("\")
    $normCmd = $CommandLine.Replace("/", "\")
    $cmpOpt = if ($env:OS -eq "Windows_NT") { [System.Text.RegularExpressions.RegexOptions]::IgnoreCase } else { [System.Text.RegularExpressions.RegexOptions]::None }
    $escaped = [regex]::Escape($normTarget)
    $pattern = '(?:^|\s)--path(?:\s+|=)(?:"' + $escaped + '\\?"|' + $escaped + '\\?(?=\s|$))'
    return [regex]::IsMatch($normCmd, $pattern, $cmpOpt)
}

function Get-RunningGameProcess {
    param(
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [string]$PidFile = "",
        [scriptblock]$ProcessListProvider = $null,
        [scriptblock]$ProcessByIdProvider = $null
    )
    if ([string]::IsNullOrWhiteSpace($PidFile)) {
        $PidFile = Get-GamePidFilePath -RepoDir $RepoDir
    }
    if (Test-Path -LiteralPath $PidFile -PathType Leaf) {
        $stale = $true
        try {
            $meta = (Get-Content -LiteralPath $PidFile -Raw -Encoding UTF8) | ConvertFrom-Json
            $savedPid = [int](Get-ObjProp -Obj $meta -Name "pid" -Default 0)
            $savedTicks = [long](Get-ObjProp -Obj $meta -Name "startTimeTicks" -Default 0)
            $savedName = [string](Get-ObjProp -Obj $meta -Name "processName" -Default "")
            if ($savedPid -gt 0 -and $savedPid -ne $PID) {
                $proc = if ($null -ne $ProcessByIdProvider) {
                    & $ProcessByIdProvider $savedPid
                } else {
                    Get-Process -Id $savedPid -ErrorAction SilentlyContinue
                }
                if ($null -ne $proc) {
                    $aliveMatch = $true
                    if (-not [string]::IsNullOrWhiteSpace($savedName)) {
                        $actualName = [string](Get-ObjProp -Obj $proc -Name "ProcessName" -Default "")
                        if (-not [string]::IsNullOrWhiteSpace($actualName) -and -not $actualName.Equals($savedName, [System.StringComparison]::OrdinalIgnoreCase)) {
                            $aliveMatch = $false
                        }
                    }
                    if ($aliveMatch -and $savedTicks -gt 0) {
                        try {
                            $actualTicks = $proc.StartTime.ToUniversalTime().Ticks
                            if ($actualTicks -ne $savedTicks) { $aliveMatch = $false }
                        } catch { }
                    }
                    if ($aliveMatch) {
                        $stale = $false
                        return [PSCustomObject]@{
                            Id   = $savedPid
                            Name = [string](Get-ObjProp -Obj $proc -Name "ProcessName" -Default "Godot")
                        }
                    }
                }
            }
        } catch { }
        if ($stale) {
            Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
        }
    }

    $procs = $null
    if ($null -ne $ProcessListProvider) {
        $procs = @(& $ProcessListProvider)
    } elseif ($env:OS -eq "Windows_NT") {
        try {
            $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name LIKE '%godot%' OR Name LIKE '%Godot%'" -ErrorAction Stop)
        } catch {
            $procs = @()
        }
    }
    if ($null -ne $procs) {
        foreach ($p in $procs) {
            $procId = [int](Get-ObjProp -Obj $p -Name "ProcessId" -Default 0)
            if ($procId -le 0 -or $procId -eq $PID) { continue }
            $cmdLine = [string](Get-ObjProp -Obj $p -Name "CommandLine" -Default "")
            if (Test-CommandLineTargetsRepo -CommandLine $cmdLine -RepoDir $RepoDir) {
                return [PSCustomObject]@{
                    Id   = $procId
                    Name = [string](Get-ObjProp -Obj $p -Name "Name" -Default "Godot")
                }
            }
        }
    }
    return $null
}

function Start-GodotGameWindow {
    param(
        [Parameter(Mandatory = $true)][string]$GodotExe,
        [Parameter(Mandatory = $true)][string]$RepoDir,
        [string]$WindowSize = "1280x720",
        [string]$LogDir = "",
        [string]$PidFile = ""
    )
    if (-not (Test-WindowSize -Size $WindowSize)) {
        throw "Invalid windowSize '$WindowSize' in games.json (expected WIDTHxHEIGHT, e.g. 1280x720)."
    }
    if ([string]::IsNullOrWhiteSpace($LogDir)) {
        $LogDir = Join-Path (Split-Path -Parent $RepoDir) "logs"
    }
    if ([string]::IsNullOrWhiteSpace($PidFile)) {
        $PidFile = Get-GamePidFilePath -RepoDir $RepoDir
    }
    if (-not (Test-Path -LiteralPath $LogDir -PathType Container)) {
        New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    }
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss-fff")
    $gameLogPath = Join-Path $LogDir "game-$stamp.log"
    $argList = "--path `"$RepoDir`" --windowed --log-file `"$gameLogPath`""
    if (-not [string]::IsNullOrWhiteSpace($WindowSize)) {
        $argList = "$argList --resolution $WindowSize"
    }
    Write-Host "Starting game window... (close the game window when you are done)" -ForegroundColor Green
    $proc = $null
    $wrotePid = $false
    try {
        $proc = Start-Process -FilePath $GodotExe -ArgumentList $argList -WorkingDirectory $RepoDir -PassThru
        # Read Handle right after Start-Process so ExitCode is populated on Windows PowerShell 5.1.
        try { $null = $proc.Handle } catch { }
        try {
            $startTicks = [long]0
            try { $startTicks = $proc.StartTime.ToUniversalTime().Ticks } catch { }
            $pidMeta = [PSCustomObject]@{
                pid            = $proc.Id
                repoDir        = $RepoDir
                processName    = [string]$proc.ProcessName
                startTimeTicks = $startTicks
            } | ConvertTo-Json -Compress
            $pidParent = Split-Path -Parent $PidFile
            if (-not [string]::IsNullOrEmpty($pidParent) -and -not (Test-Path -LiteralPath $pidParent -PathType Container)) {
                New-Item -ItemType Directory -Path $pidParent -Force | Out-Null
            }
            [System.IO.File]::WriteAllText($PidFile, $pidMeta + "`n", (New-Object System.Text.UTF8Encoding($false)))
            $wrotePid = $true
        } catch { }
        $proc.WaitForExit()
        $exitCode = $proc.ExitCode
        if ($null -ne $exitCode -and $exitCode -ne 0) {
            if (-not (Test-Path -LiteralPath $gameLogPath -PathType Leaf)) {
                $lines = @(
                    "Timestamp (UTC): $((Get-Date).ToUniversalTime().ToString('o'))",
                    "Executable: $GodotExe",
                    "RepoDir: $RepoDir",
                    "Arguments: $argList",
                    "ExitCode: $exitCode"
                )
                [System.IO.File]::WriteAllText($gameLogPath, ($lines -join [Environment]::NewLine) + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
            }
            throw "Game crashed (exit code $exitCode). Log: $gameLogPath"
        }
    } finally {
        if ($null -ne $proc -and -not $proc.HasExited) {
            Write-Host "Closing game process..." -ForegroundColor Yellow
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
        if ($wrotePid -and (Test-Path -LiteralPath $PidFile -PathType Leaf)) {
            Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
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
    $logDir = Join-Path $RootDir "logs"

    $cfg = Load-GamesConfig -Path $ConfigPath
    $entry = Resolve-GameEntry -Config $cfg -GameId $Game
    $gameId = [string](Get-ObjProp -Obj $entry -Name "id" -Default $Game)
    if ([string]::IsNullOrWhiteSpace($gameId)) {
        $gameId = [string](Get-ObjProp -Obj $cfg -Name "defaultGame")
    }
    $gameName = [string](Get-ObjProp -Obj $entry -Name "name" -Default $gameId)
    $defaultBranch = [string](Get-ObjProp -Obj $entry -Name "defaultBranch" -Default "main")
    $minPlaytestVer = [string](Get-ObjProp -Obj $entry -Name "minPlaytestVersion" -Default "")
    $consoleCandidates = @(Get-ObjProp -Obj $entry -Name "godotConsoleCandidates" -Default @())
    $settings = Load-LocalSettings -Path $SettingsPath

    $chosenBranch = $Branch.Trim()
    if ([string]::IsNullOrEmpty($chosenBranch)) {
        $savedBranches = Get-ObjProp -Obj $settings -Name "gameBranches"
        $chosenBranch = [string](Get-ObjProp -Obj $savedBranches -Name $gameId -Default "")
    }
    if ([string]::IsNullOrEmpty($chosenBranch)) {
        $chosenBranch = $defaultBranch
    }
    if (-not (Test-BranchName -Name $chosenBranch)) {
        throw "Invalid branch name '$chosenBranch'."
    }

    Write-Host "=== VibeSquad Play Local: $gameName ($chosenBranch) ===" -ForegroundColor Cyan

    $repoDir = Join-Path (Join-Path $RootDir "games") (Join-Path $gameId "repo")
    $pidFile = Get-GamePidFilePath -RepoDir $repoDir
    $running = Get-RunningGameProcess -RepoDir $repoDir -PidFile $pidFile
    if ($null -ne $running) {
        throw (New-Object System.OperationCanceledException("$gameName is already running from this launcher folder (process $($running.Id)). Close the game window and try again."))
    }

    $resolvedUrl = Resolve-ServerUrl -Settings $settings -SettingsPath $SettingsPath -Override $ServerUrl
    $gitExe = Resolve-GitExe
    $repoUrl = Resolve-GameRepoUrl -GameId $gameId -GameName $gameName -GameEntry $entry -Settings $settings -SettingsPath $SettingsPath -RepoDir $repoDir -GitExe $gitExe

    $godotExe = Find-MatchingGodot -GameEntry $entry -Settings $settings -RootDir $RootDir -ExplicitPath $GodotPath -SettingsPath $SettingsPath
    if ([string]::IsNullOrEmpty($godotExe)) {
        $godotExe = Install-PortableGodot -GameEntry $entry -RootDir $RootDir
    } else {
        Write-Host "Using Godot: $godotExe" -ForegroundColor Green
    }

    Sync-GameCheckout -GitExe $gitExe -RepoUrl $repoUrl -Branch $chosenBranch -RepoDir $repoDir -LogDir $logDir

    $null = Assert-PlaytestAddonReady -RepoDir $repoDir -Branch $chosenBranch -ExpectedVersion $minPlaytestVer -DefaultBranch $defaultBranch

    $savedTeams = Get-ObjProp -Obj $settings -Name "teamIds"
    $teamId = [string](Get-ObjProp -Obj $savedTeams -Name $gameId -Default "")
    if ([string]::IsNullOrWhiteSpace($teamId)) {
        $teamId = [string](Get-ObjProp -Obj $entry -Name "teamId" -Default "")
    }
    Write-PlaytestOverride -RepoDir $repoDir -ServerUrl $resolvedUrl -TeamId $teamId

    $headSha = Get-RepoHeadCommit -GitExe $gitExe -RepoDir $repoDir
    $null = Invoke-GodotImportIfNeeded -GodotExe $godotExe -RepoDir $repoDir -CommitSha $headSha -TimeoutSec $ImportTimeoutSec -ConsoleCandidates $consoleCandidates
    if (-not $SkipLaunch) {
        $windowSize = [string](Get-ObjProp -Obj $entry -Name "windowSize" -Default "1280x720")
        Start-GodotGameWindow -GodotExe $godotExe -RepoDir $repoDir -WindowSize $windowSize -LogDir $logDir -PidFile $pidFile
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
        if ($_.Exception -is [System.OperationCanceledException]) {
            Write-Host ""
            Write-Host $_.Exception.Message -ForegroundColor Yellow
            if (-not $NoPause) {
                Wait-KeyPressToClose
            }
            exit 0
        }
        Write-Host ""
        Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
        if (-not $NoPause) {
            Wait-KeyPressToClose
        }
        exit 1
    }
}
