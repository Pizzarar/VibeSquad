export async function studioCall<T>(projectId: string, route: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/storybook/${encodeURIComponent(projectId)}/${route}`, init);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error ?? `Request failed (${response.status})`);
  return body as T;
}
