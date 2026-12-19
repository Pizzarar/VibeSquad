# B4 watch: 16,000-directory benchmark

`npm run test:studio-watch` (`node --test test/storybook-studio-watch.bench.mjs`). Each run was alone in the foreground on the Linux dev box (Node, ext4 home, hermetic TMPDIR), on 2026-12-19 between 04:52 and 04:56 UTC (11:52 PM to 11:56 PM ET on 12-18).

Each run builds a fresh fixture of 16,000 directories under `studio/assets`. `coldLoadMs` is the first `index` request: the baseline watch scan plus the full build. `editToRefreshMs`, in order:

1. Warm edit 1
2. Warm edit 2
3. Warm edit 3
4. Create `assets/d7/added.txt` after `clearStudioCache()`
5. Delete the same file

Before each write, the bench waits until the long poll is parked on the watch entry (`_gitWatchWaiterCount() === 1`). It then asserts `changed === true` and a time under 3000 ms for every case.

## Final code (debounce 0 for the scoped Studio poll)

```
{"dirs":16000,"coldLoadMs":1460,"editToRefreshMs":[1420,816,826,1347,821]}
{"dirs":16000,"coldLoadMs":1618,"editToRefreshMs":[1347,845,811,1360,830]}
{"dirs":16000,"coldLoadMs":1470,"editToRefreshMs":[1414,796,871,1374,831]}
```

All three passed (`# pass 1`, `# fail 0`). The maximum was a cold load of 1618 ms and an edit of 1420 ms.

## Earlier runs on f7dc8329 code (bench attach fix only, debounce 150 ms)

The first three ran back to back. The next six were a tail check while other agents loaded the box.

```
{"dirs":16000,"coldLoadMs":2745,"editToRefreshMs":[1752,1022,1013,2826,1105]}
{"dirs":16000,"coldLoadMs":2448,"editToRefreshMs":[1809,1050,1054,2199,1057]}
{"dirs":16000,"coldLoadMs":2600,"editToRefreshMs":[1980,996,1028,2212,1108]}
{"dirs":16000,"coldLoadMs":2117,"editToRefreshMs":[1740,932,1024,1875,976]}
{"dirs":16000,"coldLoadMs":1705,"editToRefreshMs":[993,804,843,1376,841]}
{"dirs":16000,"coldLoadMs":1519,"editToRefreshMs":[1555,839,832,1362,843]}
{"dirs":16000,"coldLoadMs":1507,"editToRefreshMs":[1627,797,833,1384,831]}
{"dirs":16000,"coldLoadMs":1607,"editToRefreshMs":[1549,835,807,1539,868]}
{"dirs":16000,"coldLoadMs":1478,"editToRefreshMs":[1538,800,841,1355,869]}
```

All nine passed. The worst values were a cold load of 2745 ms and an edit of 2826 ms (the create after a cache clear), both in the first, most loaded run.

## Where the time goes (instrumented run, not committed)

| Phase | Time |
| --- | --- |
| Cold scan on fresh directories | ~1250 ms (directories changed less than 1 s ago are not listing-cached) |
| Full build without listings | ~620 ms |
| Second scan, filling the remaining listings | ~740 ms |
| Steady-state scan | ~315 ms |
| Steady-state build with listings | ~160 ms |
| Scoped poll interval | 600 ms between scans |

The worst case for an edit is a write that lands just after a scan starts: that scan, then the 600 ms interval, then the next scan, then the build. After `clearStudioCache()` both scans are cold, which explains the 2826 ms outlier under load.

Risk: the owner's Windows PC (NTFS, Defender) may scan more slowly than this box. Confirm the numbers there during the DONECHECK_V3 sign-off.
