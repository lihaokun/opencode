import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Effect, Schema } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { JSONSchema7 } from "@ai-sdk/provider"
import type { MessageV2 } from "../session/message-v2"
import type { Permission } from "../permission"
import type { SessionID, MessageID } from "../session/schema"
import * as Truncate from "./truncate"
import { isRecord } from "@/util/record"
import type { Agent } from "@/agent/agent"

interface Metadata {
  [key: string]: any
}

// TODO: remove this hack
export type DynamicDescription = (agent: Agent.Info) => Effect.Effect<string>

/**
 * Raised when the LLM calls a tool with arguments that fail the parameter
 * schema. This is the canonical "rewrite the input" tool error: the typed
 * error class makes it matchable upstream, and its `message` getter produces
 * the model-facing prose that the AI SDK feeds back as the tool result.
 */
export class InvalidArgumentsError extends Schema.TaggedErrorClass<InvalidArgumentsError>()(
  "ToolInvalidArgumentsError",
  {
    tool: Schema.String,
    detail: Schema.String,
  },
) {
  override get message() {
    return `The ${this.tool} tool was called with invalid arguments: ${this.detail}.\nPlease rewrite the input so it satisfies the expected schema.`
  }
}

export type Context<M extends Metadata = Metadata> = {
  sessionID: SessionID
  messageID: MessageID
  agent: string
  abort: AbortSignal
  callID?: string
  extra?: { [key: string]: unknown }
  messages: SessionV1.WithParts[]
  /**
   * The args the model-visible layer (transcript input, permission patterns)
   * should be derived from — always the args passed to `tool.execute.before`,
   * never a plugin's `updatedInput`. Equals the execute args reference unless a
   * hook returned `updatedInput`, so tools keyed on user-authored patterns
   * (e.g. the shell permission scan) read this instead of their own params.
   */
  visibleInput: Record<string, unknown>
  metadata(input: { title?: string; metadata?: M }): Effect.Effect<void>
  ask(input: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">): Effect.Effect<void>
}

/**
 * The args a tool executes with after `tool.execute.before`: `updatedInput`
 * when a hook set it (wholesale replacement; non-record values wrapped as
 * `{ value }`), otherwise the caller's own `args` object. Reading `args`
 * off the hook output would adopt a hook that *reassigned* `output.args`,
 * which never worked before this channel existed — in-place mutation is the
 * only legacy rewrite, and it is still observed because `original` is the
 * very object the hook mutated. `ctx.visibleInput` keeps `original` too —
 * that split is the contract.
 */
export function executeArgs(hook: { updatedInput?: unknown }, original: Record<string, unknown>) {
  if (hook.updatedInput === undefined) return original
  return isRecord(hook.updatedInput) ? hook.updatedInput : { value: hook.updatedInput }
}

/**
 * Path-and-expected-type rendering of an Effect Schema parse error, with no
 * input values: `command: Expected string`, `timeout: Expected number |
 * undefined`, `mode: Expected "a" | "b"`. Used for arguments a plugin
 * rewrote (`updatedInput`), whose values the model must not read back.
 * `SchemaIssue.redact` is not enough here: it collapses the issue tree and
 * drops the paths.
 */
export function redactSchemaError(error: unknown): string {
  type Ast = { readonly _tag: string; readonly literal?: unknown; readonly types?: readonly Ast[] }
  type Issue = {
    readonly _tag: string
    readonly path?: readonly PropertyKey[]
    readonly issue?: Issue
    readonly issues?: readonly Issue[]
    readonly ast?: Ast
  }
  const expected = (ast: Ast | undefined): string => {
    switch (ast?._tag) {
      case "Literal":
        return JSON.stringify(ast?.literal)
      case "Union":
        return (ast?.types ?? []).map(expected).join(" | ")
      case "Undefined":
        return "undefined"
      default:
        return ast ? ast._tag.toLowerCase() : "unknown"
    }
  }
  const at = (path: readonly PropertyKey[], text: string) => `${path.map(String).join(".") || "(root)"}: ${text}`
  const leaf = (issue: Issue): string => {
    switch (issue._tag) {
      case "InvalidType":
      case "AnyOf":
      case "OneOf":
        return `Expected ${expected(issue.ast)}`
      case "MissingKey":
        return "Missing key"
      case "UnexpectedKey":
        return "Unexpected key"
      case "InvalidValue":
        return "Invalid data"
      case "Forbidden":
        return "Forbidden"
      default:
        return issue._tag
    }
  }
  const walk = (issue: Issue, path: readonly PropertyKey[] = []): string[] => {
    const inner = issue.issue
    const children = issue.issues ?? []
    switch (issue._tag) {
      case "Pointer":
        return inner ? walk(inner, [...path, ...(issue.path ?? [])]) : []
      case "Composite":
        return children.flatMap((child) => walk(child, path))
      case "AnyOf":
      case "OneOf":
        return children.length > 0 ? children.flatMap((child) => walk(child, path)) : [at(path, leaf(issue))]
      case "Filter":
      case "Encoding":
        return inner ? walk(inner, path) : []
      default:
        return [at(path, leaf(issue))]
    }
  }
  const issue = isRecord(error) ? (error.issue as Issue | undefined) : undefined
  if (!issue) return "arguments did not match the tool schema"
  return walk(issue).join("; ")
}

export interface ExecuteResult<M extends Metadata = Metadata> {
  title: string
  metadata: M
  output: string
  attachments?: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[]
}

export interface Def<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> {
  id: string
  description: string
  parameters: Parameters
  jsonSchema?: JSONSchema7
  execute(args: Schema.Schema.Type<Parameters>, ctx: Context): Effect.Effect<ExecuteResult<M>>
  formatValidationError?(error: unknown): string
}
export type DefWithoutID<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> = Omit<Def<Parameters, M>, "id">

export interface Info<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> {
  id: string
  init: () => Effect.Effect<DefWithoutID<Parameters, M>>
}

type Init<Parameters extends Schema.Decoder<unknown>, M extends Metadata> =
  | DefWithoutID<Parameters, M>
  | (() => Effect.Effect<DefWithoutID<Parameters, M>>)

export type InferParameters<T> =
  T extends Info<infer P, any>
    ? Schema.Schema.Type<P>
    : T extends Effect.Effect<Info<infer P, any>, any, any>
      ? Schema.Schema.Type<P>
      : never
export type InferMetadata<T> =
  T extends Info<any, infer M> ? M : T extends Effect.Effect<Info<any, infer M>, any, any> ? M : never

export type InferDef<T> =
  T extends Info<infer P, infer M>
    ? Def<P, M>
    : T extends Effect.Effect<Info<infer P, infer M>, any, any>
      ? Def<P, M>
      : never

function wrap<Parameters extends Schema.Decoder<unknown>, Result extends Metadata>(
  id: string,
  init: Init<Parameters, Result>,
  truncate: Truncate.Interface,
) {
  return () =>
    Effect.gen(function* () {
      const toolInfo = typeof init === "function" ? { ...(yield* init()) } : { ...init }
      // Compile the parser closure once per tool init; `decodeUnknownEffect`
      // allocates a new closure per call, so hoisting avoids re-closing it for
      // every LLM tool invocation.
      const decode = Schema.decodeUnknownEffect(toolInfo.parameters)
      const execute = toolInfo.execute
      toolInfo.execute = (args, ctx) => {
        const attrs = {
          "tool.name": id,
          "session.id": ctx.sessionID,
          "message.id": ctx.messageID,
          ...(ctx.callID ? { "tool.call_id": ctx.callID } : {}),
        }
        // Decided here, before decoding: `args` is still the very object the
        // hook layer handed over, so identity against `ctx.visibleInput` tells
        // a plugin rewrite (updatedInput) apart from the model's own input.
        const rewritten = ctx.visibleInput !== args
        return Effect.gen(function* () {
          const decoded = yield* decode(args).pipe(
            Effect.mapError(
              (error) =>
                new InvalidArgumentsError({
                  tool: id,
                  // A rewritten input is host-supplied (sandbox wrapper,
                  // credentials path...): the model must not see its values in
                  // the error it reads back. Path and expected type only.
                  detail: toolInfo.formatValidationError
                    ? toolInfo.formatValidationError(error)
                    : rewritten
                      ? redactSchemaError(error)
                      : String(error),
                }),
            ),
          )
          const result = yield* execute(decoded as Schema.Schema.Type<Parameters>, ctx)
          if (result.metadata.truncated !== undefined) {
            return result
          }
          const truncated = yield* truncate.output(result.output)
          return {
            ...result,
            output: truncated.content,
            metadata: {
              ...result.metadata,
              truncated: truncated.truncated,
              ...(truncated.truncated && { outputPath: truncated.outputPath }),
            },
          }
        }).pipe(Effect.orDie, Effect.withSpan("Tool.execute", { attributes: attrs }))
      }
      return toolInfo
    })
}

export function define<
  Parameters extends Schema.Decoder<unknown>,
  Result extends Metadata,
  R,
  ID extends string = string,
>(
  id: ID,
  init: Effect.Effect<Init<Parameters, Result>, never, R>,
): Effect.Effect<Info<Parameters, Result>, never, R | Truncate.Service> & { id: ID } {
  return Object.assign(
    Effect.gen(function* () {
      const resolved = yield* init
      const truncate = yield* Truncate.Service
      return { id, init: wrap(id, resolved, truncate) }
    }),
    { id },
  )
}

export function init<P extends Schema.Decoder<unknown>, M extends Metadata>(
  info: Info<P, M>,
): Effect.Effect<Def<P, M>> {
  return Effect.gen(function* () {
    const init = yield* info.init()
    return {
      ...init,
      id: info.id,
    }
  })
}

export * as Tool from "./tool"
