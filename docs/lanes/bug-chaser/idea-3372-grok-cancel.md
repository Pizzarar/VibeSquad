# idea-3372 Grok cancels the turn after our reject_once

Diagnosis: rn-3ae82353f084 seq 813 permission request (`npx vite build`), 814 warning, 815 resolved=rejected, 816 tool failed, 817 turn_done stopReason=cancelled (~130 ms later). rn-9c4f48e06f96 seq 463-468 same shape. No cancel() of ours runs (it only fires on an explicit cancel / budget stop), so Grok 2.0.21 ends the turn itself after the reject_once.

Fix: runner/adapters/acp.mjs re-prompts the same session (cap 5 per session) with the refusal reason when a turn ends cancelled after our own reject; a Review still cancelled reports `cancelled by refused command: <cmd>` in turn_done.note.

Live check (scratch live.mjs, real grok 2.0.21, Review policy): rejected -> "re-prompting (1/5)" -> next permission selected -> turn_done end_turn.
