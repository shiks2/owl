import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import type { Question, RepoMap } from "../src/types.ts";

type ChatAgentCtor = {
  prototype: {
    resetTurnState: () => void;
    onChatMessage: (onFinish: unknown, options?: unknown) => Promise<Response>;
  };
};

async function loadChatAgent(): Promise<ChatAgentCtor> {
  const aiPath = import.meta.resolve("ai");
  const result = await build({
    entryPoints: ["src/server.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "stub-cf-runtime",
        setup(b) {
          b.onResolve({ filter: /^ai$/ }, () => ({
            path: aiPath,
            external: true
          }));
          b.onResolve(
            {
              filter:
                /^(cloudflare:workers|agents|@cloudflare\/ai-chat|workers-ai-provider)$/
            },
            (args) => ({ path: args.path, namespace: "stub" })
          );
          b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            if (args.path === "@cloudflare/ai-chat") {
              return {
                contents:
                  "export class AIChatAgent { resetTurnState() { this._superResetCalled = (this._superResetCalled || 0) + 1; } }",
                loader: "js"
              };
            }
            if (args.path === "agents") {
              return {
                contents:
                  "export const callable = () => () => {}; export const routeAgentRequest = async () => null;",
                loader: "js"
              };
            }
            if (args.path === "workers-ai-provider") {
              return {
                contents: "export const createWorkersAI = () => () => ({});",
                loader: "js"
              };
            }
            return { contents: "export default {};", loader: "js" };
          });
        }
      }
    ]
  });

  const code = result.outputFiles[0].text;
  const mod = (await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  )) as { ChatAgent: ChatAgentCtor };
  return mod.ChatAgent;
}

const sampleQuestions: Question[] = [
  {
    id: "q1",
    text: "How does the old repo persist state?",
    relatedFiles: ["src/old.ts"],
    difficulty: "architecture"
  }
];

const sampleRepoMap: RepoMap = {
  owner: "old-org",
  repo: "old-repo",
  stack: ["TypeScript"],
  entryPoints: ["src/old.ts"],
  fileSummaries: { "src/old.ts": "Old repository entrypoint." }
};

interface TestAgentOptions {
  deleteImpl?: (keys: string | string[]) => Promise<void>;
  runImpl?: () => Promise<unknown>;
  lastIngestAt?: number;
  ingestCount?: number;
}

function createTestAgent(
  ChatAgent: ChatAgentCtor,
  opts: TestAgentOptions = {}
) {
  const initialIngestCount = opts.ingestCount ?? 2;
  const initialLastIngestAt = opts.lastIngestAt ?? 1_000;
  const storageMap = new Map<string, unknown>([
    ["state", "interviewing"],
    ["questions", sampleQuestions],
    ["currentQuestionIndex", 0],
    [
      "answers",
      [
        {
          questionId: "q0",
          userText: "prior answer",
          evaluation: "good",
          passed: true
        }
      ]
    ],
    ["repoMap", sampleRepoMap],
    ["ingestCount", initialIngestCount],
    ["lastIngestAt", initialLastIngestAt]
  ]);
  const broadcasts: Array<Record<string, unknown>> = [];
  const waitUntilPromises: Promise<unknown>[] = [];

  const agent = Object.create(ChatAgent.prototype) as {
    _superResetCalled?: number;
    messages: Array<{
      role: string;
      parts: Array<{ type: string; text: string }>;
    }>;
    ctx: {
      storage: {
        get: (key: string) => Promise<unknown>;
        put: (key: string, value: unknown) => Promise<void>;
        delete: (key: string | string[]) => Promise<void>;
      };
      waitUntil: (promise: Promise<unknown>) => void;
    };
    env: { AI: { run: () => Promise<unknown> } };
    broadcast: (message: string) => void;
    resetTurnState: () => void;
    onChatMessage: (onFinish: unknown, options?: unknown) => Promise<Response>;
  };

  agent.messages = [];
  agent.ctx = {
    storage: {
      get: async (key: string) => storageMap.get(key),
      put: async (key: string, value: unknown) => {
        storageMap.set(key, value);
      },
      delete: async (keys: string | string[]) => {
        if (opts.deleteImpl) {
          await opts.deleteImpl(keys);
          return;
        }
        if (Array.isArray(keys)) {
          for (const k of keys) storageMap.delete(k);
        } else {
          storageMap.delete(keys);
        }
      }
    },
    waitUntil: (p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    }
  };
  agent.env = {
    AI: {
      run:
        opts.runImpl ??
        (async () => ({
          response: { passed: false, feedback: "Graded against old repo." }
        }))
    }
  };
  agent.broadcast = (message: string) => {
    broadcasts.push(JSON.parse(message) as Record<string, unknown>);
  };

  return {
    agent,
    storageMap,
    broadcasts,
    waitUntilPromises,
    initialIngestCount,
    initialLastIngestAt
  };
}

