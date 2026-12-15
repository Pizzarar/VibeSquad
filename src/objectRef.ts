const KIND = /^[a-z][a-z0-9-]*$/;

export function parseObjectRef(ref: string): { kind: string; id: string } | null {
  const separator = ref.indexOf(":");
  if (separator < 0) return null;
  const kind = ref.slice(0, separator);
  const id = ref.slice(separator + 1);
  return KIND.test(kind) && id.trim() && !/[\r\n]/.test(id) ? { kind, id } : null;
}

export function formatObjectRef(kind: string, id: string): string {
  const ref = `${kind}:${id}`;
  if (!KIND.test(kind) || !parseObjectRef(ref)) throw new TypeError("Invalid object reference");
  return ref;
}
