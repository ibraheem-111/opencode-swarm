import type { Database } from "bun:sqlite"
import { MessageBus } from "./bus.ts"
import { SwarmMemory } from "./memory.ts"
import { SwarmState } from "./state.ts"
import { parseModel, type AgentSpec, type SwarmConfig } from "./config.ts"

/**
 * The slice of OpencodeClient the orchestrator needs — structural, so tests can
 * inject a fake and the real client just fits.
 */
export type SessionClient = {
  session: {
    create(opts: { body: { title: string } }): Promise<{ data?: { id: string }; error?: unknown }>
    prompt(opts: {
      path: { id: string }
      body: {
        model: { providerID: string; modelID: string }
        system?: string
        tools?: Record<string, boolean>
        parts: Array<{ type: "text"; text: string }>
      }
    }): Promise<{ data?: PromptResult; error?: unknown }>
  }
}

type PromptResult = {
  info?: { error?: { name?: string; data?: { message?: string } } }
  parts: Array<{ type: string; text?: string }>
}

export type SwarmEvent =
  | { type: "agent-spawned"; agent: string; sessionId: string }
  | { type: "agent-turn"; agent: string; round: number }
  | { type: "agent-done"; agent: string; result: string }
  | { type: "agent-failed"; agent: string; error: string }
  | { type: "messages-delivered"; agent: string; count: number }
  | { type: "swarm-done"; swarmId: string; status: string }

export type SwarmResult = {
  swarmId: string
  status: "completed" | "failed"
  agents: Array<{ name: string; status: string; result: string | null }>
}

const DEFAULT_MAX_ROUNDS = 5

/** The coordination tools every swarm agent must keep, even under a restrictive tools map. */
export const SWARM_TOOLS = [
  "swarm_memory_set",
  "swarm_memory_get",
  "swarm_memory_search",
  "swarm_memory_list",
  "swarm_send",
  "swarm_inbox",
  "swarm_agents",
] as const

export function swarmSystemPrompt(agent: AgentSpec, config: SwarmConfig): string {
  const teammates = config.agents
    .filter((a) => a.name !== agent.name)
    .map((a) => `- ${a.name}: ${a.task.slice(0, 120)}`)
    .join("\n")
  return [
    agent.system ?? "",
    `\n## Swarm context`,
    `You are agent "${agent.name}" in the swarm "${config.name}", collaborating with:`,
    teammates || "(no other agents)",
    `\nShared tools:`,
    `- swarm_memory_set/get/search/list: shared key-value memory all agents can read. Record decisions and findings others need.`,
    `- swarm_send: message another agent by name (or "*" to broadcast). Messages are delivered to them automatically.`,
    `- swarm_inbox: check for messages sent to you (delivered messages also arrive as new prompts).`,
    `- swarm_agents: list the agents in this swarm and their status.`,
    `Coordinate through these tools instead of assuming what others did.`,
  ].join("\n")
}

function textOf(result: PromptResult | undefined): string {
  return (result?.parts ?? [])
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text)
    .join("")
}

function formatDelivery(msgs: Array<{ from: string; body: string }>): string {
  const lines = msgs.map((m) => `From ${m.from}:\n${m.body}`).join("\n\n---\n\n")
  return `You received ${msgs.length === 1 ? "a message" : `${msgs.length} messages`} from your swarm teammates:\n\n${lines}\n\nAct on this if it affects your work, reply with swarm_send if needed, then continue or confirm you are done.`
}

export class Orchestrator {
  private state: SwarmState
  private bus!: MessageBus
  readonly memory: (swarmId: string) => SwarmMemory

  private onEvent: (e: SwarmEvent) => void
  private backoffMs: number

  constructor(
    private client: SessionClient,
    private db: Database,
    opts: { onEvent?: (e: SwarmEvent) => void; backoffMs?: number } = {},
  ) {
    this.state = new SwarmState(db)
    this.memory = (swarmId) => new SwarmMemory(db, swarmId)
    this.onEvent = opts.onEvent ?? (() => {})
    this.backoffMs = opts.backoffMs ?? 500
  }

