import type {
  Message,
  Agent,
  Provider,
  Session,
  Part,
  Config,
  Todo,
  Command,
  PermissionRequest,
  QuestionRequest,
  LspStatus,
  McpStatus,
  McpResource,
  FormatterStatus,
  SessionStatus,
  ProviderListResponse,
  ProviderAuthMethod,
  VcsInfo,
  SnapshotFileDiff,
  ConsoleState,
} from "@opencode-ai/sdk/v2"
import { createStore, produce, reconcile } from "solid-js/store"
import { useProject } from "./project"
import { useEvent } from "./event"
import { useSDK } from "./sdk"
import { createRecovery, RecoveryError, type RecoveryItem } from "./recovery"
import { useRoute } from "./route"
import { useTuiStartup } from "./runtime"
import { createSimpleContext } from "./helper"
import { useExit } from "./exit"
import { useArgs } from "./args"
import { batch, createSignal, onCleanup, onMount } from "solid-js"
import path from "path"
import { useKV } from "./kv"
import { usePermission } from "./permission"
import { createDelivery } from "../prompt/delivery"

const emptyConsoleState: ConsoleState = {
  consoleManagedProviders: [],
  switchableOrgCount: 0,
}

function search<T>(items: T[], target: string, key: (item: T) => string) {
  let left = 0
  let right = items.length - 1
  while (left <= right) {
    const middle = Math.floor((left + right) / 2)
    const value = key(items[middle])
    if (value === target) return { found: true, index: middle }
    if (value < target) left = middle + 1
    else right = middle - 1
  }
  return { found: false, index: left }
}

function compareMessage(a: Message, b: Message) {
  return a.time.created - b.time.created || a.id.localeCompare(b.id)
}

const messageKey = (message: Message) => message.time.created + message.id

type SessionRecovery = { cancel: AbortController; failure?: { reason: unknown } }

