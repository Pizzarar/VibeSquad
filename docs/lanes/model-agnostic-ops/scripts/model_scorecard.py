#!/usr/bin/env python3
"""S2 model scorecard (docs/PLAN_MODEL_ROUTING_STUDY_1212.md block S2).

Re-run:  python3 -I docs/lanes/model-agnostic-ops/scripts/model_scorecard.py [--home ~/.vibesquad] [--json out.json]
Prints markdown tables (model x role) to stdout. Read-only: never writes under --home.

Sources (all under --home, default ~/.vibesquad):
  runner/agents/*.jsonl, runner/agents-archive/*.jsonl   one file per agent run. Line 1 = `created`
      (provider, model, cwd, meta.role/profile/labels incl. vs.route `role=`); later `turn_done` (costUsd, stopReason)
      and `usage` (contextTokens) lines.
  teams/*/log.jsonl                                      team log. `done` entries whose text starts with a verdict
      line (`PASS|FAIL c/M/m <sha>`); reviewer = entry.verdict.reviewer (server-attested, server/verdict.mjs) else
      refs[0] (older digest entries). `metric` entries `<provider> capped for N min` and `upstream-respawn ... cause=quota`.
  runner/limits.jsonl                                    provider usage samples (usedPct >= 100 = cap sample).

Definitions:
  run              one agent record (a spawn). Digest agents (labels.digestFor) are their own role `Digest`.
  role             meta.role lead/brainstorm -> Lead/Buddy; else profile prefix; else vs.route role=.
  model key        <provider>:<model>, provider shortened (antigravity-cli -> agy); a thinking suffix
                   (-low/-medium/-high) is kept since agy encodes it in the id.
  unit             a worktree cwd. Writers of a unit = Implement / Work Order / Mechanical runs with that cwd created
                   before the unit's first review verdict.
  first-try PASS   the unit's first code-Review verdict is PASS. Credited to the writer model when every writer run
                   of the unit is one model; units with mixed writer models go to `mixed`.
  rework           FAIL verdicts on the unit before its first PASS (0 = first try).
  reviewer miss    a code-Review PASS on a unit that is the nearest earlier PASS (from another review run) to a later
                   code-Review FAIL (c+M > 0) on the same unit; each FAIL is charged to one PASS only. UX Review / Art
                   verdicts never count. `same-tip` = the FAIL names the same sha (no new code: a clear miss).
  cost             costUsd from turn_done. agy turns (costEstimated) are per-turn and summed; claude/opencode report
                   a session-cumulative total, so positive deltas are summed (a drop = session reset, add it whole).
                   agy costs are VS estimates from runner/adapters/pricing.mjs, not billed amounts.
  peak ctx         max contextTokens seen in the run (tokens comparable across providers; summed I/O is not).
"""
import argparse, collections, json, os, re, statistics, sys

VERDICT_RE = re.compile(r"^\s*(?:\*\*|__)?\s*(?:VERDICT\s*:\s*(?:\*\*|__)?\s*)?(PASS|FAIL)\s+(\d+)/(\d+)/(\d+)\s+([0-9a-f]{7,40}|\S+\.md)")
CAP_RE = re.compile(r"^([a-z][a-z0-9-]*) capped for (\d+) min")
RESPAWN_RE = re.compile(r"upstream-respawn .*provider=(\S+?)->\S+ .*cause=quota")
PROV = {"antigravity-cli": "agy", "claude": "claude", "opencode": "opencode", "codex": "codex"}
ALIAS = {"sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5", "haiku": "claude-haiku-5-5"}
WRITER_ROLES = {"Implement", "Work Order", "Mechanical"}
REVIEW_ROLES = {"Review", "UX Review", "Pre-check"}
ROLE_PREFIX = [
    (r"^ux[\s_-]*review", "UX Review"), (r"^review", "Review"), (r"^(pre-?check|check)\b", "Pre-check"),
    (r"^implement", "Implement"), (r"^work order", "Work Order"), (r"^mechanical", "Mechanical"),
    (r"^planner", "Planner"), (r"^art director", "Art Director"), (r"^art painter", "Art Painter"),
    (r"^lead", "Lead"), (r"^brainstorm", "Buddy"), (r"^scout", "Scout"), (r"^audit", "Audit"),
]
ROUTE_ROLE = {"implement": "Implement", "review": "Review", "ux-review": "UX Review", "ux-reviewer": "UX Review",
              "pre-check": "Pre-check", "planner": "Planner", "art-director": "Art Director",
              "art-painter": "Art Painter", "lead": "Lead", "brainstorm": "Buddy", "work-order": "Work Order"}


