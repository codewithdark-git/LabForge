# LabForge

**A research lab on your desktop.** LabForge is an open-source Windows app where you chat with an AI research agent that reads your code, runs experiments on your PC or on a free Kaggle GPU, and reports the results back in plain language when each run finishes.

![LabForge dashboard: projects, Kaggle GPU quota and recent GPU runs](docs/screenshot.png)

**[Download LabForge →](https://github.com/codewithdark-git/LabForge/releases/latest)** for Windows 10 and 11.

## Why LabForge

- **Your projects stay folders on your disk.** Every run starts from a snapshot of the folder, so your files are never changed behind your back.
- **Free compute.** Run on this PC, or on Kaggle's free GPUs (about 30 GPU hours a week) with your own Kaggle account.
- **Runs report back.** Launch a long experiment and leave the chat. When it ends, the agent writes up what happened, with the numbers.
- **You choose how much the agent may do.** Manual asks before every change, Auto asks only for shell commands, GPU runs and runs after it edited files, YOLO never asks, and AutoResearch runs a whole experiment loop on its own within a run budget.
- **Kaggle projects stay on Kaggle.** When a project's environment is Kaggle, the agent has no local shell at all: every command runs in a Kaggle notebook.
- **Research that compounds.** Every experiment is archived with its metric; LabForge (not the model) decides keep or discard, and the agent learns from past wins and failures.
- **Open models.** The built-in agent works with NVIDIA NIM, OpenRouter, Groq, Ollama, LM Studio or any OpenAI-compatible endpoint.

## Features

### Dashboard
- Every project at a glance: its latest run, key metric and compute used this week.
- **Compute shows only what you use:** CPU time for runs on this PC, Kaggle GPU hours for Kaggle projects.
- Kaggle's live GPU quota, GPU time per project, and recent GPU runs with utilization, memory, power and energy.

### Chat with the agent
- The agent reads and edits files in the project, runs commands and launches experiments.
- Approve or deny each request in a bar just above the message box (Enter approves, Esc denies).
- Pick the model and the permission mode (**Manual / Auto / YOLO**) right next to the input.
- Long runs park the chat; the result arrives as a short report, once, without polling.
- **Effort** (Low, Medium, High, XHigh, Ultra) sets how many steps the agent may take; Ultra combines the ML Intern, AutoResearch and the research memory.
- **ML Intern**: an agent persona for ML work that looks up papers, Hub models and datasets before writing training code, smoke-tests first, then launches the real run.
- Each step shows in plain language with its duration, plus the agent's live plan and any sub-agent's progress.

### Research and AutoResearch
- Set a goal (metric, direction, target); AutoResearch establishes a baseline, then proposes, runs and records one change at a time until it reaches the target or uses its run budget.
- The Research page charts every experiment, marks the best one, and keeps short lessons that every later chat sees.
- The agent can restore the code of the best run after a failed idea.

### Skills and sub-agents
- Skills are `SKILL.md` playbooks (Agent Skills format). Five come bundled; create your own or install one from GitHub, globally or per project.
- The agent can hand a self-contained task to a read-only sub-agent (researcher, explorer, reviewer, or your own) and gets back only the summary.

### Hugging Face
- Connect a token to search Hub models, datasets and papers, and push each run (code snapshot, run card, metrics, log, checkpoints) to a repo, by hand or automatically when a run succeeds.

### Runs
- Live log, metric charts (print `::lf:: {"step": 1, "loss": 0.9}` from your script) and a status timeline.
- **Resources in the side panel:** CPU and memory of the run's own process on this PC, or per-GPU utilization, memory, power and temperature on Kaggle (sampled with `nvidia-smi` every 5 s).
- Kaggle runs pick the accelerator (2 × T4, L4) and stream their log while they run.

### Settings
- **Global settings** for appearance, notifications, model providers, your Kaggle account and Hugging Face.
- **Project settings** for the folder, run command, environment (this PC or Kaggle), default model, permission and effort, the Hub repo, and extra instructions for the agent.

## Build from source

Requirements: [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs) stable and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for Windows.

```bash
npm ci
npm run tauri dev      # run in development
npm run tauri build    # build the installer
```

To use Kaggle, install the CLI (`pip install kaggle`) and paste your API token in **Settings → Kaggle account**.

### End-to-end tests

`npm run e2e` drives a running dev app through its own commands, so Kaggle and Hugging Face calls use the tokens saved in the app. It covers credentials, the Kaggle quota, a local run, small and large Kaggle runs (including the code-dataset path for projects over Kaggle's 1 MB notebook limit) and, with `--hf-repo <you/repo>`, a Hub push. Start the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` first; see the header of [e2e/run.mjs](e2e/run.mjs) for options.

## Support

LabForge is free and has no ads. If it helps your research, use **Support us** in the app, or star the repository.

## License

[MIT](LICENSE). LabForge is a clean-room rebuild inspired by [alphaXiv/OpenResearch](https://github.com/alphaXiv/OpenResearch) (MIT).
