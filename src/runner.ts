import { createOpencodeClient } from "@opencode-ai/sdk"
import { spawn } from "node:child_process"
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

/**
 * Spawn `opencode serve` in its own process group so close() can kill the whole
 * tree. The SDK's createOpencodeServer only SIGTERMs the direct child, which the
 * opencode binary survives — that leaked CPU-burning servers in production
 * (software-factory finding, 2026-06-11).
 */
async function spawnOpencodeServer(opts: {
  port: number
  config: Record<string, unknown>
  timeoutMs?: number
}): Promise<{ url: string; close(): Promise<void> }> {
  const proc = spawn("opencode", ["serve", "--hostname=127.0.0.1", `--port=${opts.port}`], {
    env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(opts.config) },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  proc.unref()

  const url = await new Promise<string>((resolvePromise, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`timeout waiting for opencode serve to start after ${opts.timeoutMs ?? 30_000}ms`))
      void close()
    }, opts.timeoutMs ?? 30_000)
    let output = ""
    const onData = (chunk: Buffer) => {
      output += chunk.toString()
      const match = output.match(/opencode server listening.*?on\s+(https?:\/\/\S+)/)
      if (match?.[1]) {
        clearTimeout(timeout)
        resolvePromise(match[1])
      }
    }
    proc.stdout?.on("data", onData)
    proc.stderr?.on("data", onData)
    proc.on("error", (err) => {
      clearTimeout(timeout)
      reject(err)
    })
    proc.on("exit", (code) => {
      clearTimeout(timeout)
      reject(new Error(`opencode serve exited with code ${code}${output.trim() ? `\n${output}` : ""}`))
    })
  })

  const groupAlive = () => {
    try {
      process.kill(-proc.pid!, 0)
      return true
    } catch {
      return false
    }
  }
  async function close(): Promise<void> {
    if (!proc.pid) return
    try {
      process.kill(-proc.pid, "SIGTERM")
    } catch {
      return // group already gone
    }
    for (let waited = 0; waited < 3_000 && groupAlive(); waited += 100) {
      await new Promise((r) => setTimeout(r, 100))
    }
    if (groupAlive()) {
      try {
        process.kill(-proc.pid, "SIGKILL")
      } catch {}
    }
  }
  return { url, close }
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
  let server: { close(): Promise<void> } | null = null
  let result: SwarmResult
  // The spawned server must come down the moment orchestration ends — before the
  // report/notify tail — so nothing in that tail can leave `opencode serve` running.
  try {
    if (!serverUrl) {
      const spawned = await spawnOpencodeServer({
        port: opts.port ?? 21000 + Math.floor(Math.random() * 8000),
        config: { plugin: [resolveSwarmPluginPath()] },
      })
      serverUrl = spawned.url
      server = spawned
    }
    const client = createOpencodeClient({ baseUrl: serverUrl })
    const orchestrator = new Orchestrator(client, db, { onEvent: opts.onEvent })
    result = await orchestrator.run(config, { resumeSwarmId: opts.resumeSwarmId })
  } finally {
    await server?.close()
    process.chdir(prevCwd)
  }

  const reportPath = writeReport(dir, db, result.swarmId)
  if (!opts.quiet) {
    await sendNotification(
      `swarm · ${config.name}`,
      `${result.status} — ${result.agents.map((a) => `${a.name}: ${a.status}`).join(", ")}`,
    )
  }
  return { ...result, reportPath } as SwarmResult & { reportPath: string }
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
