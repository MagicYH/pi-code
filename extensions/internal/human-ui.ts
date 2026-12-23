/**
 * Whether a person can see and answer this session's UI. pi reports `hasUI` true in RPC
 * mode, which is how a subagent child runs, but nobody sits behind a child's RPC pipe:
 * its dialogs would only be cancelled by the parent. Inside a subagent every pi-code
 * extension therefore behaves as it does in print mode
 * (docs/wiki/subagents/messaging-design.md §14.2).
 */
export function hasHumanUI(ctx: { hasUI: boolean } | undefined): boolean {
  return ctx?.hasUI === true && process.env.PI_CODE_SUBAGENT !== '1'
}
