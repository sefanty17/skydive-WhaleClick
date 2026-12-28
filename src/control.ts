const agentMoods = ["wave", "happy", "think", "point", "idle"] as const;
export type AgentMood = typeof agentMoods[number];

export type AgentTask =
  | { op: "card"; subject: string; explanation: string; followup?: string }
  | { op: "say"; text: string; mood?: AgentMood };

export type AgentCommand = AgentTask | { op: "stop" };
export type AgentTaskKind = AgentTask["op"];

function hasOnlyFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function readText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > maxLength) return undefined;
  if (/[\p{Cc}\u2028\u2029\uD800-\uDFFF]/u.test(trimmed)) return undefined;
  return trimmed;
}

export function parseAgentCommand(line: unknown): AgentCommand | undefined {
  if (typeof line !== "string") return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
  const value = decoded as Record<string, unknown>;
  switch (value.op) {
    case "stop":
      return hasOnlyFields(value, ["op"]) ? { op: "stop" } : undefined;
    case "say": {
      if (!hasOnlyFields(value, ["op", "text", "mood"])) return undefined;
      const text = readText(value.text, 40);
      if (!text) return undefined;
      if (!Object.hasOwn(value, "mood")) return { op: "say", text };
      if (typeof value.mood !== "string" || !agentMoods.some((mood) => mood === value.mood)) return undefined;
      return { op: "say", text, mood: value.mood as AgentMood };
    }
    case "card": {
      if (!hasOnlyFields(value, ["op", "subject", "explanation", "followup"])) return undefined;
      const subject = readText(value.subject, 60);
      const explanation = readText(value.explanation, 120);
      if (!subject || !explanation) return undefined;
      if (!Object.hasOwn(value, "followup")) return { op: "card", subject, explanation };
      const followup = readText(value.followup, 120);
      return followup ? { op: "card", subject, explanation, followup } : undefined;
    }
    default:
      return undefined;
  }
}

interface AgentControlEffects {
  canStart(active: AgentTaskKind | undefined): boolean;
  start(task: AgentTask, complete: () => boolean): void;
  stop(kind: AgentTaskKind): void;
}

export class AgentControl {
  private current?: { kind: AgentTaskKind };
  private readonly effects: AgentControlEffects;

  constructor(effects: AgentControlEffects) {
    this.effects = effects;
  }

  get active(): AgentTaskKind | undefined {
    return this.current?.kind;
  }

  receive(line: unknown): boolean {
    const command = parseAgentCommand(line);
    if (!command) return false;
    if (command.op === "stop") {
      this.cancel();
      return true;
    }
    if (!this.effects.canStart(this.active)) return false;
    this.cancel();
    const task = { kind: command.op };
    this.current = task;
    try {
      this.effects.start(command, () => {
        if (this.current !== task) return false;
        this.current = undefined;
        return true;
      });
    } catch (error) {
      if (this.current === task) this.cancel();
      throw error;
    }
    return true;
  }

  cancel(): void {
    const task = this.current;
    this.current = undefined;
    if (task) this.effects.stop(task.kind);
  }

  takeOverCard(): void {
    if (this.current?.kind === "card") this.current = undefined;
  }
}
