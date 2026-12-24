import { useEffect, type FormEvent, type ReactNode, type RefObject } from "react";
import "./shellV2ProjectRail.css";

/** The folder box shared by the project rail and Home. The parent closes it through `dialogRef` once a save worked. */
export function FolderDialog({ dialogRef, title, submitLabel, pending, error, onSubmit, onClosed, extraAction, children }: {
  dialogRef: RefObject<HTMLDialogElement | null>;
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
  return <dialog ref={dialogRef} className="shell-v2-rail-dialog"
    aria-labelledby="shell-v2-rail-dialog-title" onCancel={event => { if (pending) event.preventDefault(); }}
    onClose={onClosed}>
    <form onSubmit={onSubmit}>
      <h2 id="shell-v2-rail-dialog-title">{title}</h2>
      {children}
      {error && <p role="alert">{error}</p>}
      <div className="shell-v2-rail-dialog-actions">
        <button type="button" disabled={pending} onClick={() => dialogRef.current?.close()}>Cancel</button>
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
