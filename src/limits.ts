/**
 * Reads a body as text, giving up (null) as soon as it passes `max` bytes instead of buffering
 * whatever arrives. A missing body reads as "". Errors while reading are the caller's to handle.
 */
export async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks).text(); // decoded in one go, so characters split between chunks survive
}

/** An outside service's JSON, or null if it's broken off, malformed or absurdly large. */
export async function readJson(res: Response, max = 1_000_000): Promise<unknown> {
  try {
    return JSON.parse((await readLimited(res.body, max)) ?? "null");
  } catch {
    return null;
  }
}
