# Trust telemetry

## Presentation preference contract

Run `node scripts/audit-trust.mjs --prefs` for preference candidates. The default window starts December 1, 2026 UTC. `--since` and `--until` select another window, and `--json` returns the same candidates as structured data.

The miner joins owner inputs to the current Haiku cache by agent ID and input sequence. It groups cached presentation failures by clarify, reformat, and missing-options. Each group counts distinct input events and needs two distinct readable excerpts after redaction. The output ranks groups by evidence count and shows at most five. Each candidate includes two excerpts of at most 60 characters. Cache misses, stale labels, and other feedback such as perspective requests and bug reports are excluded. The run reads local data without calling the labeler model or writing to the cache.

The @per lead can file one Decision Desk card per candidate with a rule title, proposed wording, a lean, and alternatives. After owner confirmation, the lead saves the approved rule with `vs lesson add "<title>" "<rule>" --category presentation`. Lessons apply across projects. The @structured-proposals renderer reads `vs lesson list presentation` for presentation defaults.
