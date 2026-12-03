---
name: smoke-test-first
description: Validate a training script with a tiny, fast run before launching the real experiment. Use before any run that takes more than a few minutes or uses a GPU.
---

# Smoke test first

A full run that crashes after 40 minutes wastes the GPU quota and the user's time. Always prove the
script works end to end on a tiny budget first.

## Steps

1. Add a fast path to the script, controlled by an environment variable or flag, for example
   `SMOKE=1` or `--max-steps 2`:
   - 1-2 training steps, 1 eval step, a few dozen samples (`dataset.select(range(64))`).
   - Same code path as the real run: same model, same collator, same metric, same checkpoint saving.
2. Make the script fail fast and loud:
   - Print package versions (torch, transformers, datasets) at start.
   - Assert the dataset columns you use exist; print the first example's keys.
   - No placeholder names (`your-model-here`), no silently skipped errors.
3. Print metrics as `::lf:: {"step": N, "loss": x, "<metric>": y}` lines, including at least one eval metric.
4. Launch the smoke run (CPU is fine unless the code needs CUDA) and wait for it.
5. Only when it exits 0 and printed the eval metric: launch the real run with exactly the same file,
   only the budget flag changed.

## Pre-flight checklist (write it in your reply before the real launch)

- [ ] Smoke run id and result (exit 0, metric printed)
- [ ] Dataset, split and columns verified
- [ ] Eval data is held out (no leakage)
- [ ] Checkpoints and final model saved under `$LF_OUT`
- [ ] Budget: epochs/steps x time per step fits the run (Kaggle GPU sessions stop at 12 h)
- [ ] GPU requested only if the run needs one

Never "fix" a failure by changing what the user asked for (smaller model, LoRA instead of full fine-tune,
fewer classes) without saying so and asking.
