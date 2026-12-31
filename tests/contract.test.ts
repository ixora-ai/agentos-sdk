import {
  type IncomingMessage,
  type Server,
  createServer,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import openapi from "../openapi.json";
import { AgentOSClient } from "../src/client";

// Every resource method, sent over real HTTP and held to openapi.json: the
// route exists, each query parameter and body field is one the route declares,
// and every required one is there. The other resource tests replace
// `client.request`, so they cannot see a wrong route, a wrong field name or a
// body encoded twice.

type Json = Record<string, unknown>;
interface Sent {
  method: string;
  path: string;
  query: string[];
  contentType: string;
  body: Buffer;
}

let server: Server;
let client: AgentOSClient;
let sent: Sent[] = [];

async function read(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://sdk.test");
    sent.push({
      method: (req.method ?? "").toLowerCase(),
      path: url.pathname,
      query: [...url.searchParams.keys()],
      contentType: req.headers["content-type"] ?? "",
      body: await read(req),
    });
    if (req.headers.accept === "text/event-stream") {
      res.setHeader("content-type", "text/event-stream");
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  client = new AgentOSClient({
    baseUrl: `http://127.0.0.1:${port}`,
    maxRetries: 0,
  });
});

afterAll(() => new Promise((done) => server.close(done)));

const paths = openapi.paths as unknown as Record<string, Record<string, Json>>;

/** The declared route for a request, literal segments before parameters. */
function route(method: string, path: string): Json | undefined {
  const parts = path.split("/");
  return Object.keys(paths)
    .filter((template) => {
      const want = template.split("/");
      return (
        paths[template]?.[method] !== undefined &&
        want.length === parts.length &&
        want.every((w, i) => w.startsWith("{") || w === parts[i])
      );
    })
    .sort((a, b) => a.split("{").length - b.split("{").length)
    .map((template) => paths[template]?.[method])[0];
}

/** `schema` with `$ref` followed, and the non-null side of a nullable. */
function resolve(schema: Json): Json {
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.split("/").pop() as string;
    return resolve(
      (openapi.components.schemas as unknown as Record<string, Json>)[
        name
      ] as Json,
    );
  }
  const options = schema.anyOf as Json[] | undefined;
  const real = options?.filter((option) => option.type !== "null");
  return real?.length === 1 ? resolve(real[0] as Json) : schema;
}

async function bodyFields(request: Sent): Promise<string[]> {
  if (request.contentType.startsWith("multipart/form-data")) {
    const form = await new Response(new Uint8Array(request.body), {
      headers: { "content-type": request.contentType },
    }).formData();
    return [...form.keys()];
  }
  const body: unknown = JSON.parse(request.body.toString("utf8"));
  // A string here is a body that was encoded twice.
  expect(typeof body).toBe("object");
  return Object.keys(body as Json);
}

async function expectDeclared(request: Sent): Promise<void> {
  const operation = route(request.method, request.path);
  expect(operation, `${request.method} ${request.path}`).toBeDefined();

  const query = ((operation?.parameters ?? []) as Json[]).filter(
    (parameter) => parameter.in === "query",
  );
  expect(query.map((parameter) => parameter.name)).toEqual(
    expect.arrayContaining(request.query),
  );
  expect(request.query).toEqual(
    expect.arrayContaining(
      query.filter((p) => p.required).map((parameter) => parameter.name),
    ),
  );

  const declared = operation?.requestBody as Json | undefined;
  if (request.body.length === 0) {
    expect(declared?.required ?? false).toBe(false);
    return;
  }
  const content = (declared?.content ?? {}) as Record<string, { schema: Json }>;
  const type = request.contentType.split(";")[0] as string;
  // FastAPI reads a form route's fields from multipart and urlencoded alike.
  const media =
    content[type] ??
    (type === "multipart/form-data"
      ? content["application/x-www-form-urlencoded"]
      : undefined);
  expect(media, `${request.method} ${request.path} takes ${type}`).toBeDefined();

  const schema = resolve(media?.schema as Json);
  const fields = await bodyFields(request);
  expect(fields).toEqual(
    expect.arrayContaining((schema.required ?? []) as string[]),
  );
  if (schema.properties && schema.additionalProperties !== true) {
    expect(Object.keys(schema.properties)).toEqual(
      expect.arrayContaining(fields),
    );
  }
}

