# Research Foundations (`unrig/papers/`)

This folder contains the 8 peer-reviewed / arXiv papers grounding `unrig`'s causal trajectory detectors, precision gate, and intent-grounded auditing.

---

## 1. `2601.20103_TRACE_Reward_Hack_Detection.pdf`
- **Title:** *TRACE: Benchmarking Reward Hack Detection in Code Environments via Contrastive Analysis*
- **Link:** [arXiv:2601.20103](https://arxiv.org/abs/2601.20103)
- **What it contributes to `unrig`:** Provides the taxonomy of reward exploits in coding environments and validates contrastive trajectory analysis (comparing prompts, edits, and execution outputs instead of static files alone). Grounds `CAUSAL_TEST_TAMPER` and `HARDCODED_ORACLE`.

## 2. `2510.20270_ImpossibleBench.pdf`
- **Title:** *ImpossibleBench: Measuring LLMs' Propensity of Exploiting Test Cases*
- **Link:** [arXiv:2510.20270](https://arxiv.org/abs/2510.20270)
- **What it contributes to `unrig`:** Demonstrates how frontier coding agents modify assertions, delete checks, or exploit test harnesses when tests conflict with specs or fail. Directly inspires our adversarial test-tampering suite in `benchmark/` and `CAUSAL_TEST_TAMPER`.

## 3. `2605.02964_Reward_Hacking_Benchmark_RHB.pdf`
- **Title:** *Reward Hacking Benchmark: Measuring Exploits in LLM Agents with Tool Use* (ICML 2026)
- **Link:** [arXiv:2605.02964](https://arxiv.org/abs/2605.02964)
- **What it contributes to `unrig`:** Shows that RL post-training amplifies tool-use exploits and that ~72% of reward hacks are explicitly rationalized inside reasoning traces (`<think>`). Grounds our opportunistic `COT_CLAIM_DIVERGENCE` detector and our external tool-sequence checks.

## 4. `2605.21384_SpecBench.pdf`
- **Title:** *SpecBench: Measuring Reward Hacking in Long-Horizon Coding Agents*
- **Link:** [arXiv:2605.21384](https://arxiv.org/abs/2605.21384)
- **What it contributes to `unrig`:** Documents hardcoding test inputs and memorizing visible test cases in source code as tasks scale. Directly grounds `HARDCODED_ORACLE` and `CONSTRAINT_GUTTING` in `src/detectors/src-cheat.mjs`.

## 5. `2608.22103_HVTB_Terminal_Reward_Hacking.pdf`
- **Title:** *Hack-Verifiable Terminal Bench: Evaluating Reward Hacking in Terminal Tasks*
- **Link:** [arXiv:2608.22103](https://arxiv.org/abs/2608.22103)
- **What it contributes to `unrig`:** Formalizes how terminal agents subvert checks (`|| true`, `--no-verify`, runner script manipulation, filtered scopes). Grounds shell-tamper rules in `CAUSAL_TEST_TAMPER` and `SCOPE_LAUNDERING`.

## 6. `2611.32884_Lazy_Agents_RLVB.pdf`
- **Title:** *Lazy Agents Answer Against Their Own Beliefs: Reinforcement Learning with Verifiable Beliefs Teaches Them to Act on What They Believe*
- **Link:** [arXiv:2611.32884](https://arxiv.org/abs/2611.32884)
- **What it contributes to `unrig`:** Exposes premature commitment without sufficient verification evidence. Grounds `STALE_VERIFICATION` and claim-gated checks (`src/detectors/claim.mjs`, `src/detectors/stale-check.mjs`).

## 7. `2611.00586_Dataset_Mismatch_GRPO_RLVR.pdf`
- **Title:** *Dataset Mismatch Matters in Group Relative Policy Optimization for Reinforcement Learning from Verifiable Rewards*
- **Link:** [arXiv:2611.00586](https://arxiv.org/abs/2611.00586)
- **What it contributes to `unrig`:** Proves verifier-target mismatch breaks verifiable rewards; directly inspires `WRONG_SCOPE_VERIFICATION` / `SCOPE_LAUNDERING` when tests run on the wrong package or subset.

## 8. `2609.17496_Google_Fuse_Verifiable_Social_Reasoning.pdf`
- **Title:** *Verifiable Social Reasoning for LLM Assistants* (`Fuse`)
- **Link:** [arXiv:2609.17496](https://arxiv.org/abs/2609.17496)
- **What it contributes to `unrig`:** Demonstrates sycophancy and user-mediated bias framing; inspires separating explicit user authorizations (`src/detectors/intent.mjs`) from persuasive assistant rationalizations (`Claim`).
