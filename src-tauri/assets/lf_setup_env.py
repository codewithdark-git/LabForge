"""Set up the project's Python environment in the project folder (run by Labmoss).

usage: python lf_setup_env.py [--gpu 0|1] [--recreate]

1. Uses the project's .venv (or venv); creates .venv when there is none.
2. On a PC with an NVIDIA GPU, installs the CUDA build of PyTorch when the project uses PyTorch,
   picking the newest CUDA build the driver supports.
3. Installs requirements.txt, then the project itself when it has pyproject.toml or setup.py.
4. Checks the result and says plainly what works.
Uses uv when it is installed (much faster), pip otherwise.
"""
import json
import os
import re
import shutil
import subprocess
import sys

ROOT = os.getcwd()
CUDA_BUILDS = [((12, 8), "cu128"), ((12, 6), "cu126"), ((12, 4), "cu124"), ((12, 1), "cu121"), ((11, 8), "cu118")]
TORCH_PKGS = ("torch", "torchvision", "torchaudio")
STEPS = 5


def say(step, text):
    print(f"[setup] {text}", flush=True)
    print("::lf:: " + json.dumps({"step": step, "of": STEPS}), flush=True)


def run(cmd, check=True):
    print("> " + " ".join(f'"{c}"' if " " in c else c for c in cmd), flush=True)
    code = subprocess.call(cmd, cwd=ROOT)
    if check and code != 0:
        raise SystemExit(f"[setup] this step failed (exit code {code}); see the lines above")
    return code


def venv_python():
    for name in (".venv", "venv"):
        p = os.path.join(ROOT, name, "Scripts", "python.exe") if os.name == "nt" else os.path.join(ROOT, name, "bin", "python")
        if os.path.isfile(p):
            return p
    return None


def driver_cuda():
    """The newest CUDA version the NVIDIA driver supports, e.g. (12, 6); None without a GPU."""
    smi = shutil.which("nvidia-smi")
    if not smi:
        return None
    try:
        out = subprocess.run([smi], capture_output=True, text=True, timeout=30).stdout
    except Exception:
        return None
    m = re.search(r"CUDA Version:\s*(\d+)\.(\d+)", out)
    return (int(m.group(1)), int(m.group(2))) if m else None


def project_text():
    text = ""
    for name in ("requirements.txt", "pyproject.toml", "setup.py", "setup.cfg", "environment.yml"):
        p = os.path.join(ROOT, name)
        if os.path.isfile(p):
            with open(p, encoding="utf-8", errors="replace") as f:
                text += f.read().lower() + "\n"
    return text


def torch_state(py):
    """(installed, cuda works, version, device) of torch in this Python."""
    code = (
        "import json\n"
        "try:\n"
        "    import torch\n"
        "    ok = torch.cuda.is_available()\n"
        "    print(json.dumps([True, ok, torch.__version__, torch.cuda.get_device_name(0) if ok else None]))\n"
        "except ImportError:\n"
        "    print(json.dumps([False, False, None, None]))\n"
    )
    try:
        out = subprocess.run([py, "-c", code], capture_output=True, text=True, timeout=300, cwd=ROOT).stdout.strip().splitlines()
        return tuple(json.loads(out[-1]))
    except Exception:
        return (False, False, None, None)


def installed_torch_pkgs(py):
    code = "import importlib.util as u, json; print(json.dumps([n for n in %r if u.find_spec(n)]))" % (TORCH_PKGS,)
    try:
        out = subprocess.run([py, "-c", code], capture_output=True, text=True, timeout=120, cwd=ROOT).stdout.strip().splitlines()
        return json.loads(out[-1])
    except Exception:
        return []