def family(model):
    m = model.lower()
    if "gemini" in m: return "gemini"
    if "gpt" in m or m.startswith("codex:") or "o4" in m: return "gpt"
    if "deepseek" in m or m.startswith("opencode:"): return "deepseek"
    if "claude" in m or "opus" in m or "sonnet" in m or "haiku" in m: return "claude"
    return "other"


def role_of(meta):
    labels = meta.get("labels") or {}
    if labels.get("digestFor"): return "Digest"
    r = (meta.get("role") or "").lower()
    if r == "lead": return "Lead"
    if r in ("brainstorm", "buddy"): return "Buddy"
    prof = (meta.get("profile") or "").strip().lower()
    for pat, name in ROLE_PREFIX:
        if re.search(pat, prof): return name
    m = re.search(r"(?:^|\s)role=(\S+)", labels.get("vs.route", ""))
    if m and m.group(1) in ROUTE_ROLE: return ROUTE_ROLE[m.group(1)]
    return "Other"


def scan_agent(path):
    with open(path, errors="replace") as f:
        first = f.readline()
        try:
            c = json.loads(first)
        except ValueError:
            return None
        if c.get("type") != "created": return None
        meta = c.get("meta") or {}
        prov = PROV.get(c.get("provider"), c.get("provider") or "?")
        model = ALIAS.get(c.get("model"), c.get("model") or "?")
        rec = {"id": os.path.basename(path)[:-6], "provider": prov, "model": f"{prov}:{model}",
               "role": role_of(meta), "cwd": c.get("cwd") or "", "ts": c.get("ts") or 0,
               "team": meta.get("team") or "", "turns": 0, "cost": 0.0, "peak": 0, "stops": collections.Counter()}
        last_cum = 0.0
        for line in f:
            if '"turn_done"' in line:
                try: e = json.loads(line)
                except ValueError: continue
                if e.get("type") != "turn_done": continue
                rec["turns"] += 1
                rec["stops"][e.get("stopReason") or "?"] += 1
                cu = e.get("costUsd")
                if isinstance(cu, (int, float)):
                    if e.get("costEstimated"): rec["cost"] += cu
                    else:
                        rec["cost"] += cu - last_cum if cu >= last_cum else cu
                        last_cum = cu
            elif '"contextTokens"' in line:
                m = re.search(r'"contextTokens":(\d+)', line)
                if m: rec["peak"] = max(rec["peak"], int(m.group(1)))
        return rec


def load_agents(home):
    agents = {}
    for d in ("runner/agents-archive", "runner/agents"):
        p = os.path.join(home, d)
        if not os.path.isdir(p): continue
        for fn in os.listdir(p):
            if fn.endswith(".jsonl"):
                r = scan_agent(os.path.join(p, fn))
                if r: agents[r["id"]] = r
    return agents


def load_log(home):
    verdicts, caps, respawns = [], collections.Counter(), collections.Counter()
    tdir = os.path.join(home, "teams")
    for team in sorted(os.listdir(tdir)):
        p = os.path.join(tdir, team, "log.jsonl")
        if not os.path.isfile(p): continue
        for line in open(p, errors="replace"):
            try: e = json.loads(line)
            except ValueError: continue
            t, text = e.get("type"), e.get("text") or ""
            if t == "done":
                m = VERDICT_RE.match(text)
                if not m: continue
                v = e.get("verdict") or {}
                rid = v.get("reviewer") or (e.get("refs") or [None])[0]
                verdicts.append({"ts": e.get("ts"), "reviewer": rid, "pass": m.group(1) == "PASS",
                                 "c": int(m.group(2)), "M": int(m.group(3)), "m": int(m.group(4)),
                                 "sha": m.group(5)[:7], "attested": bool(v)})
            elif t == "metric":
                m = CAP_RE.match(text)
                if m: caps[m.group(1)] += 1
                m = RESPAWN_RE.search(text)
                if m: respawns[m.group(1)] += 1
    return verdicts, caps, respawns


def load_limits(home):
    hits = collections.Counter()
    p = os.path.join(home, "runner/limits.jsonl")
    if os.path.isfile(p):
        seen = set()
        for line in open(p):
            try: e = json.loads(line)
            except ValueError: continue
            if (e.get("usedPct") or 0) >= 100:
                key = (e.get("provider"), e.get("window"), e.get("resetsAt"))
                if key not in seen:
                    seen.add(key); hits[f"{e.get('provider')}/{e.get('window')}"] += 1
    return hits


