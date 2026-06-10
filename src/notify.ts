/**
 * Notification helpers shared by the notify plugin and the swarm runner.
 *
 * Env:
 *   OPENCODE_NOTIFY_NTFY_TOPIC  — ntfy.sh topic for phone/push notifications (optional)
 *   OPENCODE_NOTIFY_DESKTOP=0   — disable desktop notifications
 */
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
