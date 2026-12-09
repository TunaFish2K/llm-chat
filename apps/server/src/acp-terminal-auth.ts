import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import * as pty from "node-pty";
import type { AcpAuthMethodDto, AcpTerminalAuthSessionDto } from "@llm-chat/contracts";
import type { AcpProfileRecord } from "./generation-types";
import { buildAcpSpawnEnv } from "./acp-client-manager";

const MAX_OUTPUT_CHARS = 64 * 1024;
const SESSION_TTL_MS = 5 * 60 * 1000;
const ANSI_PATTERN = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;
const URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/g;

interface LiveAuthSession {
  dto: AcpTerminalAuthSessionDto;
  ptyProcess: pty.IPty | null;
  expiryTimer: NodeJS.Timeout | null;
}

export class AcpTerminalAuthManager {
  private readonly sessions = new Map<string, LiveAuthSession>();
  private closed = false;

  start(profile: AcpProfileRecord, method: AcpAuthMethodDto): AcpTerminalAuthSessionDto {
    if (this.closed) throw new Error("ACP terminal auth manager is closed");
    if (method.type !== "terminal") {
      throw new Error(`Auth method "${method.id}" is not a terminal authentication method`);
    }

    const id = randomUUID();
    const now = Date.now();
    const dto: AcpTerminalAuthSessionDto = {
      id,
      profileId: profile.id,
      methodId: method.id,
      status: "running",
      output: "",
      urls: [],
      exitCode: null,
      error: null,
      startedAt: now,
      completedAt: null
    };

    const args = [...profile.args, ...(method.args ?? [])];
    const env = buildAcpSpawnEnv(profile.env, method.env);
    let ptyProcess: pty.IPty;
    try {
      ptyProcess = pty.spawn(profile.command, args, {
        name: "xterm-256color",
        cols: 120,
        rows: 36,
        cwd: homedir(),
        env
      });
    } catch (error) {
      dto.status = "failed";
      dto.error = error instanceof Error ? error.message : String(error);
      dto.completedAt = Date.now();
      const live: LiveAuthSession = { dto, ptyProcess: null, expiryTimer: null };
      this.sessions.set(id, live);
      this.scheduleExpiry(id);
      return { ...dto, urls: [...dto.urls] };
    }

    const live: LiveAuthSession = {
      dto,
      ptyProcess,
      expiryTimer: null
    };
    this.sessions.set(id, live);

    ptyProcess.onData((chunk) => {
      const cleaned = stripAnsi(chunk);
      live.dto.output = `${live.dto.output}${cleaned}`.slice(-MAX_OUTPUT_CHARS);
      extractUrls(live.dto.output, live.dto.urls);
    });

    ptyProcess.onExit(({ exitCode }) => {
      live.ptyProcess = null;
      if (live.dto.status === "running") {
        live.dto.exitCode = exitCode;
        live.dto.status = exitCode === 0 ? "completed" : "failed";
        if (exitCode !== 0 && !live.dto.error) {
          live.dto.error = `Terminal auth exited with code ${exitCode}`;
        }
        live.dto.completedAt = Date.now();
      }
      this.scheduleExpiry(id);
    });

    return { ...dto, urls: [...dto.urls] };
  }

  get(sessionId: string): AcpTerminalAuthSessionDto | null {
    const live = this.sessions.get(sessionId);
    if (!live) return null;
    return { ...live.dto, urls: [...live.dto.urls] };
  }

  sendInput(sessionId: string, data: string): AcpTerminalAuthSessionDto | null {
    const live = this.sessions.get(sessionId);
    if (!live) return null;
    if (live.dto.status === "running" && live.ptyProcess) {
      live.ptyProcess.write(data);
    }
    return { ...live.dto, urls: [...live.dto.urls] };
  }

  cancel(sessionId: string): AcpTerminalAuthSessionDto | null {
    const live = this.sessions.get(sessionId);
    if (!live) return null;
    if (live.dto.status === "running") {
      live.dto.status = "cancelled";
      live.dto.completedAt = Date.now();
      try {
        live.ptyProcess?.kill();
      } catch {
        // Ignore kill failures if already exited.
      }
      live.ptyProcess = null;
      this.scheduleExpiry(sessionId);
    }
    return { ...live.dto, urls: [...live.dto.urls] };
  }

  close(): void {
    this.closed = true;
    for (const live of this.sessions.values()) {
      if (live.expiryTimer) clearTimeout(live.expiryTimer);
      try {
        live.ptyProcess?.kill();
      } catch {
        // Ignore kill failures during shutdown.
      }
      live.ptyProcess = null;
    }
    this.sessions.clear();
  }

  private scheduleExpiry(sessionId: string): void {
    const live = this.sessions.get(sessionId);
    if (!live) return;
    if (live.expiryTimer) clearTimeout(live.expiryTimer);
    live.expiryTimer = setTimeout(() => {
      this.sessions.delete(sessionId);
    }, SESSION_TTL_MS);
    live.expiryTimer.unref?.();
  }
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function extractUrls(text: string, target: string[]): void {
  const seen = new Set(target);
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[.,;]+$/, "");
    if (!seen.has(url)) {
      seen.add(url);
      target.push(url);
    }
  }
}
