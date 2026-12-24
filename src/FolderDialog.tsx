import { useEffect, type FormEvent, type ReactNode, type RefObject } from "react";
import "./shellV2ProjectRail.css";

/** The folder box shared by the project rail and Home. The parent closes it through `dialogRef` once a save worked. */
export function FolderDialog({ dialogRef, saving, title, submitLabel, pending, error, onSubmit, onClosed, extraAction, children }: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  /** True from the moment a save starts, before `pending` is drawn, so nothing closes the box in between. */
  saving: RefObject<boolean>;
  title: string;
  submitLabel: string;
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
    <form onSubmit={onSubmit}>
      <h2 id="shell-v2-rail-dialog-title">{title}</h2>
      {children}
      {error && <p role="alert">{error}</p>}
      <div className="shell-v2-rail-dialog-actions">
        <button type="button" disabled={pending} onClick={() => { if (!saving.current) dialogRef.current?.close(); }}>Cancel</button>
        {extraAction}
        <button type="submit" disabled={pending}>{submitLabel}</button>
      </div>
    </form>
  </dialog>;
}

export function FolderNameField({ defaultValue = "" }: { defaultValue?: string }) {
  return <label>Folder name
    <input name="name" defaultValue={defaultValue} maxLength={64} required autoFocus />
  </label>;
}