const file = Buffer.from("file");
// Without images, audio and videos: agno's run routes declare only `files`
// (and the workflow route none), so those three options do not match the API.
const run = { message: "hi", sessionId: "s", userId: "u" };
const connection = {
  name: "n",
  host: "h",
  port: 8076,
  user: "u",
  password: "p",
};
const table = { dbId: "db", table: "t" };
const page = { limit: 5, page: 2 };
const sorted = { ...page, sortBy: "created_at", sortOrder: "asc" as const };

// One call per method, with every option set.
const CALLS: Record<string, (c: AgentOSClient) => Promise<unknown>> = {
  getConfig: (c) => c.getConfig(),
  health: (c) => c.health(),
  info: (c) => c.info(),
  "agents.list": (c) => c.agents.list(),
  "agents.get": (c) => c.agents.get("a"),
  "agents.run": (c) => c.agents.run("a", { ...run, files: [file] }),
  "agents.runStream": (c) => 
    c.agents.runStream("a", { ...run, files: [file] }),
  "agents.continue": (c) =>
    c.agents.continue("a", "r", {
      tools: "[]",
      sessionId: "s",
      userId: "u",
      stream: false,
    }),
  "agents.cancel": (c) => c.agents.cancel("a", "r"),
  "agents.listRuns": (c) => c.agents.listRuns("a", "s", { status: "PAUSED" }),
  "agents.getRun": (c) => c.agents.getRun("a", "r", "s"),
  "approvals.list": (c) =>
    c.approvals.list({
      status: "pending",
      sourceType: "agent",
      approvalType: "required",
      pauseType: "confirmation",
      agentId: "a",
      teamId: "t",
      workflowId: "w",
      userId: "u",
      scheduleId: "s",
      runId: "r",
      ...page,
    }),
  "approvals.count": (c) => c.approvals.count({ userId: "u" }),
  "approvals.get": (c) => c.approvals.get("p"),
  "approvals.delete": (c) => c.approvals.delete("p"),
  "approvals.resolve": (c) =>
    c.approvals.resolve("p", {
      status: "approved",
      resolvedBy: "u",
      resolutionData: { note: "ok" },
    }),
  "approvals.getStatus": (c) => c.approvals.getStatus("p"),
  "auth.me": (c) => c.auth.me(),
  "auth.keys.list": (c) => c.auth.keys.list(),
  "auth.keys.create": (c) =>
    c.auth.keys.create({
      name: "n",
      scopes: ["agents:read"],
      expiresAt: "2027-01-01T00:00:00Z",
    }),
  "auth.keys.get": (c) => c.auth.keys.get("k"),
  "auth.keys.revoke": (c) => c.auth.keys.revoke("k"),
  "auth.keys.rotate": (c) => c.auth.keys.rotate("k"),
  "auth.connections.list": (c) => c.auth.connections.list(),
  "auth.connections.listAll": (c) => c.auth.connections.listAll(),
  "auth.connections.create": (c) =>
    c.auth.connections.create({ ...connection, isDefault: true }),
  "auth.connections.get": (c) => c.auth.connections.get("c"),
  "auth.connections.update": (c) => c.auth.connections.update("c", connection),
  "auth.connections.delete": (c) => c.auth.connections.delete("c"),
  "auth.connections.setDefault": (c) => c.auth.connections.setDefault("c"),
  "auth.connections.test": (c) => c.auth.connections.test("c"),
  "components.list": (c) =>
    c.components.list({ componentType: "agent", includeDeleted: true, ...page }),
  "components.create": (c) =>
    c.components.create({
      name: "n",
      componentType: "agent",
      componentId: "c",
      description: "d",
      metadata: { a: 1 },
      config: { a: 1 },
      label: "l",
      stage: "draft",
      notes: "n",
      setCurrent: true,
    }),
  "components.get": (c) => c.components.get("c", { includeDeleted: true }),
  "components.update": (c) =>
    c.components.update("c", {
      name: "n",
      componentType: "agent",
      description: "d",
      metadata: { a: 1 },
    }),
  "components.delete": (c) => c.components.delete("c"),
  "components.restore": (c) => c.components.restore("c"),
  "components.listConfigs": (c) => c.components.listConfigs("c"),
  "components.createConfig": (c) =>
    c.components.createConfig("c", {
      config: { a: 1 },
      version: 2,
      label: "l",
      stage: "draft",
      notes: "n",
      links: [{ a: 1 }],
      setCurrent: true,
    }),
  "components.getCurrentConfig": (c) => c.components.getCurrentConfig("c"),
  "components.getConfigVersion": (c) => c.components.getConfigVersion("c", 1),
  "components.updateDraftConfig": (c) =>
    c.components.updateDraftConfig("c", 1, {
      config: { a: 1 },
      label: "l",
      stage: "draft",
      notes: "n",
      links: [{ a: 1 }],
    }),
  "components.deleteConfigVersion": (c) =>
    c.components.deleteConfigVersion("c", 1),
  "components.setCurrentConfig": (c) => c.components.setCurrentConfig("c", 1),
  "database.migrate": (c) => c.database.migrate("db", { targetVersion: "3" }),
  "database.migrateAll": (c) => c.database.migrateAll({ targetVersion: "3" }),
  "evals.list": (c) =>
    c.evals.list({
      agentId: "a",
      teamId: "t",
      workflowId: "w",
      modelId: "m",
      evalTypes: "accuracy",
      ...sorted,
      ...table,
    }),
  "evals.create": (c) =>
    c.evals.create({
      agentId: "a",
      modelId: "m",
      modelProvider: "p",
      evalType: "accuracy",
      input: "i",
      expectedOutput: "o",
      criteria: "c",
      scoringStrategy: "numeric",
      threshold: 7,
      warmupRuns: 0,
      expectedToolCalls: ["t"],
      ...table,
    }),
  "evals.get": (c) => c.evals.get("e", { dbId: "db" }),
  "evals.update": (c) => c.evals.update("e", { name: "n" }),
  "evals.delete": (c) => c.evals.delete({ ids: ["e"], ...table }),
  "knowledge.getConfig": (c) =>
    c.knowledge.getConfig({ dbId: "db", knowledgeId: "k" }),
  "knowledge.list": (c) =>
    c.knowledge.list({ ...sorted, dbId: "db", knowledgeId: "k" }),
  "knowledge.upload": (c) =>
    c.knowledge.upload({
      file,
      name: "n",
      description: "d",
      metadata: { a: 1 },
      readerId: "r",
      chunker: "c",
      chunkSize: 100,
      chunkOverlap: 10,
      dbId: "db",
      knowledgeId: "k",
    }),
  "knowledge.get": (c) =>
    c.knowledge.get("c", { dbId: "db", knowledgeId: "k" }),
  "knowledge.getStatus": (c) =>
    c.knowledge.getStatus("c", { dbId: "db", knowledgeId: "k" }),
  "knowledge.update": (c) =>
    c.knowledge.update("c", {
      name: "n",
      description: "d",
      metadata: { a: 1 },
      readerId: "r",
      dbId: "db",
    }),
  "knowledge.delete": (c) =>
    c.knowledge.delete("c", { dbId: "db", knowledgeId: "k" }),
  "knowledge.deleteAll": (c) =>
    c.knowledge.deleteAll({ dbId: "db", knowledgeId: "k" }),
  "knowledge.search": (c) =>
    c.knowledge.search("q", {
      dbId: "db",
      knowledgeId: "k",
      vectorDbIds: ["v"],
      searchType: "hybrid",
      maxResults: 3,
      filters: { a: 1 },
      ...page,
    }),
  "knowledge.uploadRemote": (c) =>
    c.knowledge.uploadRemote({
      configId: "c",
      path: "p",
      name: "n",
      description: "d",
      metadata: { a: 1 },
      readerId: "r",
      chunker: "c",
      chunkSize: 100,
      chunkOverlap: 10,
      dbId: "db",
      knowledgeId: "k",
    }),
  "knowledge.listSources": (c) => c.knowledge.listSources("k", { dbId: "db" }),
  "knowledge.listSourceFiles": (c) =>
    c.knowledge.listSourceFiles("k", "s", {
      prefix: "p",
      delimiter: "/",
      dbId: "db",
      ...page,
    }),
  "learnings.list": (c) =>
    c.learnings.list({
      learningType: "user_memory",
      userId: "u",
      agentId: "a",
      teamId: "t",
      sessionId: "s",
      namespace: "n",
      entityId: "e",
      entityType: "x",
      ...sorted,
      ...table,
    }),
  "learnings.get": (c) => c.learnings.get("l", table),
  "learnings.create": (c) =>
    c.learnings.create({
      learningType: "user_memory",
      content: { a: 1 },
      namespace: "n",
      userId: "u",
      agentId: "a",
      teamId: "t",
      sessionId: "s",
      entityId: "e",
      entityType: "x",
      metadata: { a: 1 },
      ...table,
    }),
  "learnings.update": (c) =>
    c.learnings.update("l", {
      content: { a: 1 },
      metadata: { a: 1 },
      ...table,
    }),
  "learnings.delete": (c) => c.learnings.delete("l", table),
  "learnings.listUsers": (c) =>
    c.learnings.listUsers({
      learningType: "user_memory",
      userId: "u",
      ...sorted,
      ...table,
    }),
  "learnings.deleteUser": (c) =>
    c.learnings.deleteUser("u", { learningType: "user_memory", ...table }),
  "memories.list": (c) =>
    c.memories.list({
      userId: "u",
      teamId: "t",
      agentId: "a",
      searchContent: "q",
      topics: ["x"],
      ...sorted,
      ...table,
    }),
  "memories.get": (c) => c.memories.get("m", table),
  "memories.create": (c) =>
    c.memories.create({ memory: "m", userId: "u", topics: ["x"], ...table }),
  "memories.update": (c) =>
    c.memories.update("m", { memory: "m", topics: ["x"], ...table }),
  "memories.delete": (c) => c.memories.delete("m", table),
  "memories.deleteAll": (c) =>
    c.memories.deleteAll({ memoryIds: ["m"], userId: "u", ...table }),
  "memories.getTopics": (c) => c.memories.getTopics({ userId: "u", ...table }),
  "memories.getStats": (c) =>
    c.memories.getStats({ userId: "u", ...page, ...table }),
  "memories.optimize": (c) =>
    c.memories.optimize({ userId: "u", model: "m", apply: false, ...table }),
  "metrics.get": (c) =>
    c.metrics.get({
      startingDate: "2026-01-01",
      endingDate: "2026-01-02",
      userId: "u",
      dbId: "db",
    }),
  "metrics.refresh": (c) =>
    c.metrics.refresh({ dbId: "db", background: true }),
  "metrics.refreshStatus": (c) => c.metrics.refreshStatus({ dbId: "db" }),
  "models.list": (c) => c.models.list(),
  "registry.list": (c) =>
    c.registry.list({ resourceType: "tool", name: "n", ...page }),
  "schedules.list": (c) => c.schedules.list({ enabled: true, ...page }),
  "schedules.create": (c) =>
    c.schedules.create({
      name: "n",
      cronExpr: "0 0 * * *",
      endpoint: "/agents/a/runs",
      method: "POST",
      description: "d",
      payload: { a: 1 },
      timezone: "UTC",
      timeoutSeconds: 60,
      maxRetries: 1,
      retryDelaySeconds: 1,
    }),
  "schedules.get": (c) => c.schedules.get("s"),
  "schedules.update": (c) =>
    c.schedules.update("s", {
      name: "n",
      cronExpr: "0 0 * * *",
      endpoint: "/agents/a/runs",
      method: "POST",
      description: "d",
      payload: { a: 1 },
      timezone: "UTC",
      timeoutSeconds: 60,
      maxRetries: 1,
      retryDelaySeconds: 1,
    }),
  "schedules.delete": (c) => c.schedules.delete("s"),
  "schedules.enable": (c) => c.schedules.enable("s"),
  "schedules.disable": (c) => c.schedules.disable("s"),
  "schedules.listRuns": (c) => c.schedules.listRuns("s"),
  "schedules.getRun": (c) => c.schedules.getRun("s", "r"),
  "schedules.trigger": (c) => c.schedules.trigger("s"),
  "sessions.list": (c) =>
    c.sessions.list({
      type: "agent",
      componentId: "a",
      userId: "u",
      name: "n",
      dbId: "db",
      ...sorted,
    }),
  "sessions.get": (c) => c.sessions.get("s", { dbId: "db" }),
  "sessions.create": (c) =>
    c.sessions.create({
      type: "agent",
      componentId: "a",
      name: "n",
      userId: "u",
      dbId: "db",
    }),
  "sessions.rename": (c) => c.sessions.rename("s", "n"),
  "sessions.delete": (c) => c.sessions.delete("s", { dbId: "db" }),
  "sessions.getRuns": (c) => c.sessions.getRuns("s", { dbId: "db" }),
  "sessions.update": (c) =>
    c.sessions.update("s", {
      type: "agent",
      userId: "u",
      sessionName: "n",
      sessionState: { a: 1 },
      metadata: { a: 1 },
      summary: "x",
      ...table,
    }),
  "sessions.deleteAll": (c) =>
    c.sessions.deleteAll({
      sessionIds: ["s"],
      sessionTypes: ["agent"],
      userId: "u",
      ...table,
    }),
  "sessions.getRun": (c) => c.sessions.getRun("s", "r"),
  "teams.list": (c) => c.teams.list(),
  "teams.get": (c) => c.teams.get("t"),
  "teams.run": (c) => c.teams.run("t", { ...run, files: [file] }),
  "teams.runStream": (c) => 
    c.teams.runStream("t", { ...run, files: [file] }),
  "teams.continue": (c) =>
    c.teams.continue("t", "r", {
      requirements: "[]",
      input: "go on",
      sessionId: "s",
      userId: "u",
      stream: false,
    }),
  "teams.cancel": (c) => c.teams.cancel("t", "r"),
  "teams.listRuns": (c) => c.teams.listRuns("t", "s", { status: "PAUSED" }),
  "teams.getRun": (c) => c.teams.getRun("t", "r", "s"),
  "traces.list": (c) =>
    c.traces.list({
      runId: "r",
      sessionId: "s",
      userId: "u",
      agentId: "a",
      status: "OK",
      dbId: "db",
      ...page,
    }),
  "traces.get": (c) => c.traces.get("t", { dbId: "db" }),
  "traces.getStats": (c) =>
    c.traces.getStats({
      userId: "u",
      agentId: "a",
      teamId: "t",
      workflowId: "w",
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-01-02T00:00:00Z",
      dbId: "db",
      ...page,
    }),
  "traces.search": (c) =>
    c.traces.search({ filter: { a: 1 }, groupBy: "run", dbId: "db", ...page }),
  "traces.getFilterSchema": (c) => c.traces.getFilterSchema(),
  "workflows.list": (c) => c.workflows.list(),
  "workflows.get": (c) => c.workflows.get("w"),
  "workflows.run": (c) => c.workflows.run("w", run),
  "workflows.runStream": (c) => c.workflows.runStream("w", run),
  "workflows.continue": (c) =>
    c.workflows.continue("w", "r", {
      stepRequirements: "[]",
      sessionId: "s",
      userId: "u",
      stream: false,
    }),
  "workflows.cancel": (c) => c.workflows.cancel("w", "r"),
  "workflows.getRun": (c) => c.workflows.getRun("w", "r", "s"),
};

describe("requests match the AgentOS API", () => {
  it.each(Object.entries(CALLS))("%s", async (_name, call) => {
    sent = [];
    await call(client);
    expect(sent).toHaveLength(1);
    await expectDeclared(sent[0] as Sent);
  });

  it("covers every resource method", () => {
    const methods = (name: string, value: object): string[] =>
      Object.getOwnPropertyNames(Object.getPrototypeOf(value))
        .filter((method) => method !== "constructor")
        .map((method) => `${name}.${method}`)
        .concat(...resources(value, `${name}.`));
    const resources = (owner: object, prefix = ""): string[][] =>
      Object.entries(owner)
        .filter(([, value]) => value?.constructor?.name.endsWith("Resource"))
        .map(([name, value]) => methods(prefix + name, value));

    const all = resources(client).flat();
    expect(all.length).toBeGreaterThan(80);
    expect(Object.keys(CALLS)).toEqual(expect.arrayContaining(all));
  });
});