export const {
  context: SyncContext,
  use: useSync,
  provider: SyncProvider,
} = createSimpleContext({
  name: "Sync",
  init: () => {
    const startup = useTuiStartup()
    const kv = useKV()
    const permission = usePermission()
    const [store, setStore] = createStore<{
      status: "loading" | "partial" | "complete"
      provider: Provider[]
      provider_default: Record<string, string>
      provider_next: ProviderListResponse
      console_state: ConsoleState
      capabilities: {}
      provider_auth: Record<string, ProviderAuthMethod[]>
      agent: Agent[]
      command: Command[]
      permission: {
        [sessionID: string]: PermissionRequest[]
      }
      question: {
        [sessionID: string]: QuestionRequest[]
      }
      config: Config
      session: Session[]
      session_status: {
        [sessionID: string]: SessionStatus
      }
      session_diff: {
        [sessionID: string]: SnapshotFileDiff[]
      }
      todo: {
        [sessionID: string]: Todo[]
      }
      message: {
        [sessionID: string]: Message[]
      }
      part: {
        [messageID: string]: Part[]
      }
      lsp: LspStatus[]
      mcp: {
        [key: string]: McpStatus
      }
      mcp_resource: {
        [key: string]: McpResource
      }
      formatter: FormatterStatus[]
      vcs: VcsInfo | undefined
    }>({
      provider_next: {
        all: [],
        default: {},
        connected: [],
      },
      console_state: emptyConsoleState,
      capabilities: {},
      provider_auth: {},
      config: {},
      status: "loading",
      agent: [],
      permission: {},
      question: {},
      command: [],
      provider: [],
      provider_default: {},
      session: [],
      session_status: {},
      session_diff: {},
      todo: {},
      message: {},
      part: {},
      lsp: [],
      mcp: {},
      mcp_resource: {},
      formatter: [],
      vcs: undefined,
    })

    const event = useEvent()
    const project = useProject()
    const sdk = useSDK()
    const route = useRoute()
    const delivery = createDelivery(sdk.client, sdk.signal, sdk.reconnect)
    const [recovery, setRecovery] = createSignal<"idle" | "syncing" | "retrying" | "failed">("idle")
    const [recoveryError, setRecoveryError] = createSignal<string>()
    let repair: { controller: AbortController; sessions: Map<string, SessionRecovery> } | undefined
    let changes: Set<string> | undefined

    const fullSyncedSessions = new Set<string>()
    const syncingSessions = new Map<string, Promise<void>>()
    const hydratingSessions = new Map<string, { messages: Set<string>; parts: Set<string> }>()
    let streamConnected = false
    const touchMessage = (sessionID: string, messageID: string) => {
      hydratingSessions.get(sessionID)?.messages.add(messageID)
    }
    const touchPart = (sessionID: string, partID: string) => {
      hydratingSessions.get(sessionID)?.parts.add(partID)
    }

    function sessionListQuery(): { scope?: "project"; path?: string } {
      if (!kv.get("session_directory_filter_enabled", true)) return { scope: "project" }
      if (!project.data.instance.path.worktree || !project.data.instance.path.directory) return { scope: "project" }
      return {
        path: path
          .relative(path.resolve(project.data.instance.path.worktree), project.data.instance.path.directory)
          .replaceAll("\\", "/"),
      }
    }

    function listSessions(signal?: AbortSignal) {
      return sdk.client.session
        .list(
          { start: Date.now() - 30 * 24 * 60 * 60 * 1000, ...sessionListQuery() },
          { signal: signal ?? sdk.signal, throwOnError: !!signal },
        )
        .then((x) => (x.data ?? []).toSorted((a, b) => a.id.localeCompare(b.id)))
    }

    event.subscribe((event, { directory, workspace }) => {
      switch (event.type) {
        // /global/event is live-only. Also repair a late first connection if
        // attach already loaded a snapshot before the stream was available.
        case "server.connected":
          if (streamConnected || (sdk.remote && store.status !== "loading")) void resync()
          streamConnected = true
          break
        case "server.instance.disposed":
          void bootstrap()
          break
        case "permission.replied": {
          changes?.add(event.properties.requestID)
          const requests = store.permission[event.properties.sessionID]
          if (!requests) break
          const match = search(requests, event.properties.requestID, (r) => r.id)
          if (!match.found) break
          setStore(
            "permission",
            event.properties.sessionID,
            produce((draft) => {
              draft.splice(match.index, 1)
            }),
          )
          break
        }

        case "permission.asked": {
          const request = event.properties
          changes?.add(request.id)
          if (permission.mode === "auto") {
            void sdk.client.permission.reply({
              requestID: request.id,
              reply: "once",
              directory,
              workspace,
            })
            break
          }
          const requests = store.permission[request.sessionID]
          if (!requests) {
            setStore("permission", request.sessionID, [request])
            break
          }
          const match = search(requests, request.id, (r) => r.id)
          if (match.found) {
            setStore("permission", request.sessionID, match.index, reconcile(request))
            break
          }
          setStore(
            "permission",
            request.sessionID,
            produce((draft) => {
              draft.splice(match.index, 0, request)
            }),
          )
          break
        }

        case "question.replied":
        case "question.rejected": {
          changes?.add(event.properties.requestID)
          const requests = store.question[event.properties.sessionID]
          if (!requests) break
          const match = search(requests, event.properties.requestID, (r) => r.id)
          if (!match.found) break
          setStore(
            "question",
            event.properties.sessionID,
            produce((draft) => {
              draft.splice(match.index, 1)
            }),
          )
          break
        }

        case "question.asked": {
          const request = event.properties
          changes?.add(request.id)
          const requests = store.question[request.sessionID]
          if (!requests) {
            setStore("question", request.sessionID, [request])
            break
          }
          const match = search(requests, request.id, (r) => r.id)
          if (match.found) {
            setStore("question", request.sessionID, match.index, reconcile(request))
            break
          }
          setStore(
            "question",
            request.sessionID,
            produce((draft) => {
              draft.splice(match.index, 0, request)
            }),
          )
          break
        }

        case "todo.updated":
          changes?.add(`todos:${event.properties.sessionID}`)
          setStore("todo", event.properties.sessionID, event.properties.todos)
          break

        case "session.diff":
          changes?.add(`diff:${event.properties.sessionID}`)
          setStore("session_diff", event.properties.sessionID, event.properties.diff)
          break

        case "session.deleted": {
          changes?.add("session")
          const id = event.properties.info.id
          fullSyncedSessions.delete(id)
          hydratingSessions.delete(id)
          syncingSessions.delete(id)
          repair?.sessions.get(id)?.cancel.abort()
          repair?.sessions.delete(id)
          const result = search(store.session, id, (s) => s.id)
          if (result.found) {
            setStore(
              "session",
              produce((draft) => {
                draft.splice(result.index, 1)
              }),
            )
          }
          break
        }
        case "session.updated": {
          changes?.add("session")
          changes?.add(event.properties.info.id)
          const result = search(store.session, event.properties.info.id, (s) => s.id)
          if (result.found) {
            setStore("session", result.index, reconcile(event.properties.info))
            break
          }
          setStore(
            "session",
            produce((draft) => {
              draft.splice(result.index, 0, event.properties.info)
            }),
          )
          break
        }

        case "session.next.moved": {
          const result = search(store.session, event.properties.sessionID, (s) => s.id)
          if (!result.found) break
          setStore(
            "session",
            result.index,
            produce((session) => {
              session.directory = event.properties.location.directory
              session.path = event.properties.subdirectory
              session.workspaceID = event.properties.location.workspaceID
              session.time.updated = event.properties.timestamp
            }),
          )
          break
        }

        case "session.status": {
          changes?.add(`status:${event.properties.sessionID}`)
          setStore("session_status", event.properties.sessionID, event.properties.status)
          break
        }

        case "message.updated": {
          delivery.observe(event.properties.info)
          touchMessage(event.properties.info.sessionID, event.properties.info.id)
          const messages = store.message[event.properties.info.sessionID]
          if (!messages) {
            setStore("message", event.properties.info.sessionID, [event.properties.info])
            break
          }
          const result = search(messages, messageKey(event.properties.info), messageKey)
          if (result.found) {
            setStore("message", event.properties.info.sessionID, result.index, reconcile(event.properties.info))
            break
          }
          setStore(
            "message",
            event.properties.info.sessionID,
            produce((draft) => {
              draft.splice(result.index, 0, event.properties.info)
            }),
          )
          const updated = store.message[event.properties.info.sessionID]
          if (updated.length > 100) {
            const oldest = updated[0]
            batch(() => {
              setStore(
                "message",
                event.properties.info.sessionID,
                produce((draft) => {
                  draft.shift()
                }),
              )
              setStore(
                "part",
                produce((draft) => {
                  delete draft[oldest.id]
                }),
              )
            })
          }
          break
        }
        case "message.removed": {
          touchMessage(event.properties.sessionID, event.properties.messageID)
          const messages = store.message[event.properties.sessionID]
          if (!messages) break
          const index = messages.findIndex((message) => message.id === event.properties.messageID)
          if (index !== -1) {
            setStore(
              "message",
              event.properties.sessionID,
              produce((draft) => {
                draft.splice(index, 1)
              }),
            )
          }
          break
        }
        case "message.part.updated": {
          touchPart(event.properties.part.sessionID, event.properties.part.id)
          const parts = store.part[event.properties.part.messageID]
          if (!parts) {
            setStore("part", event.properties.part.messageID, [event.properties.part])
            break
          }
          const result = search(parts, event.properties.part.id, (part) => part.id)
          if (result.found) {
            setStore("part", event.properties.part.messageID, result.index, reconcile(event.properties.part))
            break
          }
          setStore(
            "part",
            event.properties.part.messageID,
            produce((draft) => {
              draft.splice(result.index, 0, event.properties.part)
            }),
          )
          break
        }

        case "message.part.delta": {
          const parts = store.part[event.properties.messageID]
          if (!parts) break
          const result = search(parts, event.properties.partID, (part) => part.id)
          if (!result.found) break
          touchPart(event.properties.sessionID, event.properties.partID)
          setStore(
            "part",
            event.properties.messageID,
            produce((draft) => {
              const part = draft[result.index]
              const field = event.properties.field as keyof typeof part
              const existing = part[field] as string | undefined
              ;(part[field] as string) = (existing ?? "") + event.properties.delta
            }),
          )
          break
        }

        case "message.part.removed": {
          touchPart(event.properties.sessionID, event.properties.partID)
          const parts = store.part[event.properties.messageID]
          if (!parts) break
          const result = search(parts, event.properties.partID, (part) => part.id)
          if (result.found) {
            setStore(
              "part",
              event.properties.messageID,
              produce((draft) => {
                draft.splice(result.index, 1)
              }),
            )
          }
          break
        }

        case "lsp.updated": {
          const workspace = project.workspace.current()
          void sdk.client.lsp.status({ workspace }).then((x) => setStore("lsp", x.data ?? []))
          break
        }

        case "vcs.branch.updated": {
          if (workspace === project.workspace.current()) {
            setStore("vcs", { branch: event.properties.branch })
          }
          break
        }
      }
    })

    const exit = useExit()
    const args = useArgs()

    async function bootstrap(input: { fatal?: boolean } = {}) {
      const fatal = input.fatal ?? true
      const workspace = project.workspace.current()
      const projectPromise = project.sync()
      const sessionListPromise = projectPromise.then(() => listSessions())

      // blocking - include session.list when continuing a session
      const providersPromise = sdk.client.config.providers({ workspace }, { throwOnError: true })
      const providerListPromise = sdk.client.provider.list({ workspace }, { throwOnError: true })
      const capabilitiesPromise = sdk.client.experimental.capabilities
        .get({ workspace }, { throwOnError: true })
        .then((x) => x.data)
        .catch(() => undefined)
      const consoleStatePromise = sdk.client.experimental.console
        .get({ workspace }, { throwOnError: true })
        .then((x) => x.data)
        .catch(() => emptyConsoleState)
      const agentsPromise = sdk.client.app.agents({ workspace }, { throwOnError: true })
      const configPromise = sdk.client.config.get({ workspace }, { throwOnError: true })
      await Promise.all([
        providersPromise,
        providerListPromise,
        capabilitiesPromise,
        agentsPromise,
        configPromise,
        projectPromise,
        ...(args.continue ? [sessionListPromise] : []),
      ])
        .then(async () => {
          const providersResponse = providersPromise.then((x) => x.data!)
          const providerListResponse = providerListPromise.then((x) => x.data!)
          const capabilitiesResponse = capabilitiesPromise
          const consoleStateResponse = consoleStatePromise
          const agentsResponse = agentsPromise.then((x) => x.data ?? [])
          const configResponse = configPromise.then((x) => x.data!)
          const sessionListResponse = args.continue ? sessionListPromise : undefined

          return Promise.all([
            providersResponse,
            providerListResponse,
            capabilitiesResponse,
            consoleStateResponse,
            agentsResponse,
            configResponse,
            ...(sessionListResponse ? [sessionListResponse] : []),
          ]).then((responses) => {
            const providers = responses[0]
            const providerList = responses[1]
            const capabilities = responses[2]
            const consoleState = responses[3]
            const agents = responses[4]
            const config = responses[5]
            const sessions = responses[6]

            batch(() => {
              setStore("provider", reconcile(providers.providers))
              setStore("provider_default", reconcile(providers.default))
              setStore("provider_next", reconcile(providerList))
              setStore("console_state", reconcile(consoleState))
              setStore("agent", reconcile(agents))
              setStore("config", reconcile(config))
              if (sessions !== undefined) setStore("session", reconcile(sessions))
            })
          })
        })
        .then(() => {
          if (store.status !== "complete") setStore("status", "partial")
          // non-blocking
          void Promise.all([
            ...(args.continue ? [] : [sessionListPromise.then((sessions) => setStore("session", reconcile(sessions)))]),
            consoleStatePromise.then((consoleState) => setStore("console_state", reconcile(consoleState))),
            sdk.client.command.list({ workspace }).then((x) => setStore("command", reconcile(x.data ?? []))),
            sdk.client.lsp.status({ workspace }).then((x) => setStore("lsp", reconcile(x.data ?? []))),
            sdk.client.mcp.status({ workspace }).then((x) => setStore("mcp", reconcile(x.data ?? {}))),
            sdk.client.experimental.resource
              .list({ workspace })
              .then((x) => setStore("mcp_resource", reconcile(x.data ?? {}))),
            sdk.client.formatter.status({ workspace }).then((x) => setStore("formatter", reconcile(x.data ?? []))),
            sdk.client.session.status({ workspace }).then((x) => {
              setStore("session_status", reconcile(x.data ?? {}))
            }),
            sdk.client.provider.auth({ workspace }).then((x) => setStore("provider_auth", reconcile(x.data ?? {}))),
            sdk.client.vcs.get({ workspace }).then((x) => setStore("vcs", reconcile(x.data))),
            project.workspace.sync(),
          ]).then(() => {
            setStore("status", "complete")
          })
        })
        .catch(async (e) => {
          console.error("tui bootstrap failed", {
            error: e instanceof Error ? e.message : String(e),
            name: e instanceof Error ? e.name : undefined,
            stack: e instanceof Error ? e.stack : undefined,
          })
          if (fatal) {
            exit(e)
          } else {
            throw e
          }
        })
    }

    // Fetch a session into the store, or join a fetch already in flight. IDs in
    // the tracker were updated by live events while the request was in flight
    // and keep their current value instead of being overwritten by the snapshot.
    function load(sessionID: string, refresh?: ReturnType<typeof createRecovery> & { cancel: AbortSignal }) {
      const inflight = syncingSessions.get(sessionID)
      if (inflight && !refresh) return inflight
      const tracker = { messages: new Set<string>(), parts: new Set<string>() }
      hydratingSessions.set(sessionID, tracker)
      const signal = refresh?.signal ?? sdk.signal
      const current = () => hydratingSessions.get(sessionID) === tracker && !signal.aborted
      function read<T>(
        item: RecoveryItem,
        request: (options: { signal: AbortSignal; throwOnError?: boolean }) => Promise<T>,
      ) {
        return refresh ? refresh.read(item, request, refresh.cancel) : request({ signal })
      }
      // Each snapshot can become usable while another read is backing off.
      // Only retry the GET, never the store updates or delivery callbacks.
      const history = read("history", async (options) => {
        const result = await sdk.client.session.messages({ sessionID, limit: 100 }, options)
        if (refresh && !Array.isArray(result.data)) throw new RecoveryError("history sync failed (invalid response)")
        return result.data
      }).then((messages) => {
        if (!current() || !messages) return
        setStore(
          produce((draft) => {
            const currentMessages = draft.message[sessionID] ?? []
            const infos = messages.flatMap((message) => {
              if (!tracker.messages.has(message.info.id)) return [message.info]
              const current = currentMessages.find((item) => item.id === message.info.id)
              return current ? [current] : []
            })
            infos.push(
              ...currentMessages.filter(
                (message) => tracker.messages.has(message.id) && !infos.some((item) => item.id === message.id),
              ),
            )
            infos.sort(compareMessage)
            const removed = infos.slice(0, -100)
            const visible = infos.slice(-100)
            const visibleIDs = new Set(visible.map((message) => message.id))
            for (const message of messages) {
              if (!visibleIDs.has(message.info.id)) {
                delete draft.part[message.info.id]
                continue
              }
              const currentParts = draft.part[message.info.id] ?? []
              const parts = message.parts.flatMap((part) => {
                const current = currentParts.find((item) => item.id === part.id)
                if (tracker.parts.has(part.id)) return current ? [current] : []
                if (
                  current &&
                  (part.type === "text" || part.type === "reasoning") &&
                  (current.type === "text" || current.type === "reasoning") &&
                  part.text.length === 0 &&
                  current.text.length > 0
                ) {
                  return [current]
                }
                return [part]
              })
              parts.push(
                ...currentParts.filter(
                  (part) => tracker.parts.has(part.id) && !parts.some((item) => item.id === part.id),
                ),
              )
              draft.part[message.info.id] = parts
            }
            for (const message of removed) delete draft.part[message.id]
            draft.message[sessionID] = visible
          }),
        )
        fullSyncedSessions.add(sessionID)
        for (const message of messages) delivery.observe(message.info)
      })
      const session = read("session", (options) =>
        sdk.client.session.get({ sessionID }, { ...options, throwOnError: true }),
      ).then(({ data }) => {
        if (!current() || changes?.has(sessionID)) return
        const match = search(store.session, sessionID, (s) => s.id)
        if (match.found) return setStore("session", match.index, reconcile(data))
        setStore(
          "session",
          produce((draft) => {
            draft.splice(match.index, 0, data)
          }),
        )
      })
      const todos = read("todos", async (options) => sdk.client.session.todo({ sessionID }, options)).then(
        ({ data }) => {
          if (current() && data && !changes?.has(`todos:${sessionID}`)) setStore("todo", sessionID, data)
        },
      )
      const diff = read("diff", async (options) => sdk.client.session.diff({ sessionID }, options)).then(({ data }) => {
        if (current() && data && !changes?.has(`diff:${sessionID}`)) setStore("session_diff", sessionID, data)
      })
      const task = Promise.allSettled([history, session, todos, diff])
        .then((results) => {
          // An obsolete load must not invalidate a newer snapshot or navigate home.
          if (hydratingSessions.get(sessionID) !== tracker) return
          if (results[0].status === "rejected") fullSyncedSessions.delete(sessionID)
          const failure = results.find((result) => result.status === "rejected")
          if (failure) throw failure.reason
        })
        .finally(() => {
          if (hydratingSessions.get(sessionID) !== tracker) return
          syncingSessions.delete(sessionID)
          hydratingSessions.delete(sessionID)
        })
      syncingSessions.set(sessionID, task)
      return task
    }

    onCleanup(() => repair?.controller.abort())

    async function resync() {
      repair?.controller.abort()
      const controller = new AbortController()
      const sessions = new Map<string, SessionRecovery>()
      repair = { controller, sessions }
      const refresh = createRecovery({
        signal: controller.signal,
        fetch: sdk.fetch,
        onRetry(reason) {
          setRecoveryError(reason)
          setRecovery(reason ? "retrying" : "syncing")
        },
      })
      const { read, signal } = refresh
      // A load can finish before the rest of the round. Keep its cancellation
      // handle and failure together so a later deletion invalidates both.
      function reload(id: string) {
        const entry: SessionRecovery = { cancel: new AbortController() }
        sessions.set(id, entry)
        return load(id, { ...refresh, cancel: entry.cancel.signal }).catch((reason: unknown) => {
          entry.failure = { reason }
        })
      }
      const changed = new Set<string>()
      changes = changed
      setRecoveryError(undefined)
      setRecovery("syncing")
      const workspace = project.workspace.current()
      const visible = route.data.type === "session" ? route.data.sessionID : undefined
      // A command can start AND finish in the gap. Never infer that the visible
      // session is fresh merely because both sides report idle.
      const results = await Promise.allSettled([
        visible && visible !== "dummy" ? reload(visible) : undefined,
        read("session list", (options) => listSessions(options.signal)).then((list) => {
          if (!signal.aborted && !changed.has("session")) setStore("session", reconcile(list))
        }),
        read("status", (options) => sdk.client.session.status({ workspace }, options)).then(async ({ data }) => {
          if (signal.aborted) return
          for (const id of Object.keys(store.session_status)) {
            if (changed.has(`status:${id}`)) data[id] = store.session_status[id]
          }
          setStore("session_status", reconcile(data))
          const busy = []
          for (const id of fullSyncedSessions) {
            if (id === visible) continue
            const last = store.message[id]?.at(-1)
            if (last?.role === "user" || (last && !last.time.completed) || ["busy", "retry"].includes(data[id]?.type)) {
              busy.push(reload(id))
            } else {
              fullSyncedSessions.delete(id) // Refresh inactive sessions on their next visit.
            }
          }
          await Promise.all(busy)
        }),
        read("permissions", (options) => sdk.client.permission.list({ workspace }, options)).then(({ data }) => {
          if (!signal.aborted) setStore("permission", reconcile(mergeRequests(data, store.permission, changed)))
        }),
        read("questions", (options) => sdk.client.question.list({ workspace }, options)).then(({ data }) => {
          if (!signal.aborted) setStore("question", reconcile(mergeRequests(data, store.question, changed)))
        }),
      ])
      if (controller.signal.aborted) return
      repair = undefined
      changes = undefined
      const failure =
        sessions.values().find((entry) => entry.failure)?.failure ??
        results.find((result) => result.status === "rejected")
      if (!signal.aborted && !failure) {
        batch(() => {
          setRecoveryError(undefined)
          setRecovery("idle")
        })
        return
      }
      setRecoveryError(failure?.reason instanceof RecoveryError ? failure.reason.message : "refresh failed")
      setRecovery("failed")
    }

    onMount(() => {
      void bootstrap()
    })

    const result = {
      recovery,
      recoveryError,
      delivery,
      data: store,
      set: setStore,
      get status() {
        return store.status
      },
      get ready() {
        if (startup.skipInitialLoading) return true
        return store.status !== "loading"
      },
      get path() {
        return project.instance.path()
      },
      session: {
        get(sessionID: string) {
          const match = search(store.session, sessionID, (s) => s.id)
          if (match.found) return store.session[match.index]
          return undefined
        },
        query() {
          return sessionListQuery()
        },
        async refresh() {
          const list = await listSessions()
          setStore("session", reconcile(list))
        },
        status(sessionID: string) {
          const session = result.session.get(sessionID)
          if (!session) return "idle"
          if (session.time.compacting) return "compacting"
          const messages = store.message[sessionID] ?? []
          const last = messages.at(-1)
          if (!last) return "idle"
          if (last.role === "user") return "working"
          return last.time.completed ? "idle" : "working"
        },
        async sync(sessionID: string) {
          if (fullSyncedSessions.has(sessionID)) return
          await load(sessionID)
        },
      },
      bootstrap,
    }
    return result
  },
})

function mergeRequests<T extends { id: string; sessionID: string }>(
  snapshot: T[],
  current: Record<string, T[]>,
  changed: ReadonlySet<string>,
) {
  // A live event supersedes only its own request. A reply can arrive before
  // the first time we see the request, so its absence must win too.
  const requests = [
    ...snapshot.filter((request) => !changed.has(request.id)),
    ...Object.values(current).flatMap((list) => list.filter((request) => changed.has(request.id))),
  ]
  const grouped: Record<string, T[]> = {}
  for (const request of requests.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    ;(grouped[request.sessionID] ??= []).push(request)
  }
  return grouped
}
