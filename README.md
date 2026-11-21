# LabForge

**A research lab on your desktop.** LabForge is an open-source Windows app where you chat with an AI research agent that reads your code, runs experiments on your PC or on a free Kaggle GPU, and reports the results back in plain language when each run finishes.

![LabForge dashboard: projects, Kaggle GPU quota and recent GPU runs](docs/screenshot.png)

**[Download LabForge →](https://github.com/codewithdark-git/LabForge/releases/latest)** for Windows 10 and 11.

## Why LabForge

- **Your projects stay folders on your disk.** Every run starts from a snapshot of the folder, so your files are never changed behind your back.
- **Free compute.** Run on this PC, or on Kaggle's free GPUs (about 30 GPU hours a week) with your own Kaggle account.
- **Runs report back.** Launch a long experiment and leave the chat. When it ends, the agent writes up what happened, with the numbers.
- **You choose how much the agent may do.** Manual asks before every change, Auto asks only for shell commands, GPU runs and runs after it edited files, and YOLO never asks.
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

### Runs
- Live log, metric charts (print `::lf:: {"step": 1, "loss": 0.9}` from your script) and a status timeline.
- **Resources in the side panel:** CPU and memory of the run's own process on this PC, or per-GPU utilization, memory, power and temperature on Kaggle (sampled with `nvidia-smi` every 5 s).
- Kaggle runs pick the accelerator (2 × T4, L4) and stream their log while they run.

### Settings
- **Global settings** for appearance, notifications, model providers and your Kaggle account.
- **Project settings** for the folder, run command, default compute, default model and permission, and extra instructions for the agent.

## Build from source

Requirements: [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs) stable and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for Windows.

```bash
npm ci
npm run tauri dev      # run in development
npm run tauri build    # build the installer
```

To use Kaggle, install the CLI (`pip install kaggle`) and paste your API token in **Settings → Kaggle account**.

## Support

LabForge is free and has no ads. If it helps your research, use **Support us** in the app, or star the repository.

## License

[MIT](LICENSE). LabForge is a clean-room rebuild inspired by [alphaXiv/OpenResearch](https://github.com/alphaXiv/OpenResearch) (MIT).
