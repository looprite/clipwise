// A stand-in for Voyage, for the checks. Nothing here is used by the server.
// (Split out of extract/stub-model.ts when extraction and its Anthropic stub
// were removed, SAA-370 step 3.)

import type { Embedder } from "./voyage.js";

// Resolves after ms, or rejects with an AbortError as soon as the signal aborts.
export function waitFor(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type StubEmbedderOptions = {
  // The first this many calls fail, as Voyage failing would.
  failFirst?: number;
  // Called first on every call; may wait (honouring the signal) or do other work.
  onCall?: (n: number, signal: AbortSignal | undefined) => Promise<void> | void;
};

export function makeStubEmbedder(opts: StubEmbedderOptions = {}): Embedder & { calls: number } {
  const fn = (async (texts: string[], _inputType: "document" | "query", signal?: AbortSignal) => {
    fn.calls++;
    await opts.onCall?.(fn.calls, signal);
    if (fn.calls <= (opts.failFirst ?? 0)) throw new Error("voyage embed 500");
    return texts.map((_, i) => Array.from({ length: 1024 }, (_, k) => ((i + k) % 7) / 7));
  }) as Embedder & { calls: number };
  fn.calls = 0;
  return fn;
}
