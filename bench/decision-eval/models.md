# OpenRouter candidates for Chinese decision questions

Public metadata retrieved 2026-12-16 17:30–17:32 UTC. No credentials, inference requests or decision records were used. These are candidates for validation. The catalog cannot establish which model predicts a user's choice or recognizes when to ask.

## Routes and prices

The [model catalog](https://openrouter.ai/api/v1/models) supplied the shortlist. Model links below give endpoint metadata. Prices are USD per million uncached text input and output tokens on the named route. Context is in tokens. Each route advertises `temperature`, `max_tokens`, `response_format` and `structured_outputs`. The last three rows also advertise `reasoning`. Availability of a parameter does not establish correct JSON output or guarantee that reasoning is active by default.

| Model | Provider slug | Input | Output | Context | First token p50 / p95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| [qwen/qwen3-30b-a3b-instruct-2507](https://openrouter.ai/api/v1/models/qwen/qwen3-30b-a3b-instruct-2507/endpoints) | [nebius/fp8](https://openrouter.ai/qwen/qwen3-30b-a3b-instruct-2507/providers) | 0.10 | 0.30 | 262,144 | 410 / 1,091.3 |
| [qwen/qwen4-35b-a3b](https://openrouter.ai/api/v1/models/qwen/qwen4-35b-a3b/endpoints) | [deepinfra/fp4](https://openrouter.ai/qwen/qwen4-35b-a3b/providers) | 0.06 | 0.36 | 1,048,576 | 356 / 1,274 |
| [deepseek/deepseek-v4-flash](https://openrouter.ai/api/v1/models/deepseek/deepseek-v4-flash/endpoints) | [deepinfra/fp8](https://openrouter.ai/deepseek/deepseek-v4-flash/providers) | 0.09 | 0.18 | 1,048,576 | 433.5 / 1,190.4 |
| [mistralai/mistral-small-2603](https://openrouter.ai/api/v1/models/mistralai/mistral-small-2603/endpoints) | [mistral/zdr](https://openrouter.ai/mistralai/mistral-small-2603/providers) | 0.15 | 0.60 | 262,144 | 438 / 2,150.6 |

Provider links give OpenRouter's 30-minute endpoint statistics and data policies. The endpoint API returned null latency fields, so the table uses each provider page's matching `provider_slug` and its `stats.p50_latency` and `stats.p95_latency`, rounded to at most one decimal place. These are recent traffic samples. Measure full response time separately on the same held-out questions. Use actual billed costs for comparisons. For example, Qwen4's catalog price of $0.024/$0.144 belongs to a different route.

## What each comparison tests

- Qwen3 Instruct provides a multilingual, non-thinking baseline for following Chinese instructions and returning a constrained choice.
- Qwen4 has the lowest input price and lowest median first-token latency here. Compare it with Qwen3 on longer backgrounds where a short qualification can change the answer.
- DeepSeek Flash has the lowest output price. Test whether it can resolve conflicting advice without guessing on decisions reserved for the user.
- Mistral Small 4 adds a separate reasoning model family and provider. Check whether it catches must-ask cases that both Qwen variants and DeepSeek miss, and whether any gain warrants its higher cost.

## Retention and routing

All four exact routes appeared in the [ZDR endpoint list](https://openrouter.ai/api/v1/endpoints/zdr). Their linked provider pages reported `is_zdr=true` and false for training, prompt retention, publication and safety retention. Recheck before sending redacted data. The list alone is insufficient. Google Vertex for [Gemini 3.1 Flash Lite](https://openrouter.ai/google/gemini-3.1-flash-lite/providers) appeared there but reported safety retention, so it was excluded.

Use [provider controls](https://openrouter.ai/docs/guides/routing/provider-selection) to restrict `only` to the full slug, disable fallbacks, require supported parameters, deny data collection and request ZDR. Freeze the four eligible routes before starting. Halt on any unavailable route and reconcile billing before resuming. Confirm **ZDR only** for the relevant model groups in account or guardrail settings. [OpenRouter's ZDR policy](https://openrouter.ai/docs/guides/features/zdr) explains that request-level ZDR follows those settings, which can permit safety retention. It also describes a legal safety exception and excludes optional tools and plugins from the routing guarantee. Keep them off and send only redacted text.
