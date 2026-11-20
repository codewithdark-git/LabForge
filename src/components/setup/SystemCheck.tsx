import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { errText, type SystemReport } from "../../lib/api";
import { Badge, Button, ErrorNote } from "../ui";
import { CheckRow, CommandLine, ExtLink, formatMb, systemReportCache, type CheckState } from "./common";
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
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-fg-muted">
          {report ? <>Checked on <span className="text-fg">{report.os}</span>. Only Python is needed for local runs; the rest is optional.</> : "Looking at this machine’s GPU and developer tools…"}
        </p>
        <Button size="sm" onClick={() => void run(true)} loading={loading} aria-label="Re-check system">
          {!loading && <RefreshCw className="size-3.5" />} Re-check
        </Button>
      </div>
      <ErrorNote error={error} />
      <div className="divide-y divide-border rounded-lg border border-border bg-surface">
        {!report ? (
          (["GPU", "Python", "Git", "Node.js", "Kaggle CLI"] as const).map((t) => (
            <CheckRow key={t} state={loading ? "loading" : "warn"} title={t} value={loading ? "checking…" : "not checked"} />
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
  const gpu = (
    <CheckRow
      state={gpuState}
      title={r.gpus.length > 1 ? "GPUs" : "GPU"}
      value={r.gpus.length ? undefined : "none detected"}
    >
      {r.gpus.length > 0 && (
        <ul className="space-y-1">
          {r.gpus.map((g, i) => (
            <li key={i} className="flex flex-wrap items-center gap-1.5">
              <span className="text-fg">{g.name}</span>
              {formatMb(g.memoryMb) && <Badge>{formatMb(g.memoryMb)} VRAM</Badge>}
              {g.driver && <Badge>driver {g.driver}</Badge>}
              <Badge tone={g.cuda ? "good" : "neutral"}>{g.cuda ? "CUDA" : "no CUDA"}</Badge>
            </li>
          ))}
        </ul>
      )}
      {!cudaGpu && (
        <p>
          {r.gpus.length
            ? "No NVIDIA CUDA GPU found, so local runs use the CPU. "
            : "No GPU found, so local runs use the CPU. "}
          {GOOGLE_ENABLED ? "Kaggle and Colab give you free cloud GPUs instead (next steps)." : "Kaggle gives you free cloud GPUs instead (next step)."} If you do have an NVIDIA card, install the latest{" "}
          <ExtLink href="https://www.nvidia.com/Download/index.aspx">NVIDIA driver</ExtLink>.
        </p>
      )}
    </CheckRow>
  );

  // ---- Python
  let pyState: CheckState;
  let pyHint: ReactNode = null;
  if (!py.found) {
    pyState = "bad";
    pyHint = (
      <p>
        Python 3.10+ is needed to run experiments locally and to install the Kaggle CLI. Get it from{" "}
        <ExtLink href="https://www.python.org/downloads/windows/">python.org</ExtLink> and tick “Add python.exe to PATH” in the installer,
        or set the interpreter in Settings → General.
      </p>
    );
  } else if (!py.torch) {
    pyState = "warn";
    pyHint = (
      <>
        <p>PyTorch is not installed in this interpreter. Most training scripts need it{cudaGpu ? " (CUDA 12.4 build for your GPU)" : ""}:</p>
        <CommandLine cmd={cudaGpu ? TORCH_CUDA_CMD : TORCH_CPU_CMD} />
      </>
    );
  } else if (cudaGpu && !py.torchCuda) {
    pyState = "warn";
    pyHint = (
      <>
        <p>
          PyTorch {py.torch} is a CPU-only build, so your GPU won’t be used. Reinstall the CUDA build (
          <ExtLink href="https://pytorch.org/get-started/locally/">other versions</ExtLink>):
        </p>
        <CommandLine cmd={`pip install --force-reinstall ${TORCH_CUDA_CMD.slice("pip install ".length)}`} />
      </>
    );
  } else {
    pyState = "ok";
  }
  const python = (
    <CheckRow
      state={pyState}
      title="Python"
      value={py.found ? [py.version, py.path].filter(Boolean).join(" · ") : "not found"}
    >
      {py.found && (
        <div className="flex flex-wrap gap-1.5">
          <Badge tone={py.torch ? "good" : "warn"}>{py.torch ? `torch ${py.torch}` : "no torch"}</Badge>
          {py.torch && (
            <Badge tone={py.torchCuda ? "good" : cudaGpu ? "warn" : "neutral"}>{py.torchCuda ? "CUDA available" : "CPU only"}</Badge>
          )}
        </div>
      )}
      {pyHint}
      {py.detail && <p className="text-fg-subtle">{py.detail}</p>}
    </CheckRow>
  );

  return (
    <>
      {gpu}
      {python}
      <CheckRow state={r.git.found ? "ok" : "bad"} title="Git" value={r.git.found ? r.git.version ?? r.git.path : "not found"}>
        {!r.git.found && (
          <p>
            Agents use Git to track experiment changes. Install{" "}
            <ExtLink href="https://git-scm.com/download/win">Git for Windows</ExtLink>, then click Re-check.
          </p>
        )}
        {r.git.detail && <p className="text-fg-subtle">{r.git.detail}</p>}
      </CheckRow>
      <CheckRow state={r.node.found ? "ok" : "warn"} title="Node.js" value={r.node.found ? r.node.version ?? r.node.path : "not found"}>
        {!r.node.found && (
          <p>
            Optional. Needed to install Claude Code, Codex, Pi or OpenCode with npm. Get the LTS from{" "}
            <ExtLink href="https://nodejs.org/en/download">nodejs.org</ExtLink>.
          </p>
        )}
        {r.node.detail && <p className="text-fg-subtle">{r.node.detail}</p>}
      </CheckRow>
      <CheckRow
        state={r.kaggleCli.found ? "ok" : "warn"}
        title="Kaggle CLI"
        value={r.kaggleCli.found ? r.kaggleCli.version ?? r.kaggleCli.path : "not installed"}
      >
        {!r.kaggleCli.found && (
          <p>
            Optional. Needed only for Kaggle runs. Install it from the Kaggle card under Compute{py.found ? "" : " once Python is installed"}, or run:
          </p>
        )}
        {!r.kaggleCli.found && <CommandLine cmd="python -m pip install --user kaggle" />}
        {r.kaggleCli.detail && <p className="text-fg-subtle">{r.kaggleCli.detail}</p>}
      </CheckRow>
    </>
  );
}
