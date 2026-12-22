/** Two-letter rail badge: first letters of the first two words (camelCase splits), else the first two letters. */
export function railInitials(name: string): string {
  const words = (name ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[1]].map(word => Array.from(word)[0]).join("") : Array.from(words[0] ?? "?").slice(0, 2).join("");
  return letters.toUpperCase();
}
