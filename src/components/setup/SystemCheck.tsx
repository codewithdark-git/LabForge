import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { errText, type SystemReport } from "../../lib/api";
import { Button, ErrorNote, formatMb } from "../ui";
import { CheckRow, CommandLine, ExtLink, systemReportCache, type CheckState } from "./common";
import { GOOGLE_ENABLED } from "../../lib/features";

const TORCH_CUDA_CMD = "pip install torch --index-url https://download.pytorch.org/whl/cu124";
const TORCH_CPU_CMD = "pip install torch";

/** Runs the system check and shows GPU / Python / Git / Node / Kaggle CLI status with fix hints. */
export default function SystemCheck({ onReport }: { onReport?: (r: SystemReport) => void }) {
  const [report, setReport] = useState<SystemReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const onReportRef = useRef(onReport);
  onReportRef.current = onReport;

  const run = useCallback(async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const r = await systemReportCache.get(force);
      setReport(r);
      onReportRef.current?.(r);
    } catch (e) {
      setError(`System check failed: ${errText(e)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void run(false); }, [run]);

  return (
    <div>
      <div className="flex min-h-8 items-center justify-between gap-3">
        <p className="min-w-0 text-xs text-fg-muted">
          {report
            ? <>Checked on <span className="text-fg">{report.os}</span>. Local runs need only Python; the rest is optional.</>
            : "Looking at this PC's GPU and developer tools."}
        </p>
        <Button size="sm" variant="ghost" onClick={() => void run(true)} loading={loading} aria-label="Re-check system">
          {!loading && <RefreshCw className="size-3.5" />} Re-check
        </Button>
      </div>
      {error && <div className="mt-2"><ErrorNote error={error} /></div>}
      <div className="mt-1">
        {!report ? (
          (["GPU", "Python", "Git", "Node.js", "Kaggle CLI"] as const).map((t) => (
            <CheckRow key={t} state={loading ? "loading" : "warn"} title={t} word="Not checked" tone="neutral" />
          ))
        ) : (
          <Rows r={report} />
        )}
      </div>
    </div>
  );
}

function Rows({ r }: { r: SystemReport }) {
  const cudaGpu = r.gpus.some((g) => g.cuda);
  const py = r.python;

  // ---- GPU
  const gpuState: CheckState = cudaGpu ? "ok" : "warn";
  const gpuLine = r.gpus.length
    ? r.gpus.map((g) => [g.name, g.memoryMb ? formatMb(g.memoryMb) : null, g.driver && `driver ${g.driver}`, g.cuda ? "CUDA" : "no CUDA"].filter(Boolean).join(" · ")).join("; ")
    : "None detected";
  const gpu = (
    <CheckRow state={gpuState} title={r.gpus.length > 1 ? "GPUs" : "GPU"} value={gpuLine} word={cudaGpu ? "CUDA" : "CPU only"}>
      {!cudaGpu && (
        <p>
          {r.gpus.length ? "No NVIDIA CUDA GPU found, so local runs use the CPU. " : "No GPU found, so local runs use the CPU. "}
          {GOOGLE_ENABLED ? "Kaggle and Colab give you free cloud GPUs instead." : "Kaggle gives you free cloud GPUs instead."} If you have an NVIDIA card, install the latest{" "}
          <ExtLink href="https://www.nvidia.com/Download/index.aspx">NVIDIA driver</ExtLink>.
        </p>
      )}
    </CheckRow>
  );

  // ---- Python
  let pyState: CheckState;
  let pyWord: string;
  let pyHint: ReactNode = null;
  if (!py.found) {
    pyState = "bad";
    pyWord = "Missing";
    pyHint = (
      <p>
        Python 3.10+ runs experiments locally and installs the Kaggle CLI. Get it from{" "}
        <ExtLink href="https://www.python.org/downloads/windows/">python.org</ExtLink> and tick “Add python.exe to PATH” in the installer,
        or set the interpreter in Settings → General.
      </p>
    );
  } else if (!py.torch) {
    pyState = "warn";
    pyWord = "No PyTorch";
    pyHint = (
      <>
        <p>PyTorch is not installed in this interpreter. Most training scripts need it{cudaGpu ? " (the CUDA 12.4 build for your GPU)" : ""}:</p>
        <CommandLine cmd={cudaGpu ? TORCH_CUDA_CMD : TORCH_CPU_CMD} />
      </>
    );
  } else if (cudaGpu && !py.torchCuda) {
    pyState = "warn";
    pyWord = "CPU build";
    pyHint = (
      <>
        <p>
          PyTorch {py.torch} is a CPU-only build, so your GPU is not used. Reinstall the CUDA build (
          <ExtLink href="https://pytorch.org/get-started/locally/">other versions</ExtLink>):
        </p>
        <CommandLine cmd={`pip install --force-reinstall ${TORCH_CUDA_CMD.slice("pip install ".length)}`} />
      </>
    );
  } else {
    pyState = "ok";
    pyWord = "Ready";
  }
  const pyValue = py.found
    ? [py.version, py.torch ? `torch ${py.torch}${py.torchCuda ? " (CUDA)" : " (CPU)"}` : null, py.path].filter(Boolean).join(" · ")
    : "Not found";
  const python = (
    <CheckRow state={pyState} title="Python" value={pyValue} word={pyWord}>
      {pyHint}
      {py.detail && <p className="text-fg-subtle">{py.detail}</p>}
    </CheckRow>
  );

  return (
    <>
      {gpu}
      {python}
      <CheckRow state={r.git.found ? "ok" : "bad"} title="Git" value={r.git.found ? r.git.version ?? r.git.path : "Not found"} word={r.git.found ? "Installed" : "Missing"}>
        {!r.git.found && (
          <p>
            Agents use Git to track experiment changes. Install{" "}
            <ExtLink href="https://git-scm.com/download/win">Git for Windows</ExtLink>, then re-check.
          </p>
        )}
        {r.git.detail && <p className="text-fg-subtle">{r.git.detail}</p>}
      </CheckRow>
      <CheckRow
        state={r.node.found ? "ok" : "warn"}
        tone={r.node.found ? "good" : "neutral"}
        title="Node.js"
        value={r.node.found ? r.node.version ?? r.node.path : "Optional"}
        word={r.node.found ? "Installed" : "Not installed"}
      >
        {!r.node.found && (
          <p>
            Needed to install Claude Code, Codex, Pi or OpenCode with npm. Get the LTS from{" "}
            <ExtLink href="https://nodejs.org/en/download">nodejs.org</ExtLink>.
          </p>
        )}
        {r.node.detail && <p className="text-fg-subtle">{r.node.detail}</p>}
      </CheckRow>
      <CheckRow
        state={r.kaggleCli.found ? "ok" : "warn"}
        tone={r.kaggleCli.found ? "good" : "neutral"}
        title="Kaggle CLI"
        value={r.kaggleCli.found ? r.kaggleCli.version ?? r.kaggleCli.path : "Optional"}
        word={r.kaggleCli.found ? "Installed" : "Not installed"}
      >
        {!r.kaggleCli.found && (
          <>
            <p>Needed only for Kaggle runs. Install it in Settings → Kaggle{py.found ? "" : " once Python is installed"}, or run:</p>
            <CommandLine cmd="python -m pip install --user kaggle" />
          </>
        )}
        {r.kaggleCli.detail && <p className="text-fg-subtle">{r.kaggleCli.detail}</p>}
      </CheckRow>
    </>
  );
}