  async run(config: SwarmConfig, opts: { resumeSwarmId?: string } = {}): Promise<SwarmResult> {
    const maxRounds = config.maxRounds ?? DEFAULT_MAX_ROUNDS
    let swarmId: string
    if (opts.resumeSwarmId) {
      const existing = this.state.getSwarm(opts.resumeSwarmId)
      if (!existing) throw new Error(`swarm ${opts.resumeSwarmId} not found`)
      swarmId = existing.id
    } else {
      swarmId = this.state.createSwarm(config.name, config)
    }
    this.bus = new MessageBus(this.db, swarmId)
    this.state.setSwarmStatus(swarmId, "running")

    const previous = new Map(this.state.getAgents(swarmId).map((a) => [a.name, a]))
    const pending = config.agents.filter((a) => previous.get(a.name)?.status !== "done")

    await Promise.all(pending.map((agent) => this.runAgent(swarmId, agent, config, maxRounds)))

    // Final sweep: late messages sent to agents that already finished.
    for (let round = 0; round < maxRounds && this.bus.undelivered().length > 0; round++) {
      for (const agent of config.agents) {
        const msgs = this.bus.inbox(agent.name)
        if (msgs.length === 0) continue
        const record = this.state.getAgents(swarmId).find((a) => a.name === agent.name)
        if (!record?.sessionId) {
          this.bus.markDelivered(msgs.map((m) => m.id))
          continue
        }
        this.bus.markDelivered(msgs.map((m) => m.id))
        this.onEvent({ type: "messages-delivered", agent: agent.name, count: msgs.length })
        await this.promptAgent(record.sessionId, agent, config, formatDelivery(msgs))
      }
    }
    // Anything still undelivered after maxRounds is dropped deliberately (ping-pong guard).
    this.bus.markDelivered(this.bus.undelivered().map((m) => m.id))

    const agents = this.state.getAgents(swarmId)
    const status = agents.some((a) => a.status === "failed") ? "failed" : "completed"
    this.state.setSwarmStatus(swarmId, status)
    this.onEvent({ type: "swarm-done", swarmId, status })
    return {
      swarmId,
      status,
      agents: agents.map((a) => ({ name: a.name, status: a.status, result: a.result })),
    }
  }

  private async runAgent(swarmId: string, agent: AgentSpec, config: SwarmConfig, maxRounds: number): Promise<void> {
    try {
      let sessionId = this.state.getAgents(swarmId).find((a) => a.name === agent.name)?.sessionId ?? null
      if (!sessionId) {
        const session = await this.client.session.create({ body: { title: `${config.name}/${agent.name}` } })
        if (!session.data) throw new Error(`session create failed: ${JSON.stringify(session.error)}`)
        sessionId = session.data.id
        this.state.upsertAgent(swarmId, agent.name, { sessionId, status: "running" })
        this.onEvent({ type: "agent-spawned", agent: agent.name, sessionId })
      } else {
        this.state.upsertAgent(swarmId, agent.name, { status: "running" })
      }

      this.onEvent({ type: "agent-turn", agent: agent.name, round: 0 })
      let lastText = await this.promptAgent(sessionId, agent, config, agent.task)

      for (let round = 1; round <= maxRounds; round++) {
        const msgs = this.bus.inbox(agent.name)
        if (msgs.length === 0) break
        this.bus.markDelivered(msgs.map((m) => m.id))
        this.onEvent({ type: "messages-delivered", agent: agent.name, count: msgs.length })
        this.onEvent({ type: "agent-turn", agent: agent.name, round })
        lastText = await this.promptAgent(sessionId, agent, config, formatDelivery(msgs))
      }

      this.state.upsertAgent(swarmId, agent.name, { status: "done", result: lastText })
      this.onEvent({ type: "agent-done", agent: agent.name, result: lastText })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.state.upsertAgent(swarmId, agent.name, { status: "failed", result: message })
      this.onEvent({ type: "agent-failed", agent: agent.name, error: message })
    }
  }

  private async promptAgent(sessionId: string, agent: AgentSpec, config: SwarmConfig, text: string): Promise<string> {
    const model = parseModel(agent.model ?? config.model)
    const userTools = agent.tools ?? config.tools
    // A restrictive map like {"*": false} must never strip the coordination tools.
    const tools = userTools
      ? { ...userTools, ...Object.fromEntries(SWARM_TOOLS.map((t) => [t, true])) }
      : undefined
    let lastError = ""
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.client.session.prompt({
        path: { id: sessionId },
        body: {
          model,
          system: swarmSystemPrompt(agent, config),
          ...(tools ? { tools } : {}),
          parts: [{ type: "text", text }],
        },
      })
      const modelError = result.data?.info?.error
      if (result.data && !modelError) return textOf(result.data)
      lastError = modelError
        ? `${modelError.name}: ${modelError.data?.message ?? JSON.stringify(modelError)}`
        : `prompt failed: ${JSON.stringify(result.error)}`
      await new Promise((r) => setTimeout(r, this.backoffMs * (attempt + 1) ** 2))
    }
    throw new Error(lastError)
  }
}
