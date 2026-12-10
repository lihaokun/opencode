import { describe, expect, test } from "bun:test"
import { isContextOverflow } from "../src"

describe("provider error classification", () => {
  test("classifies provider token limit messages as context overflow", () => {
    const messages = [
      "tokens in request more than max tokens allowed",
      '{"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
      "Requested token count exceeds the model's maximum context length of 131072 tokens.",
      "Input length (265330) exceeds model's maximum context length (262144).",
      "Input length 131393 exceeds the maximum allowed input length of 131040 tokens.",
      "The input (516368 tokens) is longer than the model's context length (262144 tokens).",
      "Prompt has 5,958,968 tokens, but the configured context size is 256,000 tokens",
      "Too many tokens",
      "Token limit exceeded",
    ]

    expect(messages.every(isContextOverflow)).toBe(true)
  })

  test("classifies GLM/zhipuai 'Prompt exceeds max length' as context overflow (regression #11)", () => {
    const messages = [
      "Prompt exceeds max length",
      "AI_APICallError: Prompt exceeds max length",
      "Prompt exceeds the maximum length",
    ]

    expect(messages.every(isContextOverflow)).toBe(true)
  })

  test("does not classify rate limits as context overflow", () => {
    const messages = [
      "Throttling error: Too many tokens, please wait before trying again.",
      "Rate limit exceeded, please retry after 30 seconds.",
      "Too many requests. Please slow down.",
    ]

    expect(messages.some(isContextOverflow)).toBe(false)
  })
})

test("a gateway input floor needs overflow context and is never a rate-limit signal", () => {
  expect(isContextOverflow("Bad Request: request has at least 1,048,577 input tokens (max limit 1048576)")).toBe(true)
  expect(isContextOverflow("context overflow: at least 1048577 input tokens")).toBe(true)
  expect(isContextOverflow("must contain at least 1 input token")).toBe(false)
  expect(isContextOverflow("rate limit: at least 1048577 input tokens exceeds limit")).toBe(false)
})
