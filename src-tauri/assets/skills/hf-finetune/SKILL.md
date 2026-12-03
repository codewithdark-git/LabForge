---
name: hf-finetune
description: Fine-tune a Hugging Face model (transformers Trainer or TRL SFT) on a Hub dataset, track metrics in LabForge and save a reproducible checkpoint. Use when the user wants to train or fine-tune a model from the Hub.
---

# Fine-tune a Hub model

## 1. Choose model and data with evidence

- `hf_search` kind=models for candidate checkpoints (prefer popular, recent, right size for the GPU:
  ~1B params max for a T4 16 GB with full fine-tuning in bf16/fp16, larger only with LoRA).
- `hf_search` kind=datasets, then `hf_dataset_info` to confirm splits, column names and a few rows.
  Map the real column names in code; never guess them.

## 2. Script skeleton (train.py)

```python
import json, os, sys
import torch, transformers, datasets
print("versions", torch.__version__, transformers.__version__, datasets.__version__, flush=True)
OUT = os.environ.get("LF_OUT", "outputs")
SMOKE = os.environ.get("SMOKE") == "1"

def lf(**kw):  # LabForge metric line
    print("::lf:: " + json.dumps(kw), flush=True)

class LfCallback(transformers.TrainerCallback):
    def on_log(self, args, state, control, logs=None, **kw):
        if logs:
            lf(step=state.global_step, **{k: v for k, v in logs.items() if isinstance(v, (int, float))})
```

- `TrainingArguments(output_dir=f"{OUT}/checkpoints", save_total_limit=1, report_to=[], seed=42,
  eval_strategy="steps", logging_steps=10, fp16=torch.cuda.is_available())`.
- In smoke mode: `max_steps=2`, `eval_steps=1`, tiny `select(range(64))` subsets.
- After training: `trainer.save_model(f"{OUT}/final")` and save the tokenizer/processor too,
  then print the final eval metric with `lf(...)`.

## 3. Run it

Follow the smoke-test-first skill, then launch the full run. On Kaggle install extras in the command:
`pip install -q -U transformers datasets accelerate evaluate && python train.py`.

## 4. Publish

Everything under `$LF_OUT` is pushed to the project's Hugging Face repo by LabForge (Push to Hub on the
run, or automatically when the project has auto-push on). Mention the repo URL in the final report.
