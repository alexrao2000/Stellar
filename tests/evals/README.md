# Stellar Chat evals

The suite runs Stellar’s chat handler against synthetic account records. It
checks which records the model reads, the fields in plans and reviewable drafts,
and key facts in the reply. A fixed date and timezone make time-sensitive cases
repeatable.

This command validates the cases without making API calls. Run it from the
repository root.

```sh
PYTHONPATH=. python tests/evals/run_chat.py
```

Set `OPENAI_API_KEY` in the process for the live comparison.

```sh
PYTHONPATH=. python tests/evals/run_chat.py --live --output /tmp/stellar-chat-eval.json
```

By default this compares Auto, GPT‑5.4 mini at low effort, and GPT‑5.4 at
medium effort, twice per case. Repeat `--profile` to pick profiles (including
`luna-medium`) and `--case` to pick fixture IDs. The JSON contains only
synthetic replies, tool reads, token counts, timings, and grading outcomes.
Dollar figures are estimates from reported tokens at standard text rates,
excluding any separate cache-write fees. Recheck wording-based failures
against the reply. The plan checks cover the handoff to the calendar planner.

## Initial comparison

The December 4, 2026 run used 20 cases twice per profile. A median is for a
local eval turn, including the live model calls.

| Profile | Passes | Complex cases | Median | Estimated cost for 40 turns |
| --- | ---: | ---: | ---: | ---: |
| Auto (Luna on every turn) | 38/40 | 24/26 | 1.99 s | $0.0074 |
| GPT‑5.4 mini, Low | 38/40 | 24/26 | 2.60 s | $0.1140 |
| GPT‑5.4, Medium | 39/40 | 25/26 | 4.06 s | $0.4888 |

All misses were on the same future booking. In those attempts, the models
calculated the correct time interval and used the task series active today.
GPT‑5.4 looked up the series active on the booking date once in two attempts.
In a separate experiment, Luna passed four out of four attempts with the
following instruction appended locally to the chat prompt.

> For exact bookings, first read the tasks for the local date when the booking
> starts, even when you already know a series ID from another date. Use the
> series ID returned for that start date.
