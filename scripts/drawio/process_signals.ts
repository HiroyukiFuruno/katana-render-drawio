import type { ChildProcessOwner } from "./child_process_owner";

export const INTERRUPTION_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function installSignalHandlers(
  owner: ChildProcessOwner,
  onSignal: (signal: NodeJS.Signals) => void,
): () => void {
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of INTERRUPTION_SIGNALS) {
    const handler = () => {
      onSignal(signal);
      owner.terminate(signal);
    };
    handlers.set(signal, handler);
    process.once(signal, handler);
  }
  return () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
}
