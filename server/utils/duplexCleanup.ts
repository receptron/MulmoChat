// Recover a detached interaction when WebRTC could not confirm completion.
// Google accepts an interaction token in the browser or an API key header
// on the server (including when token issuance itself failed).
export const liveSocketUrl =
  "wss://generativelanguage.googleapis.com/v1beta/interactions/live";

export function ended(event: { event_type: string; status?: string }) {
  return (
    event.event_type === "interaction.completed" ||
    event.event_type === "interaction.cancelled" ||
    (event.event_type === "interaction.status_update" &&
      (event.status === "completed" || event.status === "cancelled"))
  );
}

export function cancelDetached(
  id: string,
  socket: WebSocket | import("ws").default,
): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(false), 8000);
    let done = false;
    function finish(confirmed: boolean) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(confirmed);
      socket.close();
    }
    socket.onclose = socket.onerror = () => finish(false);
    socket.onopen = () =>
      socket.send(JSON.stringify({ event_type: "interaction.connect", id }));
    socket.onmessage = ({ data }: { data: unknown }) => {
      try {
        const event = JSON.parse(String(data));
        if (event.event_type === "interaction.connected")
          socket.send(JSON.stringify({ event_type: "interaction.cancel" }));
        if (ended(event)) finish(true);
        if (event.event_type === "error") finish(false);
      } catch {
        finish(false);
      }
    };
  });
}
