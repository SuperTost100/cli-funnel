import { FunnelError } from "../../types.js";

/**
 * Feature flags that add tools or side effects. `none` turns them off. Checked against
 * `codex features list` on 0.166 and 0.178. A renamed flag fails open: the read-only sandbox and the deny-all
 * approvals still hold. `scripts/check-drift.mjs` reports a name that Codex no longer lists or lists as removed.
 */
const TOOL_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "multi_agent",
  "multi_agent_v2",
  "browser_use",
  "computer_use",
  "image_generation",
  "hooks",
  "tool_suggest",
  "goals",
  "sleep_tool",
  "code_mode_host",
  "memories",
  "in_app_browser",
];

/**
 * Features that a newer Codex removed and an older supported one still has on. They are switched off too, so `none`
 * holds on the older versions. Codex keeps a removed name in `codex features list` and accepts it switched off
 * without a warning (checked on 0.178), so the drift check only reports one that disappears from the list. Then the
 * versions that had it are below the supported range, or about to be, and the name can go.
 * `skill_search`: stable and on in 0.166, removed in 0.174.
 */
const REMOVED_TOOL_FEATURES = ["skill_search"];

/**
 * The MCP servers in the effective config, from the app-server's answer to `config/read` with the thread's `cwd`.
 * Codex parses every config layer itself, so every TOML spelling counts, and so do the system and project layers.
 * Servers that plugins and features add are not in it: switching the feature off removes them, and an `enabled`
 * override for a server that no config file defines makes Codex reject the whole configuration. Throws when the
 * answer has no `mcp_servers` table, so a `none` thread never starts with a server it could not see.
 */
export function configServers(res: unknown): string[] {
  const servers = (res as { config?: { mcp_servers?: unknown } } | null)?.config?.mcp_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("config/read returned no mcp_servers table.");
  return Object.keys(servers);
}

/**
 * Per-thread config overrides for `none`, in the dotted form `codex -c` takes.
 * Measured: a one-line prompt drops from about 19,000 input tokens to about 11,900, and the model
 * reports no shell tool. `servers` are the config's MCP servers, from `configServers`. They are switched off by name,
 * since an empty table does not replace them. The names go in a nested table, because a dotted key cannot spell a
 * name with a dot: `mcp_servers.a.b.enabled` is server `a`. Codex merges the table into the config, checked on 0.166.
 */
export function noToolsConfig(servers: string[], callers: Record<string, Record<string, unknown>> = {}): Record<string, unknown> {
  // The run refuses such a name before it gets here. This keeps a caller's server from taking the place of one that is switched off.
  const taken = Object.keys(callers).filter((name) => servers.includes(name));
  if (taken.length) throw new FunnelError(`MCP server ${taken.join(", ")} is already in the user's Codex config. Give the server another name.`, "invalid-selection");
  const table = { ...Object.fromEntries(servers.map((name) => [name, { enabled: false }])), ...callers };
  return Object.fromEntries([
    ...[...TOOL_FEATURES, ...REMOVED_TOOL_FEATURES].map((f) => [`features.${f}`, false]),
    ["web_search", "disabled"],
    // Codex 0.166 ignores `tools.view_image` and `include_apply_patch_tool` with a warning. `view_image` is a feature now.
    // `apply_patch` has no switch any more: at `none` the sandbox is read-only and every approval is denied, so it
    // cannot change a file.
    ["features.view_image", false],
    ...(Object.keys(table).length ? [["mcp_servers", table]] : []),
  ]);
}
