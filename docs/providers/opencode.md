# OpenCode Go

Tagvico connects directly to OpenCode Go's OpenAI-compatible subscription API.
It uses the API key from your Go account; Tagvico does not install or automate
the OpenCode CLI.

## Setup

1. Subscribe to OpenCode Go and copy its API key.
2. In Tagvico Settings, choose **OpenCode Go**.
3. Paste the key, keep the default Go gateway, and choose a model from the
   current Go catalog.
4. Save to run the connection check.

Equivalent environment configuration:

```dotenv
AI_PROVIDER=opencode
OPENCODE_API_KEY=...
OPENCODE_BASE_URL=https://opencode.ai/inference/go/openai/v1
OPENCODE_MODEL=glm-5.3-flash
```

A saved `https://opencode.ai/zen/go/v1` address keeps working.

> **Before you use it for documents:** OpenCode describes Go as "designed for
> OpenCode and other coding agents" and watches the traffic for abuse. Filing
> documents is a different use. Whether your account may do that is between you
> and OpenCode; an API provider such as OpenRouter has no such condition.

Tagvico sends the `x-opencode-session` header the gateway requires since it
rejects every request without one.

`glm-5.3-flash` ($0.15/$0.50 per 1M input/output tokens, no data retention) is
the starting point. `deepseek-v4.1-flash` has a larger allowance but works only
when the "Global" region is allowed in the OpenCode privacy settings. Tagvico
lists the models that answer on the Chat Completions API; Go also has models
that only work on other APIs, for example `gpt-6-luna` and the Claude models.

Checked on 2026-12-31. Prices and allowances are set by OpenCode.

Official references: [OpenCode Go](https://opencode.ai/go) and
[Go API endpoints and models](https://opencode.ai/docs/go/).