def main():
    args = sys.argv[1:]
    want_gpu = "--gpu" not in args or args[args.index("--gpu") + 1] != "0"
    uv = shutil.which("uv")

    say(1, "Python environment in " + ROOT)
    py = venv_python()
    if py and "--recreate" in args:
        shutil.rmtree(os.path.dirname(os.path.dirname(py)), ignore_errors=True)
        py = None
    if py:
        print(f"[setup] using the existing environment: {py}", flush=True)
    else:
        print(f"[setup] creating .venv with {sys.executable} (Python {sys.version.split()[0]})", flush=True)
        if uv:
            run([uv, "venv", ".venv", "--python", sys.executable, "--seed"])
        else:
            run([sys.executable, "-m", "venv", ".venv"])
        py = venv_python()
        if not py:
            raise SystemExit("[setup] the environment was not created; see the lines above")

    def pip(*more):
        base = [uv, "pip", "install", "--python", py] if uv else [py, "-m", "pip", "install", "--disable-pip-version-check"]
        return base + list(more)

    if not uv:
        run([py, "-m", "pip", "install", "--disable-pip-version-check", "-q", "--upgrade", "pip"], check=False)

    text = project_text()
    uses_torch = bool(re.search(r"(^|[\s\"'\[,])torch([\s=<>!~;\[,\"']|$)", text, re.M)) or bool(installed_torch_pkgs(py))
    cuda = driver_cuda() if want_gpu else None

    say(2, "PyTorch for the GPU")
    if not uses_torch:
        print("[setup] the project does not use PyTorch: nothing to do", flush=True)
    elif not cuda:
        print("[setup] no NVIDIA GPU found (or the run should not use it): the normal PyTorch from the requirements is used", flush=True)
    else:
        have, works, version, _ = torch_state(py)
        if have and works:
            print(f"[setup] PyTorch {version} already uses the GPU", flush=True)
        else:
            pkgs = [p for p in TORCH_PKGS if p in text or p in installed_torch_pkgs(py)] or ["torch"]
            if "torch" not in pkgs:
                pkgs.insert(0, "torch")
            print(f"[setup] the driver supports CUDA {cuda[0]}.{cuda[1]}; installing the CUDA build of {', '.join(pkgs)}", flush=True)
            done = False
            for need, tag in CUDA_BUILDS:
                if cuda < need:
                    continue
                url = f"https://download.pytorch.org/whl/{tag}"
                extra = ["--reinstall"] if uv else ["--force-reinstall"]
                if run(pip(*extra, *pkgs, "--index-url", url), check=False) == 0:
                    print(f"[setup] installed PyTorch for {tag}", flush=True)
                    done = True
                    break
                print(f"[setup] no {tag} build fits; trying an older CUDA build", flush=True)
            if not done:
                print("[setup] could not install a CUDA build of PyTorch; the GPU will not be used", flush=True)

    say(3, "requirements")
    req = os.path.join(ROOT, "requirements.txt")
    if os.path.isfile(req):
        run(pip("-r", "requirements.txt"))
    else:
        print("[setup] no requirements.txt", flush=True)

    say(4, "the project itself")
    if os.path.isfile(os.path.join(ROOT, "pyproject.toml")) or os.path.isfile(os.path.join(ROOT, "setup.py")):
        run(pip("-e", "."))
    else:
        print("[setup] no pyproject.toml or setup.py: nothing to install", flush=True)

    say(5, "check")
    have, works, version, device = torch_state(py) if uses_torch else (False, False, None, None)
    if uses_torch and cuda and have and not works:
        # A requirement may have pulled the CPU build back in.
        print("[setup] a requirement replaced the CUDA build of PyTorch; putting it back", flush=True)
        for need, tag in CUDA_BUILDS:
            if cuda >= need and run(pip("--force-reinstall" if not uv else "--reinstall", "--no-deps", "torch",
                                        "--index-url", f"https://download.pytorch.org/whl/{tag}"), check=False) == 0:
                break
        have, works, version, device = torch_state(py)
    print(f"[setup] environment: {py}", flush=True)
    if uses_torch:
        if works:
            print(f"[setup] PyTorch {version} uses the GPU: {device}", flush=True)
        elif have:
            print(f"[setup] PyTorch {version} is installed but runs on the CPU only", flush=True)
        else:
            print("[setup] PyTorch is not installed", flush=True)
    print("[setup] done. Labmoss uses this environment for every command and run in this project.", flush=True)


if __name__ == "__main__":
    main()
