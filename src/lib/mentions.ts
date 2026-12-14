// The / menu: skills and agents picked for one message. They travel as the last line of the text,
// "Using: `/hf-finetune` (skill), `/writer` (agent)", which the backend turns into instructions
// (agents/skills.rs `mentions`) and the transcript shows as chips.

export interface Mention { name: string; kind: "skill" | "agent" }

const PREFIX = "Using: ";

export function withMentions(text: string, list: Mention[]): string {
  return list.length ? `${text}\n\n${PREFIX}${list.map((m) => `\`/${m.name}\` (${m.kind})`).join(", ")}` : text;
}

/** Split a message into its text and what was picked for it. */
export function splitMentions(text: string): { text: string; mentions: Mention[] } {
  const i = text.lastIndexOf(`\n\n${PREFIX}`);
  if (i < 0) return { text, mentions: [] };
  const line = text.slice(i + 2 + PREFIX.length);
  if (!/^(`\/[a-z0-9-]+` \((skill|agent)\)(, )?)+$/.test(line)) return { text, mentions: [] };
  const mentions = Array.from(line.matchAll(/`\/([a-z0-9-]+)` \((skill|agent)\)/g), (m) => ({ name: m[1], kind: m[2] as Mention["kind"] }));
  return { text: text.slice(0, i), mentions };
}

/** The "/word" being typed right before the caret, if any. A slash inside a word or path is not one. */
export function slashQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)\/([a-z0-9-]*)$/i.exec(text.slice(0, caret));
  return m ? { start: caret - m[2].length - 1, query: m[2].toLowerCase() } : null;
}

/** Best matches first: names that start with the query, then names that contain it, then descriptions. */
export function rank<T extends { name: string; description: string }>(items: T[], query: string): T[] {
  if (!query) return items;
  const score = (x: T) => (x.name.startsWith(query) ? 0 : x.name.includes(query) ? 1 : x.description.toLowerCase().includes(query) ? 2 : 3);
  return items.map((x) => [score(x), x] as const).filter(([s]) => s < 3).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
}
