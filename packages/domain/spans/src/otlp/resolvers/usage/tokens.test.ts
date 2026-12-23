import { cacheHitRate } from "@repo/utils"
import { describe, expect, it } from "vitest"
import type { OtlpKeyValue } from "../../types.ts"
import { resolveTokens } from "./tokens.ts"

function int(key: string, value: number): OtlpKeyValue {
  return { key, value: { intValue: String(value) } }
}

// ─── Shared fixture ──────────────────────────────────────
//
// One canonical scenario used across test groups:
//
//   total input  = 10,000 tokens
//   cache read   =  8,000 tokens
//   cache create =  1,500 tokens
//   non-cached   =    500 tokens
//   total output =    200 tokens
//   reasoning    =     60 tokens
//   non-reasoning=    140 tokens
//   grand total  = 10,200 tokens

const EXPECTED = {
  tokensInput: 500,
  tokensCacheRead: 8_000,
  tokensCacheCreate: 1_500,
  tokensOutput: 140,
  tokensReasoning: 60,
  totalInput: 10_000,
  totalOutput: 200,
  grandTotal: 10_200,
} as const

describe("resolveTokens", () => {
  // ═══════════════════════════════════════════════════════
  // STRATEGY 1: TOTAL-BASED INFERENCE
  //
  // When rawTotal is present, arithmetic alone determines
  // the model — no provider or convention knowledge needed.
  // ═══════════════════════════════════════════════════════

  describe("strategy 1: total-based inference", () => {
    describe("inclusive input detected from total (rawInput + rawOutput === rawTotal)", () => {
      it("subtracts cache when total proves inclusive input", () => {
        const attrs = [
          int("llm.token_count.prompt", 10_000), // inclusive
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
          int("llm.token_count.total", 10_200), // 10000 + 200 → proves inclusive
        ]
        // Provider says additive, but total proves inclusive → total wins
        const r = resolveTokens(attrs, "anthropic")
        expect(r.tokensInput).toBe(EXPECTED.tokensInput)
        expect(r.tokensCacheRead).toBe(EXPECTED.tokensCacheRead)
        expect(r.tokensCacheCreate).toBe(EXPECTED.tokensCacheCreate)
      })

      it("overrides provider heuristic when total disagrees", () => {
        // Hypothetical: passthrough convention with anthropic provider,
        // but the instrumentor already normalized to inclusive before emitting
        const attrs = [
          int("gen_ai.usage.prompt_tokens", 10_000), // instrumentor normalized to inclusive
          int("gen_ai.usage.completion_tokens", 200),
          int("gen_ai.usage.cache_read.input_tokens", 8_000),
          int("gen_ai.usage.total_tokens", 10_200), // proves inclusive
        ]
        const r = resolveTokens(attrs, "anthropic")
        expect(r.tokensInput).toBe(2_000) // 10000 - 8000
      })
    })

    describe("additive input detected from total (rawInput + cache + rawOutput === rawTotal)", () => {
      it("passes through input when total proves additive", () => {
        const attrs = [
          int("llm.token_count.prompt", 500), // additive (non-cached only)
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
          int("llm.token_count.total", 10_200), // 500 + 9500 + 200 → proves additive
        ]
        // Provider says inclusive, but total proves additive → total wins
        const r = resolveTokens(attrs, "openai")
        expect(r.tokensInput).toBe(EXPECTED.tokensInput)
      })
    })

    describe("inclusive output detected from total", () => {
      it("subtracts reasoning when total proves output inclusive", () => {
        const attrs = [
          int("gen_ai.usage.input_tokens", 100),
          int("gen_ai.usage.output_tokens", 200), // includes reasoning
          int("gen_ai.usage.reasoning_tokens", 60),
          int("gen_ai.usage.total_tokens", 300), // 100 + 200 → proves both inclusive
        ]
        const r = resolveTokens(attrs, "gcp.vertex_ai") // provider says additive output
        expect(r.tokensOutput).toBe(140) // total overrides provider
        expect(r.tokensReasoning).toBe(60)
      })
    })

    describe("additive output detected from total", () => {
      it("passes through output when total proves output additive", () => {
        const attrs = [
          int("gen_ai.usage.input_tokens", 100),
          int("gen_ai.usage.output_tokens", 140), // excludes reasoning
          int("gen_ai.usage.reasoning_tokens", 60),
          int("gen_ai.usage.total_tokens", 300), // 100 + 140 + 60 → proves output additive
        ]
        const r = resolveTokens(attrs, "openai") // provider says inclusive output
        expect(r.tokensOutput).toBe(140) // total overrides provider
        expect(r.tokensReasoning).toBe(60)
      })
    })

    describe("both sides determined from total", () => {
      it("additive input + additive output", () => {
        const attrs = [
          int("llm.token_count.prompt", 500),
          int("llm.token_count.completion", 140),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
          int("llm.token_count.completion_details.reasoning", 60),
          int("llm.token_count.total", 10_200), // 500 + 9500 + 140 + 60 → both additive
        ]
        const r = resolveTokens(attrs, "unknown-provider")
        expect(r.tokensInput).toBe(500)
        expect(r.tokensOutput).toBe(140)
      })

      it("inclusive input + inclusive output", () => {
        const attrs = [
          int("llm.token_count.prompt", 10_000),
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
          int("llm.token_count.completion_details.reasoning", 60),
          int("llm.token_count.total", 10_200), // 10000 + 200 → both inclusive
        ]
        const r = resolveTokens(attrs, "unknown-provider")
        expect(r.tokensInput).toBe(500)
        expect(r.tokensOutput).toBe(140)
      })
    })

    describe("partial inference (one sub-category is zero)", () => {
      it("determines input model when only cache exists (reasoning=0)", () => {
        const attrs = [
          int("gen_ai.usage.prompt_tokens", 500), // passthrough key
          int("gen_ai.usage.completion_tokens", 200),
          int("gen_ai.usage.cache_read.input_tokens", 8_000),
          int("gen_ai.usage.total_tokens", 8_700), // 500 + 8000 + 200 → input additive
        ]
        const r = resolveTokens(attrs, "openai") // provider says inclusive, total says additive
        expect(r.tokensInput).toBe(500) // total wins
        expect(r.tokensOutput).toBe(200) // no reasoning → unchanged
      })

      it("determines output model when only reasoning exists (cache=0)", () => {
        const attrs = [
          int("gen_ai.usage.prompt_tokens", 100), // passthrough key
          int("gen_ai.usage.completion_tokens", 140),
          int("gen_ai.usage.reasoning_tokens", 60),
          int("gen_ai.usage.total_tokens", 300), // 100 + 140 + 60 → output additive
        ]
        const r = resolveTokens(attrs, "openai") // provider says inclusive output, total says additive
        expect(r.tokensOutput).toBe(140) // total wins
        expect(r.tokensInput).toBe(100) // no cache → unchanged, falls back to convention/provider
      })
    })

    describe("total absent or zero → falls through to strategies 2+3", () => {
      it("falls back to provider detection when no total attribute exists", () => {
        const attrs = [
          int("llm.token_count.prompt", 500),
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
        ]
        // No total → falls back to provider (anthropic = additive)
        expect(resolveTokens(attrs, "anthropic").tokensInput).toBe(500)
        // No total → falls back to provider (openai = inclusive)
        expect(
          resolveTokens([...attrs.map((a) => (a.key === "llm.token_count.prompt" ? int(a.key, 8_500) : a))], "openai")
            .tokensInput,
        ).toBe(500)
      })
    })

    describe("total present but no match → falls through to strategies 2+3", () => {
      it("falls back when no formula reproduces the total (inconsistent span)", () => {
        const attrs = [
          int("gen_ai.usage.prompt_tokens", 500),
          int("gen_ai.usage.completion_tokens", 200),
          int("gen_ai.usage.cache_read.input_tokens", 8_000),
          int("gen_ai.usage.total_tokens", 99_999), // nonsensical
        ]
        // Falls back to provider
        const r = resolveTokens(attrs, "anthropic")
        expect(r.tokensInput).toBe(500) // provider-based: anthropic = additive
      })
    })
  })

  // ═══════════════════════════════════════════════════════
  // STRATEGY 2: ALWAYS INCLUSIVE INPUT (convention-level)
  //
  // These attribute keys guarantee inclusive input semantics
  // regardless of provider. Only fires when strategy 1
  // didn't determine input.
  // ═══════════════════════════════════════════════════════

  describe("strategy 2: always inclusive input keys (no total present)", () => {
    describe("gen_ai.usage.input_tokens (OTEL v1.37+)", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 10_000),
        int("gen_ai.usage.output_tokens", 200),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.cache_creation.input_tokens", 1_500),
      ]

      it("subtracts cache for openai", () => {
        expect(resolveTokens(attrs, "openai").tokensInput).toBe(EXPECTED.tokensInput)
      })

      it("subtracts cache for anthropic (convention overrides provider)", () => {
        expect(resolveTokens(attrs, "anthropic").tokensInput).toBe(EXPECTED.tokensInput)
      })

      it("subtracts cache for bedrock (convention overrides provider)", () => {
        expect(resolveTokens(attrs, "aws.bedrock").tokensInput).toBe(EXPECTED.tokensInput)
      })
    })

    describe("gen_ai.usage.cache_creation_input_tokens (underscore variant — Anthropic-style OTel exporters, openclaw-telemetry)", () => {
      // Two spellings exist in the wild for the cache-create token attr:
      // the dot-separated form (`gen_ai.usage.cache_creation.input_tokens`)
      // matches the OTEL semconv structure, and the underscore form
      // (`gen_ai.usage.cache_creation_input_tokens`) matches what
      // Anthropic-style OTel exporters and openclaw-telemetry emit. Both
      // must resolve, otherwise cache-write tokens silently drop.
      const attrs = [
        int("gen_ai.usage.input_tokens", 10_000),
        int("gen_ai.usage.output_tokens", 200),
        int("gen_ai.usage.cache_read_input_tokens", 8_000),
        int("gen_ai.usage.cache_creation_input_tokens", 1_500),
      ]

      it("resolves cache_create from the underscore-spelling key", () => {
        const r = resolveTokens(attrs, "anthropic")
        expect(r.tokensCacheCreate).toBe(EXPECTED.tokensCacheCreate)
        expect(r.tokensCacheRead).toBe(EXPECTED.tokensCacheRead)
      })
    })

    describe("ai.usage.promptTokens (Vercel AI SDK v5)", () => {
      const attrs = [
        int("ai.usage.promptTokens", 10_000),
        int("ai.usage.completionTokens", 200),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.cache_creation.input_tokens", 1_500),
      ]

      it("subtracts cache regardless of provider", () => {
        expect(resolveTokens(attrs, "openai").tokensInput).toBe(EXPECTED.tokensInput)
        expect(resolveTokens(attrs, "anthropic").tokensInput).toBe(EXPECTED.tokensInput)
      })
    })

    describe("ai.usage.inputTokens (Vercel AI SDK v6+)", () => {
      const attrs = [
        int("ai.usage.inputTokens", 10_000),
        int("ai.usage.outputTokens", 200),
        int("ai.usage.cachedInputTokens", 8_000),
        int("ai.usage.inputTokenDetails.cacheWriteTokens", 1_500),
      ]

      it("subtracts cache regardless of provider", () => {
        expect(resolveTokens(attrs, "openai").tokensInput).toBe(EXPECTED.tokensInput)
        expect(resolveTokens(attrs, "anthropic").tokensInput).toBe(EXPECTED.tokensInput)
      })
    })
  })

  // ═══════════════════════════════════════════════════════
  // STRATEGY 3: PROVIDER-DEPENDENT (no total, passthrough
  // convention keys)
  // ═══════════════════════════════════════════════════════

  describe("strategy 3: provider-dependent (no total, passthrough keys)", () => {
    describe("input: llm.token_count.* (OpenInference)", () => {
      function attrs(prompt: number) {
        return [
          int("llm.token_count.prompt", prompt),
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
        ]
      }

      describe("inclusive providers → subtract cache", () => {
        it.each(["openai", "google", "mistral_ai", "cohere", "groq", "deepseek"])("%s", (provider) => {
          expect(resolveTokens(attrs(10_000), provider).tokensInput).toBe(EXPECTED.tokensInput)
        })
      })

      describe("additive providers → pass through", () => {
        it.each(["anthropic", "aws.bedrock", "aws_bedrock", "bedrock", "amazon-bedrock"])("%s", (provider) => {
          expect(resolveTokens(attrs(500), provider).tokensInput).toBe(EXPECTED.tokensInput)
        })
      })
    })

    describe("input: gen_ai.usage.prompt_tokens (OpenLLMetry / OTEL v1.36)", () => {
      const cache = [
        int("gen_ai.usage.completion_tokens", 200),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.cache_creation.input_tokens", 1_500),
      ]

      it("subtracts cache for openai (inclusive)", () => {
        const attrs = [int("gen_ai.usage.prompt_tokens", 10_000), ...cache]
        expect(resolveTokens(attrs, "openai").tokensInput).toBe(EXPECTED.tokensInput)
      })

      it("passes through for anthropic (additive)", () => {
        const attrs = [int("gen_ai.usage.prompt_tokens", 500), ...cache]
        expect(resolveTokens(attrs, "anthropic").tokensInput).toBe(EXPECTED.tokensInput)
      })
    })

    describe("output: reasoning inclusive (most providers) → subtract", () => {
      it.each(["openai", "anthropic", "google", "mistral_ai", "cohere"])("%s", (provider) => {
        const attrs = [
          int("gen_ai.usage.input_tokens", 100),
          int("gen_ai.usage.output_tokens", 200),
          int("gen_ai.usage.reasoning_tokens", 60),
        ]
        const r = resolveTokens(attrs, provider)
        expect(r.tokensOutput).toBe(EXPECTED.tokensOutput)
        expect(r.tokensReasoning).toBe(EXPECTED.tokensReasoning)
      })
    })

    describe("output: reasoning additive (Vertex AI) → pass through", () => {
      it.each(["gcp.vertex_ai", "vertexai"])("%s", (provider) => {
        const attrs = [
          int("gen_ai.usage.input_tokens", 100),
          int("gen_ai.usage.output_tokens", 140),
          int("gen_ai.usage.reasoning_tokens", 60),
        ]
        const r = resolveTokens(attrs, provider)
        expect(r.tokensOutput).toBe(140)
        expect(r.tokensReasoning).toBe(60)
      })
    })
  })

  // ═══════════════════════════════════════════════════════
  // SAME ATTRIBUTES, DIFFERENT PROVIDERS — proves that the
  // same convention produces the same additive result from
  // different raw values depending on provider.
  // ═══════════════════════════════════════════════════════

  describe("same passthrough attributes, different providers → same additive result", () => {
    it("different raw values, identical normalized output", () => {
      const openaiAttrs = [
        int("llm.token_count.prompt", 10_000),
        int("llm.token_count.completion", 200),
        int("llm.token_count.prompt_details.cache_read", 8_000),
        int("llm.token_count.prompt_details.cache_write", 1_500),
      ]
      const anthropicAttrs = [
        int("llm.token_count.prompt", 500),
        int("llm.token_count.completion", 200),
        int("llm.token_count.prompt_details.cache_read", 8_000),
        int("llm.token_count.prompt_details.cache_write", 1_500),
      ]

      const rOpenai = resolveTokens(openaiAttrs, "openai")
      const rAnthropic = resolveTokens(anthropicAttrs, "anthropic")

      expect(rOpenai.tokensInput).toBe(rAnthropic.tokensInput)
      expect(rOpenai.tokensCacheRead).toBe(rAnthropic.tokensCacheRead)
      expect(rOpenai.tokensCacheCreate).toBe(rAnthropic.tokensCacheCreate)

      const total = (r: typeof rOpenai) => r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate
      expect(total(rOpenai)).toBe(EXPECTED.totalInput)
      expect(total(rAnthropic)).toBe(EXPECTED.totalInput)
    })
  })

  // ═══════════════════════════════════════════════════════
  // NO SUB-CATEGORIES — when cache/reasoning are absent,
  // raw values pass through unchanged regardless of model.
  // ═══════════════════════════════════════════════════════

  describe("no sub-categories → pass through unchanged", () => {
    it("no cache attrs → input unchanged", () => {
      const attrs = [int("gen_ai.usage.input_tokens", 1_000), int("gen_ai.usage.output_tokens", 50)]
      const r = resolveTokens(attrs, "openai")
      expect(r.tokensInput).toBe(1_000)
      expect(r.tokensCacheRead).toBe(0)
      expect(r.tokensCacheCreate).toBe(0)
    })

    it("no reasoning → output unchanged", () => {
      const attrs = [int("gen_ai.usage.output_tokens", 200)]
      expect(resolveTokens(attrs, "openai").tokensOutput).toBe(200)
    })

    it("reasoning zero → output unchanged", () => {
      const attrs = [int("gen_ai.usage.output_tokens", 200), int("gen_ai.usage.reasoning_tokens", 0)]
      expect(resolveTokens(attrs, "openai").tokensOutput).toBe(200)
    })
  })

  // ═══════════════════════════════════════════════════════
  // STRATEGY 0: INCLUSIVE ARITHMETICALLY IMPOSSIBLE
  //
  // rawInput < cache cannot be an inclusive count, so the
  // convention-level "always inclusive" keys must not clamp
  // real uncached input to zero.
  // ═══════════════════════════════════════════════════════

  describe("strategy 0: inclusive impossible when rawInput < cache", () => {
    it("keeps uncached input for an emitter that re-spells additive input under the normalized key", () => {
      // Shape observed in production from @latitude-data/claude-code-telemetry:
      // the additive (uncached-only) count emitted under both the native and
      // the OTEL-normalized key, with no total to arbitrate.
      const attrs = [
        int("gen_ai.usage.input_tokens", 2),
        int("input_tokens", 2),
        int("gen_ai.usage.output_tokens", 3_202),
        int("gen_ai.usage.cache_read.input_tokens", 127_967),
        int("cache_creation_tokens", 1_050),
      ]
      const r = resolveTokens(attrs, "anthropic")
      expect(r.tokensInput).toBe(2)
      expect(r.tokensCacheRead).toBe(127_967)
      expect(r.tokensCacheCreate).toBe(1_050)
      expect(r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate).toBe(129_019)
    })

    it("applies regardless of provider", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 500),
        int("gen_ai.usage.output_tokens", 200),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.cache_creation.input_tokens", 1_500),
      ]
      for (const provider of ["openai", "anthropic", "aws.bedrock", "google"]) {
        expect(resolveTokens(attrs, provider).tokensInput).toBe(500)
      }
    })

    it("does not fire when rawInput exactly equals cache", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 9_500),
        int("gen_ai.usage.output_tokens", 200),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.cache_creation.input_tokens", 1_500),
      ]
      expect(resolveTokens(attrs, "openai").tokensInput).toBe(0)
    })

    it("leaves the inclusive reading intact when rawInput exceeds cache", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 10_000),
        int("gen_ai.usage.output_tokens", 200),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.cache_creation.input_tokens", 1_500),
      ]
      expect(resolveTokens(attrs, "anthropic").tokensInput).toBe(EXPECTED.tokensInput)
    })

    it("does not touch the output side", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 2),
        int("gen_ai.usage.cache_read.input_tokens", 8_000),
        int("gen_ai.usage.output_tokens", 200),
        int("gen_ai.usage.reasoning_tokens", 60),
      ]
      const r = resolveTokens(attrs, "openai")
      expect(r.tokensInput).toBe(2)
      expect(r.tokensOutput).toBe(EXPECTED.tokensOutput)
      expect(r.tokensReasoning).toBe(EXPECTED.tokensReasoning)
    })
  })

  // ═══════════════════════════════════════════════════════
  // CANDIDATE PRECEDENCE
  // ═══════════════════════════════════════════════════════

  describe("candidate precedence", () => {
    it("prefers gen_ai.usage.input_tokens over gen_ai.usage.prompt_tokens", () => {
      const attrs = [int("gen_ai.usage.input_tokens", 100), int("gen_ai.usage.prompt_tokens", 999)]
      expect(resolveTokens(attrs, "openai").tokensInput).toBe(100)
    })

    it("prefers gen_ai.usage.output_tokens over gen_ai.usage.completion_tokens", () => {
      const attrs = [int("gen_ai.usage.output_tokens", 200), int("gen_ai.usage.completion_tokens", 999)]
      expect(resolveTokens(attrs, "openai").tokensOutput).toBe(200)
    })

    it("prefers ai.usage.cachedInputTokens over ai.usage.inputTokenDetails.cacheReadTokens", () => {
      const attrs = [
        int("ai.usage.inputTokens", 500),
        int("ai.usage.cachedInputTokens", 100),
        int("ai.usage.inputTokenDetails.cacheReadTokens", 999),
        int("ai.usage.inputTokenDetails.cacheWriteTokens", 50),
        int("ai.usage.outputTokens", 10),
      ]
      const r = resolveTokens(attrs, "openai")
      expect(r.tokensCacheRead).toBe(100)
      expect(r.tokensInput).toBe(350) // 500 - 100 - 50
    })

    it("prefers ai.usage.outputTokenDetails.reasoningTokens over ai.usage.reasoningTokens", () => {
      const attrs = [
        int("ai.usage.outputTokens", 200),
        int("ai.usage.outputTokenDetails.reasoningTokens", 60),
        int("ai.usage.reasoningTokens", 999),
      ]
      expect(resolveTokens(attrs, "openai").tokensReasoning).toBe(60)
    })
  })

  // ═══════════════════════════════════════════════════════
  // ADDITIVE INVARIANT — the output contract must hold
  // across all conventions, providers, and strategies:
  //   total_input  = input + cacheRead + cacheCreate
  //   total_output = output + reasoning
  // ═══════════════════════════════════════════════════════

  describe("additive invariant across conventions", () => {
    const scenarios = [
      {
        name: "OTEL v1.37+ / OpenAI (inclusive input, inclusive output) — no total",
        provider: "openai",
        attrs: [
          int("gen_ai.usage.input_tokens", 10_000),
          int("gen_ai.usage.output_tokens", 200),
          int("gen_ai.usage.cache_read.input_tokens", 8_000),
          int("gen_ai.usage.cache_creation.input_tokens", 1_500),
          int("gen_ai.usage.reasoning_tokens", 60),
        ],
      },
      {
        name: "OpenInference / Anthropic (additive input, inclusive output) — no total",
        provider: "anthropic",
        attrs: [
          int("llm.token_count.prompt", 500),
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
          int("llm.token_count.completion_details.reasoning", 60),
        ],
      },
      {
        name: "Vercel AI SDK v6+ (inclusive input, inclusive output) — with total",
        provider: "openai",
        attrs: [
          int("ai.usage.inputTokens", 10_000),
          int("ai.usage.outputTokens", 200),
          int("ai.usage.cachedInputTokens", 8_000),
          int("ai.usage.inputTokenDetails.cacheWriteTokens", 1_500),
          int("ai.usage.outputTokenDetails.reasoningTokens", 60),
          int("ai.usage.totalTokens", 10_200),
        ],
      },
      {
        name: "OpenInference / Anthropic (additive input) — with total proving additive",
        provider: "anthropic",
        attrs: [
          int("llm.token_count.prompt", 500),
          int("llm.token_count.completion", 200),
          int("llm.token_count.prompt_details.cache_read", 8_000),
          int("llm.token_count.prompt_details.cache_write", 1_500),
          int("llm.token_count.completion_details.reasoning", 60),
          int("llm.token_count.total", 10_200),
        ],
      },
      {
        name: "OTEL v1.37+ / Vertex AI (inclusive input, additive output) — no total",
        provider: "gcp.vertex_ai",
        attrs: [
          int("gen_ai.usage.input_tokens", 10_000),
          int("gen_ai.usage.output_tokens", 140),
          int("gen_ai.usage.cache_read.input_tokens", 8_000),
          int("gen_ai.usage.cache_creation.input_tokens", 1_500),
          int("gen_ai.usage.reasoning_tokens", 60),
        ],
      },
    ]

    it.each(scenarios)("$name", ({ provider, attrs }) => {
      const r = resolveTokens(attrs, provider)

      expect(r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate).toBe(EXPECTED.totalInput)
      expect(r.tokensOutput + r.tokensReasoning).toBe(EXPECTED.totalOutput)
      expect(r.tokensInput).toBeGreaterThanOrEqual(0)
      expect(r.tokensOutput).toBeGreaterThanOrEqual(0)
    })
  })

  // ═══════════════════════════════════════════════════════
  // EDGE CASES
  // ═══════════════════════════════════════════════════════

  describe("edge cases", () => {
    it("returns all zeros for empty attributes", () => {
      const r = resolveTokens([], "openai")
      expect(r.tokensInput).toBe(0)
      expect(r.tokensOutput).toBe(0)
      expect(r.tokensCacheRead).toBe(0)
      expect(r.tokensCacheCreate).toBe(0)
      expect(r.tokensReasoning).toBe(0)
    })

    it("reads input as additive rather than clamping when cache exceeds raw", () => {
      const attrs = [int("gen_ai.usage.input_tokens", 50), int("gen_ai.usage.cache_read.input_tokens", 1_000)]
      expect(resolveTokens(attrs, "openai").tokensInput).toBe(50)
    })

    it("clamps output at zero when reasoning exceeds raw (buggy instrumentation)", () => {
      const attrs = [int("gen_ai.usage.output_tokens", 50), int("gen_ai.usage.reasoning_tokens", 200)]
      const r = resolveTokens(attrs, "openai")
      expect(r.tokensOutput).toBe(0)
      expect(r.tokensReasoning).toBe(200)
    })

    it("handles case-insensitive provider matching", () => {
      const attrs = [
        int("llm.token_count.prompt", 500),
        int("llm.token_count.prompt_details.cache_read", 8_000),
        int("llm.token_count.completion", 10),
      ]
      expect(resolveTokens(attrs, "ANTHROPIC").tokensInput).toBe(500)
      expect(resolveTokens(attrs, "Anthropic").tokensInput).toBe(500)
    })

    it("handles Vercel suffixed provider forms", () => {
      const attrs = [
        int("llm.token_count.prompt", 500),
        int("llm.token_count.prompt_details.cache_read", 8_000),
        int("llm.token_count.completion", 10),
      ]
      expect(resolveTokens(attrs, "anthropic.messages").tokensInput).toBe(500)
    })

    it("preserves the legacy cache === reasoning tie without ai.usage.inputTokens, leaving input unresolved", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 1_200),
        int("gen_ai.usage.output_tokens", 1_000),
        int("gen_ai.usage.cache_read.input_tokens", 800),
        int("gen_ai.usage.reasoning_tokens", 800),
        int("gen_ai.usage.total_tokens", 3_000),
      ]

      expect(resolveTokens(attrs, "openai")).toEqual({
        tokensInput: 400,
        tokensCacheRead: 800,
        tokensCacheCreate: 0,
        tokensOutput: 200,
        tokensReasoning: 800,
      })
    })

    it("leaves the equal cache and reasoning tie to the fallbacks when Vercel input is below cache", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 2_000),
        int("gen_ai.usage.output_tokens", 5_000),
        int("ai.usage.inputTokens", 2_000),
        int("ai.usage.outputTokens", 5_000),
        int("ai.usage.totalTokens", 11_096),
        int("ai.usage.reasoningTokens", 4_096),
        int("ai.usage.cachedInputTokens", 4_096),
      ]
      const r = resolveTokens(attrs, "google")
      expect(r.tokensInput).toBe(2_000)
      expect(r.tokensOutput).toBe(904)
    })
  })

  // ═══════════════════════════════════════════════════════
  // REAL-WORLD PAYLOADS
  // ═══════════════════════════════════════════════════════

  describe("real-world payloads", () => {
    describe("Vercel AI SDK input including reads but excluding cache writes", () => {
      function usage(options: { input?: number; read?: number; noCache?: number; write?: number } = {}) {
        const { input = 26_127, read = 20_335, noCache = input - read, write = read } = options
        return [
          int("gen_ai.usage.input_tokens", input),
          int("gen_ai.usage.output_tokens", 139),
          int("ai.usage.inputTokens", input),
          int("ai.usage.outputTokens", 139),
          int("ai.usage.totalTokens", input + 139),
          int("ai.usage.cachedInputTokens", read),
          int("ai.usage.inputTokenDetails.cacheReadTokens", read),
          int("ai.usage.inputTokenDetails.cacheWriteTokens", write),
          int("ai.usage.inputTokenDetails.noCacheTokens", noCache),
          int("ai.usage.outputTokenDetails.reasoningTokens", 105),
        ]
      }

      it.each([
        { input: 26_127, read: 20_335, write: 20_335 },
        { input: 10_000, read: 8_000, write: 3_000 },
        { input: 20_335, read: 20_335, write: 20_335 },
      ])("preserves $write separate writes for $read cached tokens out of $input", ({ input, read, write }) => {
        const r = resolveTokens(usage({ input, read, write }), "openrouter")

        expect(r).toEqual({
          tokensInput: input - read,
          tokensCacheRead: read,
          tokensCacheCreate: write,
          tokensOutput: 34,
          tokensReasoning: 105,
        })
        expect(r.tokensInput + r.tokensCacheRead).toBe(input)
        expect(r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate).toBe(input + write)
        expect(
          cacheHitRate({ input: r.tokensInput, cacheRead: r.tokensCacheRead, cacheCreate: r.tokensCacheCreate }),
        ).toBeCloseTo(read / (input + write))
      })

      it.each([
        { noCache: 500, scenario: "noCache disagrees with read-inclusive input" },
        { noCache: 2_000, scenario: "writes fit within input, leaving separate-write accounting unresolved" },
      ])("preserves legacy normalization when $scenario", ({ noCache }) => {
        const r = resolveTokens(usage({ input: 10_000, read: 8_000, noCache, write: 1_500 }), "openrouter")

        expect(r.tokensInput).toBe(500)
        expect(r.tokensCacheRead).toBe(8_000)
        expect(r.tokensCacheCreate).toBe(1_500)
      })

      it.each(["ai.usage.totalTokens", "ai.usage.inputTokenDetails.noCacheTokens"])(
        "preserves legacy inflated input for the separate-write fixture without %s",
        (missing) => {
          const r = resolveTokens(
            usage().filter((a) => a.key !== missing),
            "openrouter",
          )

          expect(r.tokensInput).toBe(26_127)
          expect(r.tokensCacheCreate).toBe(20_335)
        },
      )

      it("preserves writes when the total proves additive input", () => {
        const attrs = usage().map((a) => (a.key === "ai.usage.totalTokens" ? int(a.key, 26_127 + 20_335 * 2 + 139) : a))
        const r = resolveTokens(attrs, "openrouter")

        expect(r.tokensInput).toBe(26_127)
        expect(r.tokensCacheCreate).toBe(20_335)
      })

      it("preserves legacy zero input at the read-plus-write boundary, leaving separate writes unresolved", () => {
        const r = resolveTokens(usage({ input: 10_000, read: 8_000, write: 2_000 }), "openrouter")
        expect(r.tokensInput).toBe(0)
        expect(r.tokensCacheCreate).toBe(2_000)
      })

      it.each([
        ["ai.usage.totalTokens", 99_999],
        ["ai.usage.inputTokens", 99_999],
        ["ai.usage.inputTokenDetails.noCacheTokens", 100],
        ["ai.usage.inputTokenDetails.cacheReadTokens", 100],
        ["ai.usage.inputTokenDetails.cacheWriteTokens", 100],
      ] as const)("keeps the fallback when %s disagrees", (key, value) => {
        const attrs = usage().filter((a) => a.key !== key)
        if (key === "ai.usage.inputTokenDetails.cacheWriteTokens") {
          attrs.push(int("gen_ai.usage.cache_creation.input_tokens", 20_335))
        }
        const r = resolveTokens([...attrs, int(key, value)], "openrouter")
        expect(r.tokensInput).toBe(26_127)
        expect(r.tokensCacheCreate).toBe(20_335)
      })

      it("does not use a negative non-cached count to reconcile writes", () => {
        const r = resolveTokens(usage({ input: 10_000, read: 12_000, noCache: -2_000 }), "openrouter")

        expect(r.tokensInput).toBe(10_000)
        expect(r.tokensCacheCreate).toBe(12_000)
      })
    })

    it("Vercel AI SDK v6 with OpenAI cache hit (total present)", () => {
      const attrs = [
        int("ai.usage.cachedInputTokens", 4429),
        int("ai.usage.inputTokenDetails.cacheReadTokens", 4429),
        int("ai.usage.inputTokenDetails.cacheWriteTokens", 4761),
        int("ai.usage.inputTokenDetails.noCacheTokens", 1),
        int("ai.usage.inputTokens", 9191),
        int("ai.usage.outputTokens", 93),
        int("ai.usage.totalTokens", 9284),
      ]
      const r = resolveTokens(attrs, "openai")

      expect(r.tokensInput).toBe(1)
      expect(r.tokensCacheRead).toBe(4429)
      expect(r.tokensCacheCreate).toBe(4761)
      expect(r.tokensOutput).toBe(93)
      expect(r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate).toBe(9191)
      expect(r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate + r.tokensOutput).toBe(9284)
    })

    it("Vercel AI SDK v5 streamText with Gemini thinking (reasoning outside output)", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 1000),
        int("gen_ai.usage.output_tokens", 180),
        int("ai.usage.inputTokens", 1000),
        int("ai.usage.outputTokens", 180),
        int("ai.usage.totalTokens", 1500),
        int("ai.usage.reasoningTokens", 320),
      ]

      expect(resolveTokens(attrs, "google")).toEqual({
        tokensInput: 1000,
        tokensCacheRead: 0,
        tokensCacheCreate: 0,
        tokensOutput: 180,
        tokensReasoning: 320,
      })
    })

    it("Vercel AI SDK v5 streamText with Gemini thinking and cache reads of the same size", () => {
      // cache === reasoning, so additive × inclusive and inclusive × additive both match the total
      const attrs = [
        int("gen_ai.usage.input_tokens", 10_000),
        int("gen_ai.usage.output_tokens", 180),
        int("ai.usage.inputTokens", 10_000),
        int("ai.usage.outputTokens", 180),
        int("ai.usage.totalTokens", 14_276),
        int("ai.usage.reasoningTokens", 4_096),
        int("ai.usage.cachedInputTokens", 4_096),
      ]

      expect(resolveTokens(attrs, "google")).toEqual({
        tokensInput: 5_904,
        tokensCacheRead: 4_096,
        tokensCacheCreate: 0,
        tokensOutput: 180,
        tokensReasoning: 4_096,
      })
    })

    it("Vercel AI SDK v5 streamText with OpenAI reasoning (reasoning inside output)", () => {
      const attrs = [
        int("gen_ai.usage.input_tokens", 1000),
        int("gen_ai.usage.output_tokens", 500),
        int("ai.usage.inputTokens", 1000),
        int("ai.usage.outputTokens", 500),
        int("ai.usage.totalTokens", 1500),
        int("ai.usage.reasoningTokens", 320),
      ]

      expect(resolveTokens(attrs, "openai")).toEqual({
        tokensInput: 1000,
        tokensCacheRead: 0,
        tokensCacheCreate: 0,
        tokensOutput: 180,
        tokensReasoning: 320,
      })
    })

    it("OTEL v1.37+ OpenAI, no cache, no reasoning", () => {
      const attrs = [int("gen_ai.usage.input_tokens", 350), int("gen_ai.usage.output_tokens", 120)]
      const r = resolveTokens(attrs, "openai")

      expect(r.tokensInput).toBe(350)
      expect(r.tokensOutput).toBe(120)
      expect(r.tokensCacheRead).toBe(0)
      expect(r.tokensCacheCreate).toBe(0)
      expect(r.tokensReasoning).toBe(0)
    })

    it("OpenInference Anthropic with large cache read", () => {
      const attrs = [
        int("llm.token_count.prompt", 50),
        int("llm.token_count.completion", 10),
        int("llm.token_count.prompt_details.cache_read", 100_000),
        int("llm.token_count.prompt_details.cache_write", 0),
      ]
      const r = resolveTokens(attrs, "anthropic")

      expect(r.tokensInput).toBe(50)
      expect(r.tokensCacheRead).toBe(100_000)
      expect(r.tokensInput + r.tokensCacheRead + r.tokensCacheCreate).toBe(100_050)
    })
  })
})
