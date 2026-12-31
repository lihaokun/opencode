// zero-import pure leaf module for HTTP scope header serialization
export const SCOPE_HEADER = "x-opencode-scope"
export const EXPECTED_SCOPE_HEADER = "x-opencode-expected-scope"

export function encodeScopeHeader(directory: string, workspaceID: string | undefined, fixed: boolean): string {
  const tuple = workspaceID !== undefined ? (["ws", workspaceID, fixed] as const) : (["dir", directory, false] as const)
  return JSON.stringify(tuple).replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
}

export function parseExpectedScope(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      (parsed[0] === "ws" || parsed[0] === "dir") &&
      typeof parsed[1] === "string"
    ) {
      return JSON.stringify([parsed[0], parsed[1]])
    }
    return undefined
  } catch {
    return undefined
  }
}
