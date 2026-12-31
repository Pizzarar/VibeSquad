import { useEffect, useRef, useState } from "react";
import { DroppedQueuedBanner } from "./DroppedQueuedBanner";
import { isRunnerId, runnerDismissOwnerInput, runnerListUndeliveredOwnerInputs, runnerSend, type UndeliveredOwnerInput } from "./runnerBridge";

const itemId = ({ agentId, seq }: UndeliveredOwnerInput) => `${agentId}-${seq}`;

export function UndeliveredOwnerMessages({ team, lane, targetId }: { team: string; lane: string; targetId?: string }) {
  const [items, setItems] = useState<UndeliveredOwnerInput[]>([]);
  const [actions, setActions] = useState<Record<string, { busy: boolean; error?: string }>>({});
  const pending = useRef(new Set<string>());
  const revision = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const readRevision = revision.current;
      try {
        const result = await runnerListUndeliveredOwnerInputs(team, lane, controller.signal);
        if (!controller.signal.aborted && revision.current === readRevision && Array.isArray(result.items)) {
          setItems(result.items.filter(item => item.team === team.toLowerCase() && item.lane === lane.toLowerCase()));
        }
      } catch { /* Brief disconnects leave the messages already on screen. */ }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [team, lane, targetId]);

  const act = async (item: UndeliveredOwnerInput, resend: boolean) => {
    const id = itemId(item);
    if (pending.current.has(id) || (resend && (!targetId || !isRunnerId(targetId)))) return;
    pending.current.add(id);
    setActions(current => ({ ...current, [id]: { busy: true } }));
    const source = { agentId: item.agentId, seq: item.seq };
    try {
      if (resend && targetId) {
        await runnerSend(targetId, item.text, {
          queueAfterTurn: true,
          clientMsgId: `resend-${id}`,
          resendOwnerInput: source,
        });
      } else {
        await runnerDismissOwnerInput(source);
      }
      revision.current++;
      setItems(current => current.filter(row => itemId(row) !== id));
      setActions(current => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    } catch (error) {
      setActions(current => ({ ...current, [id]: { busy: false, error: error instanceof Error ? error.message : String(error) } }));
    } finally {
      pending.current.delete(id);
    }
  };

  return <DroppedQueuedBanner
    testId="undelivered-owner-messages"
    items={items.map(item => ({ ...item, id: itemId(item) }))}
    heading={items.length > 1 ? `${items.length} messages not delivered — resend?` : "Not delivered — resend?"}
    status={item => actions[item.id]?.error && <span className="undelivered-owner-error" role="status">{actions[item.id].error}</span>}
    actions={item => <>
      <button type="button" className="btn small ghost undelivered-owner-resend" data-testid={`resend-owner-${item.id}`}
        disabled={actions[item.id]?.busy || !isRunnerId(targetId)} onClick={() => void act(item, true)}>Resend</button>
      <button type="button" className="btn small ghost undelivered-owner-dismiss" data-testid={`dismiss-owner-${item.id}`}
        disabled={actions[item.id]?.busy} onClick={() => void act(item, false)}>Dismiss</button>
    </>}
  />;
}
