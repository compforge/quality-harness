/** A root-owned byte budget. Reservations are made only after obtaining a network slot. */
export class LogByteBudget {
  #available: number;
  #reserved = 0;
  readonly #waiters = new Set<() => void>();
  constructor(readonly maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Invalid total log budget");
    this.#available = maxBytes;
  }
  async reserve(maxBytes: number, signal?: AbortSignal): Promise<number> {
    // In-flight reservations may return unused bytes. Only settled usage can exhaust the budget.
    while (this.#available <= 0 && this.#reserved > 0) {
      await new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const abort = () => { this.#waiters.delete(wake); reject(signal!.reason); };
        const wake = () => { signal?.removeEventListener("abort", abort); resolve(); };
        this.#waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    signal?.throwIfAborted();
    const reserved = Math.max(0, Math.min(maxBytes, this.#available));
    this.#available -= reserved;
    this.#reserved += reserved;
    return reserved;
  }
  settle(reserved: number, bytesRead: number): void {
    this.#reserved -= reserved;
    this.#available += reserved - bytesRead;
    for (const resolve of this.#waiters) resolve();
    this.#waiters.clear();
  }
}