describe("ChatAgent Clear (resetTurnState) interview reset", () => {
  it("clears interview storage keys, preserves rate-limit keys, and broadcasts clear-status", async () => {
    const ChatAgent = await loadChatAgent();
    const {
      agent,
      storageMap,
      broadcasts,
      waitUntilPromises,
      initialIngestCount,
      initialLastIngestAt
    } = createTestAgent(ChatAgent);

    agent.resetTurnState();
    await Promise.all(waitUntilPromises);

    assert.equal(
      agent._superResetCalled,
      1,
      "Must call super.resetTurnState()"
    );
    assert.equal(storageMap.get("state"), "idle");
    assert.equal(storageMap.has("repoMap"), false);
    assert.equal(storageMap.has("questions"), false);
    assert.equal(storageMap.has("currentQuestionIndex"), false);
    assert.equal(storageMap.has("answers"), false);
    assert.equal(
      storageMap.get("ingestCount"),
      initialIngestCount,
      "Must preserve ingestCount rate-limit counter"
    );
    assert.equal(
      storageMap.get("lastIngestAt"),
      initialLastIngestAt,
      "Must preserve lastIngestAt cooldown timestamp"
    );
    assert.deepEqual(
      broadcasts.map((b) => b.type),
      ["clear-status"]
    );
  });

  it("awaits in-flight resetTurnState and enters ingestion when a GitHub URL is sent immediately after Clear", async () => {
    const ChatAgent = await loadChatAgent();
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });

    const { agent, storageMap, broadcasts } = createTestAgent(ChatAgent, {
      deleteImpl: async (keys) => {
        await deleteGate;
        if (Array.isArray(keys)) {
          for (const k of keys) storageMap.delete(k);
        } else {
          storageMap.delete(keys);
        }
      },
      runImpl: async () => {
        // Distinguish repoMap vs questions calls by returning appropriate shapes
        aiCallCount++;
        if (aiCallCount === 1) {
          return {
            response: {
              owner: "acme",
              repo: "new-repo",
              stack: ["TypeScript"],
              entryPoints: ["index.ts"],
              fileSummaries: { "index.ts": "New repo entry." }
            }
          };
        }
        return {
          response: {
            questions: [
              {
                id: "new-q1",
                text: "How does new-repo initialize?",
                relatedFiles: ["index.ts"],
                difficulty: "architecture"
              }
            ]
          }
        };
      }
    });

    let aiCallCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/git/trees/HEAD")) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [{ path: "index.ts", type: "blob", sha: "abc", size: 42 }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("export const main = () => 42;", { status: 200 });
    }) as typeof fetch;

    try {
      agent.resetTurnState();
      agent.messages = [
        {
          role: "user",
          parts: [{ type: "text", text: "https://github.com/acme/new-repo" }]
        }
      ];

      // Start onChatMessage BEFORE storage delete finishes
      const responsePromise = agent.onChatMessage(() => {});
      releaseDelete();

      const response = await responsePromise;
      const body = await response.text();

      const statusMessages = broadcasts
        .filter((b) => b.type === "status")
        .map((b) => b.status);
      assert.equal(
        statusMessages[0],
        "Fetching repository...",
        "Must enter repository ingestion instead of answer grading"
      );
      assert.equal(
        statusMessages.includes("Evaluating your answer..."),
        false,
        "Must not grade the new GitHub URL against the old interview"
      );
      assert.ok(
        body.includes("How does new-repo initialize?"),
        "Must return the new repository's first interview question"
      );
      assert.equal(storageMap.get("state"), "interviewing");
      assert.equal((storageMap.get("repoMap") as RepoMap)?.repo, "new-repo");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("logs storage reset failure without wedging future onChatMessage or back-to-back Clear calls", async () => {
    const ChatAgent = await loadChatAgent();
    let shouldFail = true;
    const { agent, storageMap, waitUntilPromises } = createTestAgent(
      ChatAgent,
      {
        deleteImpl: async (keys) => {
          if (shouldFail) {
            throw new Error("Transient DO storage failure");
          }
          if (Array.isArray(keys)) {
            for (const k of keys) storageMap.delete(k);
          } else {
            storageMap.delete(keys);
          }
        }
      }
    );

    const loggedErrors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };

    try {
      // First Clear fails
      agent.resetTurnState();
      // Back-to-back Clear succeeds
      shouldFail = false;
      agent.resetTurnState();

      // Neither waitUntil promise should reject
      await Promise.all(waitUntilPromises);

      assert.equal(
        loggedErrors.length > 0,
        true,
        "Must log storage reset failure via console.error"
      );
      assert.equal(storageMap.get("state"), "idle");
      assert.equal(storageMap.has("repoMap"), false);

      // Subsequent onChatMessage is not wedged by the earlier failed reset
      agent.messages = [
        {
          role: "user",
          parts: [{ type: "text", text: "https://github.com/acme/next-repo" }]
        }
      ];
      // Trigger cooldown response cleanly to verify onChatMessage proceeds without throwing
      storageMap.set("lastIngestAt", Date.now());
      const res = await agent.onChatMessage(() => {});
      const body = await res.text();
      assert.match(
        body,
        /Please wait \d+s before analyzing another repository\./
      );
    } finally {
      console.error = origError;
    }
  });
});
