// Jupyter notebooks (nbformat 4) for the file viewer. HTML outputs are never rendered: a notebook
// is a file from anywhere, so only its text and images are shown.
export type NbOutput = { kind: "text" | "error"; text: string } | { kind: "image"; src: string };
export interface NbCell { type: "markdown" | "code" | "raw"; source: string; count: number | null; outputs: NbOutput[] }

const MAX_OUTPUT = 20_000;
const joined = (v: unknown): string => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join("") : typeof v === "string" ? v : "");
// eslint-disable-next-line no-control-regex
const plain = (t: string) => t.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").split("\n").map((l) => l.replace(/\r+$/, "").split("\r").pop() ?? "").join("\n").replace(/\n+$/, "");
const cut = (t: string) => (t.length > MAX_OUTPUT ? `${t.slice(0, MAX_OUTPUT)}\n… ${(t.length - MAX_OUTPUT).toLocaleString()} more characters` : t);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

function outputs(list: unknown): NbOutput[] {
  const out: NbOutput[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const o = obj(raw);
    if (o.output_type === "stream") {
      const text = plain(joined(o.text));
      const last = out[out.length - 1];
      if (last?.kind === "text") last.text = cut(`${last.text}\n${text}`);
      else if (text) out.push({ kind: "text", text: cut(text) });
      continue;
    }
    if (o.output_type === "error") {
      const trace = plain(joined(Array.isArray(o.traceback) ? o.traceback.map((l) => `${l}\n`) : ""));
      out.push({ kind: "error", text: cut(trace || `${String(o.ename ?? "Error")}: ${String(o.evalue ?? "")}`) });
      continue;
    }
    const data = obj(o.data);
    const mime = ["image/png", "image/jpeg", "image/gif"].find((m) => joined(data[m]));
    if (mime) {
      const b64 = joined(data[mime]).replace(/\s+/g, "");
      if (/^[A-Za-z0-9+/=]+$/.test(b64)) out.push({ kind: "image", src: `data:${mime};base64,${b64}` });
      continue;
    }
    const text = plain(joined(data["text/plain"]));
    if (text) out.push({ kind: "text", text: cut(text) });
  }
  return out;
}

/** The notebook's cells, or null when the text is not a notebook this viewer understands. */
export function parseNotebook(text: string): NbCell[] | null {
  let nb: Obj;
  try { nb = obj(JSON.parse(text)); } catch { return null; }
  if (!Array.isArray(nb.cells)) return null;
  return nb.cells.map((raw) => {
    const c = obj(raw);
    const type = c.cell_type === "markdown" || c.cell_type === "raw" ? c.cell_type : "code";
    return { type, source: joined(c.source), count: typeof c.execution_count === "number" ? c.execution_count : null, outputs: outputs(c.outputs) };
  });
}
