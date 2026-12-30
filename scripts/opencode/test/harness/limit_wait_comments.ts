import { makeIssueApi } from "../fakes/forge.ts";
import { makeRepo } from "../fixtures.ts";

interface FakeLimitWaitComment {
  index: number;
  id: number;
  body: string;
  user: { login: string };
}

interface LimitWaitCommentState {
  failFind: boolean;
  failCreate: boolean;
  failUpdate: boolean;
  /** When set, the next find waits for the gate before answering. */
  findGate: Promise<void> | null;
  /** One-shot gates consumed by the next finds in order. */
  findGates: Promise<void>[];
  /** When set, the next update waits for the gate before answering. */
  updateGate: Promise<void> | null;
  /** One-shot gates consumed by the next updates in order. */
  updateGates: Promise<void>[];
}

/** Stateful fake forge comment API shared by the memory and PostgreSQL comment tests. */
export function statefulLimitWaitComments(
  opts: { pulls?: () => Promise<unknown[]>; settings?: string | (() => string | undefined) } = {}
) {
  const comments: FakeLimitWaitComment[] = [];
  const state: LimitWaitCommentState = {
    failFind: false,
    failCreate: false,
    failUpdate: false,
    findGate: null,
    findGates: [],
    updateGate: null,
    updateGates: [],
  };
  const calls = { find: 0, create: 0, update: 0 };
  let nextId = 1;
  let creates = 0;
  let edits = 0;
  const api = makeIssueApi({
    getRepo: async () => makeRepo(),
    getRepoFile: async () => {
      const content = typeof opts.settings === "function" ? opts.settings() : opts.settings;
      return content !== undefined ? { found: true as const, content } : { found: false as const };
    },
    listOpenPulls: async () => (opts.pulls ? await opts.pulls() : []) as never,
    findStickyIssueComment: async (_owner, _repo, index, botUsername, marker) => {
      calls.find++;
      const gate = state.findGates.shift() ?? state.findGate;
      if (gate) await gate;
      if (state.failFind) throw new Error("forge unavailable");
      const found = comments.find(
        (c) => c.index === index && c.user.login.toLowerCase() === botUsername.toLowerCase() && c.body.includes(marker)
      );
      return found ? { id: found.id, body: found.body } : undefined;
    },
    createIssueComment: async (_owner, _repo, index, body) => {
      calls.create++;
      if (state.failCreate) throw new Error("forge unavailable");
      creates++;
      const comment: FakeLimitWaitComment = { index, id: nextId++, body, user: { login: "jumi" } };
      comments.push(comment);
      return { id: comment.id, body, user: comment.user, created_at: "", updated_at: "" };
    },
    updateIssueComment: async (_owner, _repo, commentId, body) => {
      calls.update++;
      const gate = state.updateGates.shift() ?? state.updateGate;
      if (gate) await gate;
      if (state.failUpdate) throw new Error("forge unavailable");
      edits++;
      const found = comments.find((c) => c.id === commentId);
      if (found) found.body = body;
      return { id: commentId, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
    },
  });
  const seed = (index: number, body: string, login = "jumi") => {
    const comment: FakeLimitWaitComment = { index, id: nextId++, body, user: { login } };
    comments.push(comment);
    return comment;
  };
  return {
    api,
    comments,
    state,
    seed,
    stats: () => ({ creates, edits }),
    calls: () => ({ ...calls }),
  };
}

/** Resolve a deferred gate created for statefulLimitWaitComments. */
export function deferredGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Wait until an asynchronous test step reaches the expected state. */
export async function waitFor(check: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${label}`);
}
