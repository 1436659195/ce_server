/**
 * Per-(machine, terminal) ANSI byte buffer surviving React tab unmounts.
 */
export class TerminalStreams {
  private entries = new Map<
    string,
    { chunks: string[]; size: number; listeners: Set<(s: string) => void>; resets: Set<() => void> }
  >();

  private key(machineId: string, sid: string): string {
    return JSON.stringify([machineId, sid]);
  }

  private entry(machineId: string, sid: string) {
    const k = this.key(machineId, sid);
    let e = this.entries.get(k);
    if (!e) {
      e = { chunks: [], size: 0, listeners: new Set(), resets: new Set() };
      this.entries.set(k, e);
    }
    return e;
  }

  write(machineId: string, sid: string, bytes: string): void {
    const e = this.entry(machineId, sid);
    e.chunks.push(bytes);
    e.size += bytes.length;
    if (bytes.length > 1_000_000) {
      e.chunks = [bytes.slice(-1_000_000)];
      e.size = 1_000_000;
    }
    while (e.size > 1_000_000 && e.chunks.length > 1) {
      e.size -= e.chunks.shift()!.length;
    }
    e.listeners.forEach((fn) => fn(bytes));
  }

  subscribe(
    machineId: string,
    sid: string,
    listener: (s: string) => void,
    onReset?: () => void,
  ): () => void {
    const e = this.entry(machineId, sid);
    if (e.chunks.length > 0) {
      listener(e.chunks.join(''));
    }
    e.listeners.add(listener);
    if (onReset) e.resets.add(onReset);
    return () => {
      e.listeners.delete(listener);
      if (onReset) e.resets.delete(onReset);
    };
  }

  reset(machineId: string, sid: string): void {
    const e = this.entry(machineId, sid);
    e.chunks = [];
    e.size = 0;
    e.resets.forEach((fn) => fn());
  }
}

export const terminalStreams = new TerminalStreams();