def fmt(x, nd=2):
    return "-" if x is None else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def rate(k, n):
    return "-" if not n else f"{k}/{n} ({100*k//n}%)" + (" thin" if n < 5 else "")


def thin(n):
    return f"{n} thin" if n < 5 else str(n)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", default=os.path.expanduser("~/.vibesquad"))
    ap.add_argument("--json")
    a = ap.parse_args()
    agents = load_agents(a.home)
    verdicts, caps, respawns = load_log(a.home)
    limit_hits = load_limits(a.home)

    # --- verdicts joined to reviewer runs and units ------------------------------------------------------------
    vs = []
    for v in verdicts:
        r = agents.get(v["reviewer"])
        if not r or r["role"] not in REVIEW_ROLES and r["role"] not in ("Art Director", "Art Painter"): continue
        v = dict(v, rmodel=r["model"], rrole=r["role"], unit=r["cwd"])
        vs.append(v)
    vs.sort(key=lambda v: v["ts"])
    unmatched = len(verdicts) - len(vs)

    writers_by_unit = collections.defaultdict(list)
    for r in agents.values():
        if r["role"] in WRITER_ROLES and r["cwd"]:
            writers_by_unit[r["cwd"]].append(r)

    # per reviewer model x role
    rev = collections.defaultdict(lambda: {"n": 0, "pass": 0, "c": 0, "M": 0, "m": 0, "passes": 0, "miss": 0, "miss_same": 0})
    by_unit = collections.defaultdict(list)
    for v in vs:
        by_unit[v["unit"]].append(v)
        s = rev[(v["rmodel"], v["rrole"])]
        s["n"] += 1; s["pass"] += v["pass"]; s["c"] += v["c"]; s["M"] += v["M"]; s["m"] += v["m"]
    for unit, lst in by_unit.items():
        code = [v for v in lst if v["rrole"] == "Review"]  # UX Review / Art verdicts judge other things: never overturns
        for v in code:
            if v["pass"]: rev[(v["rmodel"], "Review")]["passes"] += 1
        overturned, same_tip = set(), set()
        for j, w in enumerate(code):
            if w["pass"] or (w["c"] + w["M"]) == 0: continue
            # charge each later FAIL to the nearest earlier PASS from another review run only
            for k in range(j - 1, -1, -1):
                v = code[k]
                if v["pass"] and v["reviewer"] != w["reviewer"]:
                    overturned.add(k)
                    if v["sha"] == w["sha"]: same_tip.add(k)
                    break
        for k in overturned: rev[(code[k]["rmodel"], "Review")]["miss"] += 1
        for k in same_tip: rev[(code[k]["rmodel"], "Review")]["miss_same"] += 1

    # per writer model: first-try PASS, rework, first-review findings
    wr = collections.defaultdict(lambda: {"units": 0, "first_pass": 0, "rework": 0, "c": 0, "M": 0, "m": 0,
                                          "vs_units": 0, "vs_pass": 0, "x_units": 0, "x_pass": 0})
    written = collections.Counter()
    for unit, ws in writers_by_unit.items():
        ms = {w["model"] for w in ws}
        written[ms.pop() if len(ms) == 1 else "mixed"] += 1
    for unit, lst in by_unit.items():
        code = [v for v in lst if v["rrole"] == "Review"]
        if not code or unit not in writers_by_unit: continue
        first_ts = code[0]["ts"]
        ws = [w for w in writers_by_unit[unit] if w["ts"] <= _ms(first_ts)]
        if not ws: continue
        models = {w["model"] for w in ws}
        roles = {w["role"] for w in ws}
        key = (models.pop() if len(models) == 1 else "mixed", roles.pop() if len(roles) == 1 else "Implement")
        s = wr[key]
        s["units"] += 1
        s["first_pass"] += code[0]["pass"]
        if ws[0]["team"] == "vibesquad":
            s["vs_units"] += 1; s["vs_pass"] += code[0]["pass"]
        if key[0] != "mixed" and family(code[0]["rmodel"]) != family(key[0]):
            s["x_units"] += 1; s["x_pass"] += code[0]["pass"]
        s["c"] += code[0]["c"]; s["M"] += code[0]["M"]; s["m"] += code[0]["m"]
        fails = 0
        for v in code:
            if v["pass"]: break
            fails += 1
        s["rework"] += fails

    # per model x role: runs, cost, peak ctx, error stops
    runs = collections.defaultdict(lambda: {"n": 0, "turns": 0, "cost": [], "peak": [], "err": 0})
    for r in agents.values():
        s = runs[(r["model"], r["role"])]
        s["n"] += 1; s["turns"] += r["turns"]
        if r["turns"]: s["cost"].append(r["cost"]); s["peak"].append(r["peak"])
        s["err"] += sum(n for k, n in r["stops"].items() if k.startswith("error") or k in ("refusal", "max_tokens"))

    out = []
    p = out.append
    p(f"agents scanned: {len(agents)}; verdict entries: {len(verdicts)} (matched to a review run: {len(vs)}, unmatched: {unmatched})\n")
    p("### A. Runs, cost and context per model x role\n")
    p("| family | model | role | runs | turns/run | median $/run | mean $/run | median peak ctx | error stops |")
    p("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    for (model, role), s in sorted(runs.items(), key=lambda kv: (family(kv[0][0]), kv[0][1], -kv[1]["n"])):
        if s["n"] < 2 and family(model) == "claude": continue
        if s["cost"] and not any(s["cost"]): s["cost"] = []  # no pricing row (agy-claude): unknown, not free
        med = statistics.median(s["cost"]) if s["cost"] else None
        mean = statistics.mean(s["cost"]) if s["cost"] else None
        pk = int(statistics.median(s["peak"])) if s["peak"] else None
        p(f"| {family(model)} | {model} | {role} | {thin(s['n'])} | {fmt(s['turns']/s['n'], 1)} | {fmt(med)} | {fmt(mean)} | {fmt(pk)} | {s['err']} |")
    p("\n### B. Writers: first review of the unit\n")
    p("| family | writer model | role | units (with a code verdict / all worktrees written) | first-try PASS | VibeSquad repo only | cross-family first reviewer only | rework FAILs/unit | first-review c/M/m per unit |")
    p("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    for (model, role), s in sorted(wr.items(), key=lambda kv: (family(kv[0][0]), -kv[1]["units"])):
        u = s["units"]
        p(f"| {family(model)} | {model} | {role} | {thin(u)} / {written[model]} | {s['first_pass']}/{u} ({100*s['first_pass']//u}%) | {rate(s['vs_pass'], s['vs_units'])} | {rate(s['x_pass'], s['x_units'])} | {fmt(s['rework']/u)} | {fmt(s['c']/u)}/{fmt(s['M']/u)}/{fmt(s['m']/u)} |")
    p("\n### C. Reviewers\n")
    p("| family | reviewer model | role | verdicts | PASS rate | c/M/m per verdict | PASSes later overturned (any tip) | same-tip overturned |")
    p("| --- | --- | --- | --- | --- | --- | --- | --- |")
    for (model, role), s in sorted(rev.items(), key=lambda kv: (family(kv[0][0]), kv[0][1], -kv[1]["n"])):
        n = s["n"]
        miss = f"{s['miss']}/{s['passes']}" if role == "Review" else "-"
        same = f"{s['miss_same']}/{s['passes']}" if role == "Review" else "-"
        p(f"| {family(model)} | {model} | {role} | {thin(n)} | {100*s['pass']//n}% | {fmt(s['c']/n)}/{fmt(s['M']/n)}/{fmt(s['m']/n)} | {miss} | {same} |")
    p("\n### D. Cap hits\n")
    p("| source | provider | count |")
    p("| --- | --- | --- |")
    for k, n in caps.most_common(): p(f"| team log `capped for N min` | {k} | {n} |")
    for k, n in respawns.most_common(): p(f"| team log `upstream-respawn cause=quota` | {k} | {n} |")
    for k, n in limit_hits.most_common(): p(f"| runner/limits.jsonl usedPct>=100 (distinct resets) | {k} | {n} |")
    print("\n".join(out))
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"runs": {f"{k[0]}|{k[1]}": {**v, "cost": sum(v["cost"]), "peak": None} for k, v in runs.items()},
                       "writers": {f"{k[0]}|{k[1]}": v for k, v in wr.items()},
                       "reviewers": {f"{k[0]}|{k[1]}": v for k, v in rev.items()},
                       "caps": caps, "respawns": respawns, "limits": limit_hits}, f, indent=1)


def _ms(iso):
    from datetime import datetime
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


if __name__ == "__main__":
    main()
