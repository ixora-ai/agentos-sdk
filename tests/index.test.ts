import { expect, it } from "vitest";
import { version as packageVersion } from "../package.json";
import * as sdk from "../src/index";

// The runtime names a user can import. A name that leaves this list is a
// breaking change; one that joins it is public from then on.
it("exports the public API", () => {
  expect(Object.keys(sdk).sort()).toEqual([
    "APIError",
    "AgentEventType",
    "AgentOSClient",
    "AgentStream",
    "AgentsResource",
    "ApprovalsResource",
    "AuthResource",
    "AuthenticationError",
    "BadRequestError",
    "ComponentsResource",
    "ConflictError",
    "DatabaseResource",
    "EvalsResource",
    "InternalServerError",
    "KnowledgeResource",
    "LearningsResource",
    "MemoriesResource",
    "MetricsResource",
    "MigrationFailedError",
    "ModelsResource",
    "NotFoundError",
    "RateLimitError",
    "RegistryResource",
    "RemoteServerUnavailableError",
    "RunEventType",
    "RunStatus",
    "SchedulesResource",
    "SessionsResource",
    "TeamEventType",
    "TeamsResource",
    "TracesResource",
    "UnprocessableEntityError",
    "VERSION",
    "WorkflowEventType",
    "WorkflowsResource",
    "normalizeFileInput",
  ]);
});

// VERSION once drifted from package.json for three releases.
it("reports the package's version", () => {
  expect(sdk.VERSION).toBe(packageVersion);
});
