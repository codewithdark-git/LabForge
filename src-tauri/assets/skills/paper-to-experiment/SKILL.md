---
name: paper-to-experiment
description: Turn a paper or method idea into a minimal, testable experiment with a clear baseline and one changed variable. Use when the user asks to try, reproduce or compare a method from a paper.
---

# From paper to experiment

1. Find the source: `search_papers` (arXiv) or `hf_search` kind=papers. Read the method section with
   `fetch_url` on the arXiv abs/html page. Note the exact setting: dataset, model size, metric,
   hyperparameters, reported number.
2. Look for official code (paper page links, `hf_search` kind=models for released checkpoints). Reuse
   it over re-implementing from the text.
3. Write the hypothesis in one sentence: "Replacing X with Y improves <metric> on <data> because ...".
4. Design the smallest experiment that can falsify it:
   - Baseline = current best code, unchanged.
   - Treatment = exactly one change.
   - Same data, eval, seed and compute budget for both.
5. Record both with `record_experiment` (the baseline first if there is none) so the research memory
   keeps the result even if this chat ends.
6. Report: the paper's claim, your measured effect, and whether it transfers to this setting.
   Cite arXiv ids.
