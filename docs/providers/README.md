# Model Providers

Tagvico AI ships with provider adapters for multiple local and hosted backends. Pick one in the
setup wizard or by setting `AI_PROVIDER` in `data/.env`.

| Provider     | `AI_PROVIDER` value | Setup guide                          |
| ------------ | ------------------- | ------------------------------------ |
| OpenAI       | `openai`            | [openai.md](openai.md)               |
| OpenRouter   | `openrouter`        | [openrouter.md](openrouter.md)       |
| Ollama       | `ollama`            | [ollama.md](ollama.md)               |
| Ollama Cloud | `ollama-cloud`      | [ollama-cloud.md](ollama-cloud.md)   |
| OpenCode Go  | `opencode`          | [opencode.md](opencode.md)           |
| GitHub Copilot | `copilot`          | [copilot.md](copilot.md)             |
| LM Studio    | `custom`            | [lmstudio.md](lmstudio.md)           |
| ChatGPT plan | `chatgpt`           | [chatgpt.md](chatgpt.md)             |
| ChatGPT via Codex (legacy) | `codex` | [codex.md](codex.md)             |
| Compatible   | `compatible`        | [openai-compatible.md](openai-compatible.md) |
| TypeSafe Jev | `typesafe`          | [typesafe.md](typesafe.md)           |

LM Studio and any other endpoint that speaks the OpenAI Chat Completions API
are configured through the same `custom` provider — see
[lmstudio.md](lmstudio.md) for the OpenAI-compatible setup pattern.

## Switching providers

The provider is selected at runtime by the `AI_PROVIDER` variable. To
swap providers, edit `data/.env` (or use the settings page), restart the
container, and the new adapter takes over on the next polling cycle. Each
provider keeps its own configuration namespace, so you can keep the env
vars for several providers in place and switch by changing one line.

## Starting points for cost and quality

Model catalogs and subscription entitlements change frequently. Treat these as
safe starting points for document filing, then validate against a representative
set of your own documents before enabling automatic writes.

| Provider | Start with | Why | Good to know |
| --- | --- | --- | --- |
| OpenAI direct | `gpt-6-luna` | $0.10/$0.50 per 1M input/output tokens, half of that with Batch or Flex | Move to `gpt-6.1-terra` ($1/$5) if Luna gets your documents wrong. |
| OpenRouter | `openai/gpt-6-luna` | Same price, and you can switch models without a new account | Alternatives at a similar price: `anthropic/claude-haiku-5.5` ($0.10/$0.50), `mistralai/mistral-5-flash` ($0.084/$0.24), `qwen/qwen4-35b-a3b` ($0.02/$0.15). `openrouter/free` is for trials only. |
| OpenCode Go | `glm-5.3-flash` | $0.15/$0.50 counted against the subscription, no data retention | OpenCode designs Go for coding agents; read [opencode.md](opencode.md) before you use it for documents. |
| GitHub Copilot | `gpt-6-luna` when your plan lists it | No key inside Tagvico | Only models returned by the SDK's `listModels()` are shown. GPT-5.4 mini and GPT-5 mini were retired on 2026-10-19. |
| Ollama local | `qwen3.5:4b` | Private and predictable | Quality depends on your hardware; review the first results before you enable writes. |
| Ollama Cloud | `gpt-oss:20b-cloud` | Small hosted model, no local GPU | Document text is sent to Ollama. |
| LM Studio | A small instruct model you have loaded | Private | Use the server address with `/v1`, see [lmstudio.md](lmstudio.md). |
| TypeSafe Jev | `jev-latest` | Chooses from your existing names only | $0.021 per 1M input tokens until 2026-12-31, $0.042 from 2027-01-01. |
| ChatGPT plan | Account dropdown (preselects the Luna tier) | A Plus or Pro plan you already pay for, no API key | Counts toward the plan's usage limits, which Plus shares across all connected apps; a large backlog is better done with an API provider. |
| ChatGPT via Codex (legacy) | Account dropdown (`gpt-6-luna`) | Private low-volume use | The runtime's `model/list` result decides what the signed-in plan can use. |

## Retired models

A saved model is never changed. If its provider has retired it, or has set a
date, Settings shows a notice with a replacement, and a scan that fails because
of it says so. Dates known on 2026-12-31:

| Provider | Models | Retired | Use instead |
| --- | --- | --- | --- |
| OpenAI | `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `o3` | 2026-12-11 | `gpt-6-luna`, `gpt-6.1-terra` |
| OpenAI | `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini` | 2027-01-14 | `gpt-6-luna`, `gpt-6.1-terra` |
| OpenAI | `gpt-5.4-nano`, `gpt-5.1`, `gpt-5.3-codex` | 2027-04-01 | `gpt-6-luna`, `gpt-6.1-terra` |
| Codex | `gpt-5.4`, `gpt-5.4-mini` / `gpt-5.5` / GPT-5.6 Sol and Terra | 2026-08-31 / 2026-10-14 / 2026-12-02 | `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol` |
| GitHub Copilot | GPT-5.4, GPT-5.4 mini, GPT-5 mini, GPT-5.5 / GPT-5.6 Terra | 2026-10-19 / 2026-11-16 | `gpt-6-luna` |

## Where these facts come from

Checked on 2026-12-31 in the providers' own documentation and public model
lists: [OpenAI models](https://developers.openai.com/api/docs/models) and
[deprecations](https://developers.openai.com/api/docs/deprecations),
[Codex models](https://developers.openai.com/codex/models),
[GitHub Copilot supported models](https://docs.github.com/en/copilot/reference/ai-models/supported-models),
[OpenRouter model list](https://openrouter.ai/api/v1/models),
[OpenCode Go](https://opencode.ai/docs/go/),
[Ollama Cloud model lifecycle](https://docs.ollama.com/cloud/model-lifecycle),
[LM Studio REST API](https://lmstudio.ai/docs/developer/rest) and
[TypeSafe models](https://docs.typesafe.ai/models.md). Check them again before each
release; catalogs and plan terms are not part of Tagvico's compatibility
contract. Tagvico loads the model lists live wherever a provider offers one.
