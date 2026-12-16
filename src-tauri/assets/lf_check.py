"""Quick look at a local run before it starts. Prints one problem per line, nothing when fine.

usage: python lf_check.py <script.py or ""> <1 if the run may use the GPU> <1 if this PC has an NVIDIA GPU>
Never imports the project's packages: it only looks at what is installed.
"""
import ast
import importlib.util
import os
import re
import sys


def top_imports(path):
    """Names imported at module level outside try blocks: without them the script cannot start."""
    with open(path, encoding="utf-8", errors="replace") as f:
        tree = ast.parse(f.read(), path)
    names = []
    for node in tree.body:
        if isinstance(node, ast.Import):
            names += [a.name.split(".")[0] for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names.append(node.module.split(".")[0])
    return list(dict.fromkeys(names))


def installed(name):
    if name in sys.builtin_module_names:
        return True
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return True  # cannot tell: say nothing


def torch_is_cpu_only():
    """Read torch/version.py instead of importing torch, which takes seconds."""
    spec = importlib.util.find_spec("torch")
    if not spec or not spec.origin:
        return False
    try:
        with open(os.path.join(os.path.dirname(spec.origin), "version.py"), encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return False
    return re.search(r"^cuda\b[^=\n]*=\s*None\s*$", text, re.M) is not None


def main():
    script, wants_gpu, has_gpu = sys.argv[1], sys.argv[2] == "1", sys.argv[3] == "1"
    names = []
    if script:
        if not os.path.isfile(script):
            print(f"the script {script} does not exist in the project folder")
            return
        # The script's own folder and the project folder are importable when it runs.
        sys.path[0] = os.path.dirname(os.path.abspath(script))
        sys.path.insert(1, os.getcwd())
        try:
            names = top_imports(script)
        except SyntaxError as e:
            print(f"{script} has a syntax error on line {e.lineno}: {e.msg}")
            return
        missing = [n for n in names if not installed(n)]
        if missing:
            print(f"not installed in {sys.executable}: {', '.join(missing)}")
    if wants_gpu and has_gpu and "torch" in names and torch_is_cpu_only():
        print(
            "this PC has an NVIDIA GPU, but the installed PyTorch is the CPU-only build, so the run will use the CPU. "
            "Install a CUDA build (see pytorch.org/get-started) to use the GPU"
        )


if __name__ == "__main__":
    main()
