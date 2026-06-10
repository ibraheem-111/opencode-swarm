/**
 * Notification plugin: desktop (notify-send) and optional ntfy.sh push when a
 * session finishes, errors, or asks for permission.
 *
 * Install: add to opencode.json `"plugin": ["opencode-swarm/plugin/notify"]`
 * or copy into `.opencode/plugins/` / `~/.config/opencode/plugins/`.
 *
 * Env:
 *   OPENCODE_NOTIFY_NTFY_TOPIC  — ntfy.sh topic for phone/push notifications (optional)
 *   OPENCODE_NOTIFY_DESKTOP=0   — disable desktop notifications
 */
import type { Plugin } from "@opencode-ai/plugin"

export async function sendNotification(title: string, body: string): Promise<void> {
  if (process.env.OPENCODE_NOTIFY_DESKTOP !== "0") {
    try {
      await Bun.spawn(["notify-send", "--app-name=opencode", title, body]).exited
    } catch {
      // notify-send not installed or no display — push channel below still works
    }
  }
  const topic = process.env.OPENCODE_NOTIFY_NTFY_TOPIC
  if (topic) {
    try {
      await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: "POST",
        headers: { Title: title },
        body,
      })
    } catch {
      // network failure must never break the agent loop
    }
  }
}

export const NotifyPlugin: Plugin = async ({ directory }) => {
  const project = directory.split("/").pop() ?? directory
  return {
    event: async ({ event }) => {
      switch (event.type) {
        case "session.idle":
          await sendNotification(`opencode · ${project}`, "Session finished")
          break
        case "session.error":
          await sendNotification(`opencode · ${project}`, "Session hit an error")
          break
        case "permission.updated":
          await sendNotification(`opencode · ${project}`, "Waiting for permission approval")
          break
      }
    },
  }
}
