/** VM Bridge sends at least an empty line every few seconds, so after this long without one the connection is dead. */
const silenceMs = 60_000;

/** The events of an answer in JSON lines, each as it comes. */
export async function* jsonLines<Event>(response: Response): AsyncGenerator<Event> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silence = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("silent")), silenceMs)));
      const { done, value } = await Promise.race([reader.read(), silence])
        .catch(() => {
          throw new Error("Lost the connection to VM Bridge.");
        })
        .finally(() => clearTimeout(timer));
      if (done) return;
      const lines = (buffer + decoder.decode(value, { stream: true })).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line) yield JSON.parse(line) as Event;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
