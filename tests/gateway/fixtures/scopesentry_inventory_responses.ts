export interface FixtureInventoryToolCall {
  readonly name?: string;
  readonly arguments?: {
    readonly id?: string;
    readonly asset_type?: string;
    readonly filter?: { readonly project?: string[]; readonly task?: string[] };
    readonly pageIndex?: number;
    readonly pageSize?: number;
  };
}
export const fixtureInventoryCredential = "synthetic-inventory-fixture";
export const fixtureProjectId = "0123456789abcdef01234567";
export const fixtureCompletedTaskId = "123456789abcdef012345678";
export const fixtureSameNameTaskId = "223456789abcdef012345678";
export const fixtureRunningTaskId = "323456789abcdef012345678";
export const fixtureRerunTaskId = "423456789abcdef012345678";
let rerunDetailReads = 0;

export function fixtureInventoryResult(
  method: string,
  params: FixtureInventoryToolCall,
  authorized: boolean,
  protocolVersion: string,
): unknown {
  if (method === "initialize") {
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "scopesentry-fixture", version: "1" },
    };
  } else if (method === "tools/list") {
    return {
      tools: ["list_assets", "list_projects_data", "list_tasks", "get_task"]
        .map((
          name,
        ) => ({
          name,
          description: "Read retained inventory metadata.",
          inputSchema: { type: "object" },
        })),
    };
  } else if (method === "tools/call") {
    const { asset_type, filter, pageIndex, pageSize } = params.arguments ?? {};
    if (params.name === "get_task") {
      const id = params.arguments?.id;
      const known = [
        fixtureCompletedTaskId,
        fixtureSameNameTaskId,
        fixtureRunningTaskId,
        fixtureRerunTaskId,
      ].includes(id ?? "");
      const task = authorized && known
        ? {
          id,
          projectId: fixtureProjectId,
          name: id === fixtureRerunTaskId
            ? "Updated retained run"
            : "Fiber verification",
          status: id === fixtureRunningTaskId ? "running" : "completed",
          completedAt: id === fixtureRerunTaskId && rerunDetailReads++ % 2 === 1
            ? "2026-01-03T03:04:05Z"
            : "2026-01-02T03:04:05Z",
          privateNote: "excluded task metadata",
        }
        : {};
      return { content: [{ type: "text", text: JSON.stringify(task) }] };
    }
    if (params.name !== "list_assets") {
      const page = !authorized || pageSize !== 50 || pageIndex !== 1 ? [] : [{
        id: params.name === "list_tasks"
          ? fixtureCompletedTaskId
          : fixtureProjectId,
        name: params.name === "list_tasks" ? "Fiber verification" : "Fiber",
        ...(params.name === "list_tasks" &&
          {
            projectId: fixtureProjectId,
            status: "completed",
            completedAt: "2026-01-02T03:04:05Z",
          }),
        extra: "private fixture field",
      }];
      const data = params.name === "list_tasks"
        ? { list: page }
        : { result: { All: page } };
      return { content: [{ type: "text", text: JSON.stringify(data) }] };
    }
    if (filter?.task?.[0] && filter.project?.[0]) {
      const records = asset_type === "vulnerability"
        ? [
          {
            url: "https://reported.safe.example/",
            vulname: "Missing session expiry",
            level: "medium",
            request: "private retained request",
            response: "private retained response",
          },
          {
            url: "https://unrelated.example/",
            vulname: "Excluded report",
            level: "high",
          },
        ]
        : asset_type === "asset"
        ? [{
          url: "https://reported.safe.example/",
          service: "untrusted service text",
          title: "untrusted website title",
          products: ["untrusted product text"],
        }]
        : [];
      const list = authorized && filter.task[0] === "Fiber verification" &&
          filter.project[0] === fixtureProjectId && pageIndex === 1
        ? records.map((r) => ({
          ...r,
          projectId: fixtureProjectId,
          taskId: fixtureCompletedTaskId,
        }))
        : [];
      return { content: [{ type: "text", text: JSON.stringify({ list }) }] };
    }
    if (
      authorized && pageSize === 100 &&
      filter?.project?.[0] === "abcdef0123456789abcdef01"
    ) {
      const list = asset_type !== "subdomain" ? [] : pageIndex === 1
        ? [
          { host: "first.safe.example", type: "A" },
          ...Array.from({ length: 99 }, () => ({ host: "unrelated.example" })),
        ]
        : pageIndex === 2
        ? [{ host: "second.safe.example", type: "A" }]
        : [];
      return { content: [{ type: "text", text: JSON.stringify({ list }) }] };
    }
    const selected = filter?.project?.[0] === "0123456789abcdef01234567" ||
      filter?.task?.[0] === "Fiber verification";
    const list = !selected || !authorized || pageSize !== 100 || pageIndex !== 1
      ? []
      : asset_type === "subdomain"
      ? [{ host: "public.safe.example", type: "A" }, {
        host: "unrelated.example",
      }]
      : asset_type === "asset"
      ? [
        {
          url: "https://api.safe.example/",
          status: 204,
          products: ["Fixture"],
        },
        { url: "https://unrelated.example/", domain: "safe.example" },
      ]
      : [
        {
          name: "Fiber client",
          icp: "fixture-registration",
          category: "Operator application",
          description: "Curated optics administration",
          privateNote: "Do not import this private connector field",
        },
        {
          name: "Reviewed second client",
          icp: "fixture-registration",
          description: "password=fixture-sensitive-value",
        },
        {
          name: "Outside client",
          icp: "unapproved-registration",
          description: "Outside optics administration",
        },
      ];
    return { content: [{ type: "text", text: JSON.stringify({ list }) }] };
  }
  return {};
}
