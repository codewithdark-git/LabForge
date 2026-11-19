# LabForge remote runner (MIT). Shared by the Kaggle and Colab backends.
#
# Contract (receipts are the only evidence of a run's state):
#   <out>/started      created exclusively when the command starts
#   <out>/run.log      combined stdout+stderr, flushed line by line
#   <out>/heartbeat    unix time, rewritten every 20s while running
#   <out>/exit.json    {"exit_code", "ended_at", "cancelled"} written atomically at the end
#   <out>/cancel.request  if it appears, the runner kills the command (cooperative cancel)
# Metric lines look like:  ::lf:: {"step": 10, "loss": 1.23}
import json, os, shutil, signal, subprocess, sys, threading, time, zipfile


def _atomic_write(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def lf_run(snapshot, out, command, run_id, workdir=None):
    os.makedirs(out, exist_ok=True)
    started = os.path.join(out, "started")
    if os.path.exists(started) and os.path.exists(os.path.join(out, "exit.json")):
        print("[labforge] this run already finished; refusing to start it twice")
        return
    workdir = workdir or os.path.join(os.getcwd(), "lf_" + run_id)
    repo = os.path.join(workdir, "repo")
    if os.path.isdir(repo):
        shutil.rmtree(repo, ignore_errors=True)
    os.makedirs(repo, exist_ok=True)
    with zipfile.ZipFile(snapshot) as z:
        z.extractall(repo)
    _atomic_write(started, json.dumps({"started_at": time.time(), "run_id": run_id}))

    env = dict(os.environ)
    env.update({"LF_RUN_ID": run_id, "LF_OUT": out, "PYTHONUNBUFFERED": "1"})
    log_path = os.path.join(out, "run.log")
    log = open(log_path, "a", buffering=1)
    log.write("[labforge] run %s starting: %s\n" % (run_id, command))
    try:
        import torch  # noqa
        log.write("[labforge] torch %s cuda=%s %s\n" % (
            torch.__version__, torch.cuda.is_available(),
            torch.cuda.get_device_name(0) if torch.cuda.is_available() else ""))
    except Exception:
        pass
    log.flush()

    proc = subprocess.Popen(command, shell=True, cwd=repo, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, bufsize=1,
                            preexec_fn=os.setsid if hasattr(os, "setsid") else None)
    state = {"cancelled": False, "done": False}

    def side():
        while not state["done"]:
            try:
                _atomic_write(os.path.join(out, "heartbeat"), str(time.time()))
            except Exception:
                pass
            if os.path.exists(os.path.join(out, "cancel.request")) and not state["cancelled"]:
                state["cancelled"] = True
                log.write("\n[labforge] cancel requested; stopping\n")
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                except Exception:
                    proc.terminate()
            for _ in range(20):
                if state["done"]:
                    break
                time.sleep(1)

    t = threading.Thread(target=side, daemon=True)
    t.start()
    for line in proc.stdout:
        sys.stdout.write(line)
        log.write(line)
    code = proc.wait()
    state["done"] = True
    log.write("\n[labforge] exited with code %s\n" % code)
    log.flush()
    os.fsync(log.fileno())
    log.close()
    _atomic_write(os.path.join(out, "exit.json"),
                  json.dumps({"exit_code": code, "ended_at": time.time(), "cancelled": state["cancelled"]}))
    return code


if __name__ == "__main__":
    lf_run(os.environ["LF_SNAPSHOT"], os.environ["LF_OUT"], os.environ["LF_COMMAND"],
           os.environ.get("LF_RUN_ID", "run"), os.environ.get("LF_WORK"))
