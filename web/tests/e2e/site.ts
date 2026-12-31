// The production build, running for real, and a browser reduced to what the
// editor needs: a cookie, pages, and forms posted as they are without JavaScript.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { FAKE_DATABASE_URL } from "../db/neon.ts";
import { freePort } from "../db/postgres.ts";

const web = fileURLToPath(new URL("../../", import.meta.url));

export async function startSite(postgresPort: number) {
  const port = await freePort();
  const url = `http://localhost:${port}`;
  // These win over .env.local, so a developer's own database is never used.
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(port)], {
    cwd: web,
    env: {
      ...process.env,
      NODE_ENV: "production",
      NODE_OPTIONS: `--import ${new URL("./preload.ts", import.meta.url).href}`,
      E2E_POSTGRES_PORT: String(postgresPort),
      DATABASE_URL: FAKE_DATABASE_URL,
      AUTH_SECRET: "e2e",
    },
  });
  let log = "";
  server.stdout.on("data", (chunk) => (log += chunk));
  server.stderr.on("data", (chunk) => (log += chunk));

  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null || attempt === 100) {
      server.kill();
      throw new Error(`The site did not start.\n${log}`);
    }
    if (await fetch(`${url}/login`).then((r) => r.ok, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    url,
    /** What the server printed that a healthy run does not. */
    errors: () => log.split("\n").filter((line) => /⨯|error/i.test(line)),
    stop: async () => {
      server.kill();
      if (server.exitCode === null) await once(server, "exit");
    },
  };
}

const decode = (html: string) =>
  html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const attribute = (tag: string, name: string) => {
  const found = tag.match(new RegExp(` ${name}="([^"]*)"`));
  return found && decode(found[1]);
};

export class Browser {
  cookie = "";
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }

  get(path: string) {
    return fetch(this.url + path, { headers: { cookie: this.cookie }, redirect: "manual" });
  }

  async page(path: string) {
    const response = await this.get(path);
    assert.equal(response.status, 200, path);
    return response.text();
  }

  /**
   * Presses `button` in the first form on `path` that has it and carries every
   * hidden value in `hidden`, typing `typed` into its fields. Answers with where
   * the server sent the browser, or the page it showed instead.
   */
  async press(
    path: string,
    button: string,
    typed: Record<string, string | string[]> = {},
    hidden: Record<string, string> = {},
  ) {
    const forms = (await this.page(path)).match(/<form[\s\S]*?<\/form>/g) ?? [];
    for (const form of forms) {
      const pressed = (form.match(/<button[\s\S]*?<\/button>/g) ?? []).find(
        (b) => decode(b.replace(/<[^>]*>/g, "")).trim().startsWith(button),
      );
      if (!pressed) continue;
      const inputs = (form.match(/<input[^>]*>/g) ?? []).filter((i) => attribute(i, "type") === "hidden");
      const values = new Map(inputs.map((i) => [attribute(i, "name") ?? "", attribute(i, "value") ?? ""]));
      if (!Object.entries(hidden).every(([name, value]) => values.get(name) === value)) continue;

      const body = new FormData();
      const override = attribute(pressed.slice(0, pressed.indexOf(">") + 1), "name");
      for (const [name, value] of values) {
        // A button with an action of its own replaces the form's.
        if (!(override && name.startsWith("$ACTION"))) body.append(name, value);
      }
      if (override) body.append(override, "");
      for (const [name, value] of Object.entries(typed)) {
        assert.ok(form.includes(`name="${name}"`), `"${button}" has no field ${name}`);
        for (const one of [value].flat()) body.append(name, one);
      }
      const response = await fetch(this.url + path, {
        method: "POST",
        body,
        headers: { cookie: this.cookie, origin: this.url },
        redirect: "manual",
      });
      const cookie = response.headers.get("set-cookie");
      if (cookie) this.cookie = cookie.split(";")[0];
      assert.ok(response.status < 400, `"${button}" on ${path}: ${response.status}`);
      return {
        to: decodeURIComponent(response.headers.get("location") ?? ""),
        html: decode(await response.text()),
      };
    }
    throw new Error(`No "${button}" on ${path} for ${JSON.stringify(hidden)}`);
  }
}
