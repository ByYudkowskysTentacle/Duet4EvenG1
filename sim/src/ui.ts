// Interactive terminal mode: draws the glasses screen and maps keys.

import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";

import type { DeviceClient } from "./client.ts";
import { Glasses } from "./glasses.ts";

const MAX_INSTRUCTION = 4000;

export async function runInteractive(client: DeviceClient, cols: number): Promise<number> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    process.stderr.write("interactive mode needs a terminal; use a subcommand instead (see --help)\n");
    return 2;
  }
  const g = new Glasses(cols);
  g.update({ type: "snapshot", sessions: client.sorted() });

  let busy = false; // true while a prompt owns the terminal
  const draw = () => {
    if (busy) return;
    stdout.write("\x1b[2J\x1b[H" + g.screen() + "\n");
  };

  client.on("message", (m) => {
    g.update(m);
    if (m.type === "alert") stdout.write("\x07"); // bell, like the glasses' chime
    draw();
  });

  return new Promise<number>((resolve) => {
    const finish = (code: number) => {
      clearInterval(tick);
      stdin.setRawMode(false);
      stdin.off("keypress", onKey);
      stdin.pause();
      client.close();
      resolve(code);
    };
    client.on("close", () => {
      stdout.write("\nrelay connection closed\n");
      finish(1);
    });

    const compose = async (sessionId: string) => {
      busy = true;
      stdin.setRawMode(false);
      stdin.off("keypress", onKey);
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        const name = g.sessions.find((s) => s.session_id === sessionId)?.name ?? sessionId;
        const text = (await rl.question(`\nSay to ${name} (empty to cancel): `)).trim();
        if (!text) {
          g.status = "cancelled";
        } else if (text.length > MAX_INSTRUCTION) {
          g.status = `too long (${text.length} > ${MAX_INSTRUCTION})`;
        } else {
          const ok = (await rl.question(`Send "${text.slice(0, 200)}"? [y/N] `)).trim().toLowerCase();
          if (ok === "y" || ok === "yes") {
            const r = await client.instruct(sessionId, text);
            g.status = r.ok ? "sent" : `error: ${r.error}`;
          } else {
            g.status = "cancelled";
          }
        }
      } finally {
        rl.close();
        stdin.resume();
        stdin.setRawMode(true);
        stdin.on("keypress", onKey);
        busy = false;
        draw();
      }
    };

    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } | undefined) => {
      if (key?.ctrl && key.name === "c") return finish(0);
      const name = key?.name ?? str ?? "";
      const action = g.key(name);
      if (!action) return draw();
      if (action.type === "quit") return finish(0);
      if (action.type === "compose") {
        void compose(action.sessionId);
        return;
      }
      void client.verdict(action.sessionId, action.requestId, action.behavior).then((r) => {
        if (r.ok) g.back();
        g.status = r.ok ? `${action.behavior} sent` : `error: ${r.error}`;
        draw();
      });
    };

    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("keypress", onKey);
    const tick = setInterval(draw, 5000); // refresh ages
    draw();
  });
}
