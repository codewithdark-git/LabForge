// One name for each thing, everywhere (DESIGN.md §7). Import labels from here instead of keeping
// local copies in pages.
import { AGENT_LABELS, type AgentId, type Backend, type Experiment } from "./api";

/** Where a run goes, as a label or a sentence start: "This PC", "Kaggle", "Colab". */
export const BACKEND_LABEL: Record<Backend, string> = { local: "This PC", kaggle: "Kaggle", colab: "Colab" };

/** Mid-sentence form: "Runs on this PC", "Runs on Kaggle". */
export const BACKEND_LABEL_INLINE: Record<Backend, string> = { local: "this PC", kaggle: "Kaggle", colab: "Colab" };

/** Label of a backend id that may be unknown or missing. `inline` gives the mid-sentence form. */
export function backendLabel(id: string | null | undefined, inline = false): string {
  if (!id) return "";
  const map: Record<string, string> = inline ? BACKEND_LABEL_INLINE : BACKEND_LABEL;
  return map[id] ?? id;
}

/** Agent names: the built-in one is just "Agent"; in sentences say "the agent". */
export const AGENT_LABEL: Record<AgentId, string> = AGENT_LABELS;

/** An experiment's verdict (Research page, record_experiment steps in chat): word and status tone. */
export const EXPERIMENT_STATUS: Record<Experiment["status"], { label: string; tone: "good" | "neutral" | "bad" }> = {
  keep: { label: "Kept", tone: "good" },
  discard: { label: "Discarded", tone: "neutral" },
  crash: { label: "Crashed", tone: "bad" },
  baseline: { label: "Baseline", tone: "neutral" },
};

/** Label of an agent id that may be unknown. */
export function agentLabel(id: string | null | undefined): string {
  if (!id) return "";
  return (AGENT_LABEL as Record<string, string>)[id] ?? id;
}
