---
name: conference-critique
trigger: Conference->Grok critique + fallback
capabilities: conference-seats
preferred: grok-sub
---
1. Run `vs skill show conference-critique` and read the live preflight in this turn.
2. Use the first recommended model as critic. If the preferred seat is available, this is the Grok seat. Fill builder/lead and finalizer with supported Conference seats and use exact seat labels or model IDs from preflight. Emit:

   ```vs:conference
   title: Critique the proposal
   seats: <builder/lead> -> <critic> -> <finalizer>
   ```

3. If the preferred seat is unavailable, use the first recommended fallback as critic and give one line with the exact reason. If there are too few supported seats for three roles, offer a shorter Conference with the last seat finalizing. If none are available, state the blocker and continue your critique in the current turn.
