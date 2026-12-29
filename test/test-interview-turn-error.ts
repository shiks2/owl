import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import type { Question, RepoMap } from "../src/types.ts";

type ChatAgentCtor = {
  prototype: {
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
              return { contents: "export class AIChatAgent {}", loader: "js" };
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
    text: "How is interview state persisted across requests?",
    relatedFiles: ["src/server.ts"],
    difficulty: "architecture"
  },
  {
    id: "q2",
    text: "How are GitHub repository files prioritized?",
    relatedFiles: ["src/utils/github.ts"],
    difficulty: "implementation"
  }
];

const sampleRepoMap: RepoMap = {
  owner: "acme",
  repo: "owl",
  stack: ["Cloudflare Workers", "Durable Objects", "TypeScript"],
  entryPoints: ["src/server.ts"],
  fileSummaries: {
    "src/server.ts": "ChatAgent Durable Object managing interview state."
  }
};

function createTestAgent(
  ChatAgent: ChatAgentCtor,
  runImpl: () => Promise<unknown>
) {
  const storageMap = new Map<string, unknown>([
    ["state", "interviewing"],
    ["questions", sampleQuestions],
    ["currentQuestionIndex", 0],
    ["answers", []],
    ["repoMap", sampleRepoMap]
  ]);
  const broadcasts: Array<Record<string, unknown>> = [];

  const agent = Object.create(ChatAgent.prototype) as {
    messages: Array<{
      role: string;
      parts: Array<{ type: string; text: string }>;
    }>;
    ctx: {
      storage: {
        get: (key: string) => Promise<unknown>;
        put: (key: string, value: unknown) => Promise<void>;
      };
    };
    env: { AI: { run: () => Promise<unknown> } };
    broadcast: (message: string) => void;
    onChatMessage: (onFinish: unknown, options?: unknown) => Promise<Response>;
  };

  agent.messages = [
    {
      role: "user",
      parts: [{ type: "text", text: "It uses Durable Object storage." }]
    }
  ];
  agent.ctx = {
    storage: {
      get: async (key: string) => storageMap.get(key),
      put: async (key: string, value: unknown) => {
        storageMap.set(key, value);
      }
    }
  };
  agent.env = { AI: { run: runImpl } };
  agent.broadcast = (message: string) => {
    broadcasts.push(JSON.parse(message) as Record<string, unknown>);
  };

  return { agent, storageMap, broadcasts };
}

describe("ChatAgent interview turn grader error handling", () => {
  it("clears loading status, preserves interview state, and returns a generic retry message when Workers AI throws", async () => {
    const ChatAgent = await loadChatAgent();
    const rawError = "Workers AI 503 unavailable: internal upstream timeout";
    const { agent, storageMap, broadcasts } = createTestAgent(
      ChatAgent,
      async () => {
        throw new Error(rawError);
      }
    );

    const loggedErrors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };

    try {
      const response = await agent.onChatMessage(() => {});
      assert.ok(response instanceof Response, "Expected a Response object");
      const body = await response.text();

      assert.deepEqual(
        broadcasts.map((b) => b.type),
        ["status", "clear-status"],
        "Must broadcast clear-status after status on failure"
      );
      assert.match(body, /try again|try submitting your answer again/i);
      assert.equal(
        body.includes(rawError),
        false,
        "Must not expose raw internal error details to the UI"
      );
      assert.equal(
        loggedErrors.length > 0,
        true,
        "Must log the underlying error server-side via console.error"
      );
      assert.equal(storageMap.get("state"), "interviewing");
      assert.equal(storageMap.get("currentQuestionIndex"), 0);
      assert.deepEqual(storageMap.get("answers"), []);
    } finally {
      console.error = origError;
    }
  });

  it("clears loading status, preserves interview state, and returns a generic retry message on malformed grader output", async () => {
    const ChatAgent = await loadChatAgent();
    const { agent, storageMap, broadcasts } = createTestAgent(
      ChatAgent,
      async () => ({
        response: { passed: "yes", feedback: "ok" }
      })
    );

    const loggedErrors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };

    try {
      const response = await agent.onChatMessage(() => {});
      assert.ok(response instanceof Response, "Expected a Response object");
      const body = await response.text();

      assert.deepEqual(
        broadcasts.map((b) => b.type),
        ["status", "clear-status"],
        "Must broadcast clear-status after status on malformed output"
      );
      assert.match(body, /try again|try submitting your answer again/i);
      assert.equal(
        body.includes("passed must be a boolean"),
        false,
        "Must not expose raw validation error details to the UI"
      );
      assert.equal(
        loggedErrors.length > 0,
        true,
        "Must log the malformed grader error server-side via console.error"
      );
      assert.equal(storageMap.get("state"), "interviewing");
      assert.equal(storageMap.get("currentQuestionIndex"), 0);
      assert.deepEqual(storageMap.get("answers"), []);
    } finally {
      console.error = origError;
    }
  });

  it("still clears status and advances to the next question on valid grader output", async () => {
    const ChatAgent = await loadChatAgent();
    const { agent, storageMap, broadcasts } = createTestAgent(
      ChatAgent,
      async () => ({
        response: {
          passed: true,
          feedback: "Accurate description of Durable Object storage."
        }
      })
    );

    const response = await agent.onChatMessage(() => {});
    assert.ok(response instanceof Response, "Expected a Response object");
    const body = await response.text();

    assert.deepEqual(
      broadcasts.map((b) => b.type),
      ["status", "clear-status"]
    );
    assert.ok(body.includes("Accurate description of Durable Object storage."));
    assert.ok(body.includes("How are GitHub repository files prioritized?"));
    assert.equal(storageMap.get("state"), "interviewing");
    assert.equal(storageMap.get("currentQuestionIndex"), 1);
    assert.equal((storageMap.get("answers") as unknown[]).length, 1);
  });
});
