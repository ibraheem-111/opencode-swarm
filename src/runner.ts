import { createOpencodeServer, createOpencodeClient } from "@opencode-ai/sdk"
import { existsSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { openDb, resolveDbPath } from "./db.ts"
import { MessageBus } from "./bus.ts"
import { SwarmMemory } from "./memory.ts"
import { SwarmState } from "./state.ts"
import { Orchestrator, type SwarmEvent, type SwarmResult } from "./orchestrator.ts"
import type { SwarmConfig } from "./config.ts"
import { sendNotification } from "./notify.ts"

/**
 * Locate the swarm plugin to inject into the spawned opencode server:
 * 1. OPENCODE_SWARM_PLUGIN env (containers / custom layouts)
 * 2. the source plugin, when running from the repo / npm package
 * 3. swarm-plugin.js next to the executable (compiled-binary releases)
 */
function resolveSwarmPluginPath(): string {
  if (process.env.OPENCODE_SWARM_PLUGIN) return process.env.OPENCODE_SWARM_PLUGIN
  const dev = resolve(import.meta.dir, "../plugin/swarm.ts")
  if (existsSync(dev)) return dev
  const adjacent = resolve(dirname(process.execPath), "swarm-plugin.js")
  if (existsSync(adjacent)) return adjacent
  throw new Error(
    "cannot locate the swarm plugin — set OPENCODE_SWARM_PLUGIN to the path of swarm-plugin.js (shipped alongside the swarm binary)",
  )
}

export type RunOptions = {
  /** Project directory the agents work in. Default: cwd. */
  dir?: string
  /** Attach to an existing opencode server instead of spawning one. */
  serverUrl?: string
  /** Resume an existing swarm by id. */
  resumeSwarmId?: string
  port?: number
  onEvent?: (e: SwarmEvent) => void
  /** Skip the completion notification (used by tests). */
  quiet?: boolean
}

/** Run a swarm end-to-end: spawn server (with the swarm plugin), orchestrate, report, notify. */
export async function runSwarm(config: SwarmConfig, opts: RunOptions = {}): Promise<SwarmResult> {
  const dir = resolve(opts.dir ?? process.cwd())
  const prevCwd = process.cwd()
  process.chdir(dir) // createOpencodeServer spawns `opencode serve` in cwd
  const db = openDb(resolveDbPath(dir))

  let serverUrl = opts.serverUrl
  let server: { close(): void } | null = null
  try {
    if (!serverUrl) {
      const spawned = await createOpencodeServer({
        hostname: "127.0.0.1",
        port: opts.port ?? 21000 + Math.floor(Math.random() * 8000),
        timeout: 30_000,
        config: { plugin: [resolveSwarmPluginPath()] },
      })
      serverUrl = spawned.url
      server = spawned
    }
    const client = createOpencodeClient({ baseUrl: serverUrl })
    const orchestrator = new Orchestrator(client, db, { onEvent: opts.onEvent })
    const result = await orchestrator.run(config, { resumeSwarmId: opts.resumeSwarmId })

    const reportPath = writeReport(dir, db, result.swarmId)
    if (!opts.quiet) {
      await sendNotification(
        `swarm · ${config.name}`,
        `${result.status} — ${result.agents.map((a) => `${a.name}: ${a.status}`).join(", ")}`,
      )
    }
    return { ...result, reportPath } as SwarmResult & { reportPath: string }
  } finally {
    server?.close()
    process.chdir(prevCwd)
  }
}

export function writeReport(dir: string, db: ReturnType<typeof openDb>, swarmId: string): string {
  const state = new SwarmState(db)
  const swarm = state.getSwarm(swarmId)
  const agents = state.getAgents(swarmId)
  const memory = new SwarmMemory(db, swarmId).list()
  const messages = new MessageBus(db, swarmId)

  const lines = [
    `# Swarm report: ${swarm?.name ?? swarmId}`,
    ``,
    `- id: ${swarmId}`,
    `- status: ${swarm?.status}`,
    `- total cost: $${state.totalCost(swarmId).toFixed(4)}`,
    `- finished: ${new Date().toISOString()}`,
    ``,
    `## Agents`,
    ...agents.flatMap((a) => [``, `### ${a.name} [${a.status}] ($${a.costUsd.toFixed(4)})`, ``, a.result ?? "(no result)"]),
    ``,
    `## Shared memory`,
    ...(memory.length === 0
      ? [``, `(empty)`]
      : memory.flatMap((e) => [``, `### ${e.key} (by ${e.updatedBy ?? "?"})`, ``, e.value])),
    ``,
    `## Messages`,
    ...agents.flatMap((a) =>
      messages.inbox(a.name, { all: true }).map((m) => `- ${m.from} → ${m.to}: ${m.body.slice(0, 200)}`),
    ),
    ``,
  ]
  const reportsDir = `${dir}/.swarm/reports`
  mkdirSync(reportsDir, { recursive: true })
  const path = `${reportsDir}/${swarmId}.md`
  Bun.write(path, lines.join("\n"))
  return path
}
