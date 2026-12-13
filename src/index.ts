/**
 * dsh-plugin-better-glob — per-agent shadow replacement for the built-in
 * `glob` tool.
 *
 * ## Why per-agent registration
 *
 * The tools registry resolves a scope's view by layering: a scope's OWN
 * registrations shadow every inherited one (the global layer in headless
 * compositions, the preset's standing scope in web profiles, where the
 * web-app bundle disables the host-plane row and the `standard` preset mounts
 * `tool-fs-search` per session). A global registration cannot win in either
 * composition, and a bundle patch cannot reach preset files — so the shadow
 * registers into each agent's own layer (`agent.ctx`), which beats both.
 * `grep` is untouched, and no built-in rows are disabled.
 *
 * ## Mount points
 *
 * `agent/created` fires for every entered agent (main and subagents) before the
 * first prompt assembly, with `source` recording startup/resume/clear/compact —
 * each agent gets the shadow exactly once per fiber. The registration lands in
 * `agent.ctx`, which outlives this plugin, so the fiber hands every shadow it
 * created to its own teardown effect: a config reload or disable removes them
 * and the agent falls back to the built-in `glob`, instead of keeping a tool
 * whose closure reads the dead fiber's context. On reload `apply` runs after
 * that teardown, and a resync over the live `agents` registry re-shadows them
 * with the fresh config.
 *
 * ## Execution
 *
 * The tool reuses the built-in search suite's spawn plumbing (`runRipgrep`,
 * `toWorkdirRelative`, `trySaveFormattedResult`, `sampleAcrossTopLevel`) —
 * same packaged ripgrep binary, same subprocess seam, same error vocabulary.
 * Its own contribution is the exclusion set (VCS always + configurable
 * bottomless directories) and the `include` whitelist that lifts an excluded
 * directory back into one call at argv-construction time.
 * @module @huanlin/dsh-plugin-better-glob
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BetterGlobCaps, BetterGlobConfig } from './caps.ts'
import { resolveConfig } from './caps.ts'
import { defineBetterGlobTool } from './tool.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'better-glob'

/**
 * Services required by the plugin: `tools`/`systemPrompt` register the
 * shadow into agent scopes, `subprocess` executes ripgrep, `workingDirectory`
 * resolves the owning agent's working directory (read by the built-in
 * `runRipgrep` plumbing this tool reuses), `agents` lists live agents for the
 * reload resync.
 */
export const inject = ['tools', 'systemPrompt', 'subprocess', 'workingDirectory', 'agents']

export { Config } from './caps.ts'
export type { BetterGlobConfig } from './caps.ts'
export { buildGlobArgv, DEFAULT_EXCLUDE_DIRS, liftedExcludeNames, parseGlobArgs, VCS_EXCLUDES } from './argv.ts'
export type { GlobInput } from './argv.ts'
export type { GlobOutput, PathsSearchMeta } from './tool.ts'
export { defineBetterGlobTool, pathsMeta, pathsViewFromMeta, renderGlobValue } from './tool.ts'
export { resolveConfig } from './caps.ts'
export type { BetterGlobCaps } from './caps.ts'

/**
 * The prompt section the shadow registers per agent. Same name and order as
 * the built-in `tool:glob` section, so the agent-layer registration shadows
 * the built-in text; the section text names the configured exclusions and
 * the include whitelist escape hatch.
 * @param caps - the deployment's resolved caps.
 * @param order - the section order for `tool:glob` (resolve via
 *   `ctx.systemPrompt.getSectionOrder('TOOL_GLOB')` so the shadow stays
 *   aligned with the built-in registration).
 * @returns the section to register through `agent.ctx.systemPrompt`.
 */
export function shadowSection(caps: BetterGlobCaps, order: number): PromptSection {
  const excluded = caps.excludeDirs.length > 0
    ? `Bottomless directories (${caps.excludeDirs.join(', ')}) are excluded automatically — pass include (for example ["node_modules/**"]) when a search must look inside one.`
    : 'No directories are excluded by configuration.'
  return {
    name: 'tool:glob',
    order,
    text: 'Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. '
      + 'Results are files only, never directories, and include hidden and ignored files. '
      + excluded
      + ' A result that fits comes back in modification-time order.',
  }
}

/** Register the shadow into one agent's own layer; returns the combined disposer the fiber tears down. */
function shadowAgent(agent: Agent, tool: ToolDefinition, section: PromptSection): () => void {
  const disposeTool = agent.ctx.tools.register(tool)
  const disposeSection = agent.ctx.systemPrompt.section(section)
  return () => {
    disposeTool()
    disposeSection()
  }
}

/**
 * Per-agent shadow registrations, keyed weakly by agent. A generation of the
 * plugin withdraws the one it created when it unloads (shadows live in
 * `agent.ctx`, which outlives the plugin fiber); a later generation finds any
 * survivor here so its resync replaces that shadow instead of stacking on it.
 */
const shadowed = new WeakMap<Agent, () => void>()

/**
 * Register the better-`glob` shadow: an `agent/created` listener that
 * mounts the tool and prompt section into every agent's own layer, a resync
 * over already-live agents, and a teardown effect that hands every shadow this
 * fiber created back to the plugin's own lifetime.
 *
 * The registration lives in `agent.ctx`, which this fiber does not own: a
 * plugin unload (config reload, disable) removes the fiber's listeners and
 * prompt sections but leaves a live agent's tool registration behind. That
 * survivor generates calls against this fiber's context, inactive by then, and
 * every `glob` call fails as `cannot get required service "workingDirectory"
 * in inactive context` — `runRipgrep` reads that service through the context
 * captured at definition time.
 *
 * The listener is async and non-re-entrant: DSH awaits serial `agent/created`
 * dispatch (a rejection would fail agent creation), so it does no awaiting of
 * its own and a repeat event for the same agent is a no-op.
 * @param ctx - the plugin context; registrations and their teardown are effects scoped to it.
 * @param config - the (schemastery-defaulted) plugin configuration.
 */
export function apply(ctx: Context, config: BetterGlobConfig): void {
  const caps = resolveConfig(config)
  const tool = defineBetterGlobTool(ctx, caps)
  const section = shadowSection(caps, ctx.systemPrompt.getSectionOrder('TOOL_GLOB'))

  // Shadows created by THIS generation, keyed by agent: re-registering one agent
  // is a no-op, and the teardown below finds every registration to withdraw.
  const owned = new Map<Agent, () => void>()

  const shadow = (agent: Agent): void => {
    if (owned.has(agent)) return
    // A shadow left by a previous generation is withdrawn first, so the fresh
    // config takes over instead of stacking a second registration on the agent.
    shadowed.get(agent)?.()
    const dispose = shadowAgent(agent, tool, section)
    owned.set(agent, dispose)
    shadowed.set(agent, dispose)
  }

  ctx.on('agent/created', async ({ agent }) => {
    shadow(agent)
  })

  // Withdraw this generation's shadows before its fiber goes inactive. A reload
  // disposes this effect before `apply` runs again, so the resync below
  // re-registers live agents instead of leaving them on a dead context.
  ctx.effect(() => () => {
    for (const [agent, dispose] of owned) {
      // A later generation may already own this agent; leave its shadow alone.
      if (shadowed.get(agent) === dispose) shadowed.delete(agent)
      dispose()
    }
    owned.clear()
  }, 'better-glob shadows')

  // Agents entered before this plugin loaded, or before a reload.
  for (const agent of ctx.agents.list()) shadow(agent)
}
