// Minimal logger. Callers must only pass event names, short ids and states –
// never tokens, message text, commands or full payloads.

export type Logger = (msg: string) => void;

export const consoleLogger: Logger = (msg) => {
  process.stderr.write(`${new Date().toISOString()} ${msg}\n`);
};

export const silentLogger: Logger = () => {};
