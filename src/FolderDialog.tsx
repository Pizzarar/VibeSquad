import { useEffect, useRef, type FormEvent, type ReactNode, type RefObject } from "react";
import { getTeams, type FolderDef } from "./teams";
import "./shellV2ProjectRail.css";

/** The folder box shared by the project rail and Home. The parent closes it through `dialogRef` once a save worked. */
export function FolderDialog({ dialogRef, saving, title, submitLabel, danger, pending, error, onSubmit, onClosed, extraAction, children }: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  /** True from the moment a save starts, before `pending` is drawn, so nothing closes the box in between. */
  saving: RefObject<boolean>;
  title: string;
  submitLabel: string;
  danger?: boolean;
  pending: boolean;
  error: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClosed: () => void;
  extraAction?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
  }, [dialogRef]);
  // Browsers let a repeated Escape close a dialog without asking, so stop the key itself while saving.
  useEffect(() => {
    const holdOpen = (event: KeyboardEvent) => { if (event.key === "Escape" && saving.current) event.preventDefault(); };
    window.addEventListener("keydown", holdOpen, true);
    return () => window.removeEventListener("keydown", holdOpen, true);
  }, [saving]);
  return <dialog ref={dialogRef} className="shell-v2-rail-dialog"
    aria-labelledby="shell-v2-rail-dialog-title" onCancel={event => { if (saving.current) event.preventDefault(); }}
    onClose={onClosed}>
    <form onSubmit={onSubmit} noValidate>
      <h2 id="shell-v2-rail-dialog-title">{title}</h2>
      {children}
      {error && <p role="alert">{error}</p>}
      <div className="shell-v2-rail-dialog-actions">
        <button type="button" disabled={pending} onClick={() => { if (!saving.current) dialogRef.current?.close(); }}>Cancel</button>
        {extraAction}
        <button type="submit" data-danger={danger || undefined} disabled={pending}>{submitLabel}</button>
      </div>
    </form>
  </dialog>;
}

const NAMES_SHOWN = 5;

/** What deleting a folder does to the projects in it. Moving out of a sleeping folder wakes them, so that is said too. */
export function FolderDeleteNote({ folder }: { folder: FolderDef }) {
  const ref = useRef<HTMLParagraphElement>(null);
  // The button that opened this step is gone from the box: put the focus on Cancel, never on the delete button.
  useEffect(() => { ref.current?.closest("form")?.querySelector<HTMLElement>(".shell-v2-rail-dialog-actions button")?.focus(); }, []);
  const names = getTeams().filter(team => team.folder === folder.name).map(team => team.name || team.id);
  const one = names.length === 1;
  const more = names.length - NAMES_SHOWN;
  return <p ref={ref} data-testid="folder-delete-note">{names.length === 0 ? "This folder is empty. Only the folder is deleted."
    : `Only the folder is deleted. ${one ? "Its project stays and moves" : `Its ${names.length} projects stay and move`} out of the folder: ${names.slice(0, NAMES_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`}
    {names.length > 0 && folder.asleep && ` ${one ? "It wakes up, so its" : "They wake up, so their"} agents can start work again.`}</p>;
}

export function FolderNameField({ defaultValue = "", onChange }: { defaultValue?: string; onChange?: () => void }) {
  return <label>Folder name
    <input name="name" defaultValue={defaultValue} maxLength={64} required autoFocus onChange={onChange} />
  </label>;
}
