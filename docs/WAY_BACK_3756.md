# Runtime dependency recovery on Windows

These steps are for developer checkouts that sync to a Windows runtime. For the
runtime junction migration and downgrade, see the companion
`docs/lanes/bug-chaser/WAY_BACK_3756.md` on the migration branch.

1. If a dependency upgrade reports `EPERM` or `EBUSY`, let the sync finish
   handling the failure. When the old package could not be moved aside, a clean
   rollback keeps the previous dependencies and lock stamp in place. No manual
   repair is needed if the sync reports only the lock error and the incomplete
   marker is absent.
2. Stop the VibeSquad server and runner gracefully using the controls that
   launched them. Wait for both to exit and pause anything that restarts them.
   If another process still holds the named package open, close it as well.
3. Inspect the runtime in PowerShell. Use the same runtime override, if set,
   that the failed sync used.

   ```powershell
   $runtime = if ($env:VIBESQUAD_RUNTIME_DIR) { $env:VIBESQUAD_RUNTIME_DIR } else {
     Join-Path $env:LOCALAPPDATA 'VibeSquad\runtime'
   }
   $modules = Join-Path $runtime 'node_modules'
   Get-Item -LiteralPath $modules -Force | Select-Object FullName, LinkType, Target
   Test-Path -LiteralPath (Join-Path $modules '.vs-deps-incomplete')
   Get-ChildItem -Path (Join-Path $runtime '.vs-nm-*') -Force |
     Select-Object Name, LinkType, Target
   ```

4. With both processes stopped, rerun the same sync for the same target commit
   from the developer checkout. If a previous interruption left
   `.vs-deps-incomplete`, leave it in place so the retry rebuilds the dependency
   state. If `node_modules` is missing and a `.vs-nm-old-*` junction or
   `.vs-nm-prev-*` directory exists, use the migration note's Windows
   instructions to restore the verified backup first. Never recursively delete
   a junction. Preserve the backups if the sync reports a rollback failure.
5. Verify that the sync succeeded and that `.vs-deps-incomplete` is absent.
   Start VibeSquad normally.
