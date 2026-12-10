/**
 * Polls Meshy and Tencent for the requested mesh export.
 *
 * @module
 */

import { createHash, createHmac } from "node:crypto";
import {
  type MeshGenerationConnection,
  MESHY_TASK_ENDPOINT,
  TENCENT_HUNYUAN_ENDPOINT,
  TENCENT_HUNYUAN_REGIONS,
} from "../../core/generation_config.ts";

import {
  asGenerationRecord,
  fetchGeneration,
  MAX_TASK_BYTES,
  readGenerationJson,
  sendGenerationRequest,
} from "./generation_http.ts";

function waitForMesh(signal: AbortSignal, delay: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function meshyResult(
  connection: Extract<MeshGenerationConnection, { protocol?: "meshy" }>,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Response> {
  let response = await sendGenerationRequest(
    new URL(MESHY_TASK_ENDPOINT),
    signal,
    current,
    connection.apiKey,
    {
      ai_model: connection.model,
      prompt,
      should_texture: false,
      target_formats: ["glb"],
    },
  );
  let task = asGenerationRecord(
    await readGenerationJson(response, MAX_TASK_BYTES),
  );
  const id = task?.id;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  ) throw new Error("Meshy did not return a valid task ID.");
  const statusEndpoint = new URL(`https://api.meshy.ai/openapi/v2/tasks/${id}`);
  while (task?.status === "PENDING" || task?.status === "IN_PROGRESS") {
    const hint = Number(response.headers.get("Retry-After"));
    const delay = Number.isFinite(hint) && hint > 0
      ? Math.min(Math.max(hint, 1), 30) * 1000
      : 5_000;
    await waitForMesh(signal, delay);
    response = await sendGenerationRequest(
      statusEndpoint,
      signal,
      current,
      connection.apiKey,
    );
    task = asGenerationRecord(
      await readGenerationJson(response, MAX_TASK_BYTES),
    );
    if (task?.id !== id) throw new Error("Meshy returned a different task.");
  }
  if (task?.status !== "SUCCEEDED") throw new Error("Meshy generation failed.");
  const url = asGenerationRecord(asGenerationRecord(task.output)?.model_urls)
    ?.glb;
  const asset = typeof url === "string" && url.length <= 8192
    ? URL.parse(url)
    : null;
  if (
    !asset || asset.origin !== "https://assets.meshy.ai" ||
    asset.username || asset.password || asset.hash
  ) throw new Error("Meshy did not return a valid GLB download.");
  return await sendGenerationRequest(asset, signal, current);
}

type TencentMeshConnection = Extract<
  MeshGenerationConnection,
  { protocol: "tencent-hunyuan" }
>;

async function tencentRequest(
  connection: TencentMeshConnection,
  action: "SubmitHunyuanTo3DProJob" | "QueryHunyuanTo3DProJob",
  payload: Record<string, string>,
  signal: AbortSignal,
  current: () => boolean,
) {
  const endpoint = new URL(TENCENT_HUNYUAN_ENDPOINT);
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const signedHeaders = "content-type;host";
  const scope = `${date}/hunyuan/tc3_request`;
  const algorithm = "TC3-HMAC-SHA256";
  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const canonical = [
    "POST",
    "/",
    "",
    `content-type:${contentType}`,
    `host:${endpoint.host}`,
    "",
    signedHeaders,
    sha256(body),
  ].join("\n");
  const stringToSign = [algorithm, timestamp, scope, sha256(canonical)].join(
    "\n",
  );
  const dateKey = createHmac("sha256", `TC3${connection.secretKey}`).update(
    date,
  ).digest();
  const serviceKey = createHmac("sha256", dateKey).update("hunyuan").digest();
  const signingKey = createHmac("sha256", serviceKey).update("tc3_request")
    .digest();
  const signature = createHmac("sha256", signingKey).update(stringToSign)
    .digest("hex");
  const response = await fetchGeneration(endpoint, current, {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      "X-TC-Action": action,
      "X-TC-Region": connection.region ?? TENCENT_HUNYUAN_REGIONS[0].id,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Version": "2023-09-01",
      Authorization:
        `${algorithm} Credential=${connection.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body,
    signal,
  });
  const result = asGenerationRecord(
    asGenerationRecord(await readGenerationJson(response, MAX_TASK_BYTES))
      ?.Response,
  );
  if (!result) throw new Error("Tencent returned an invalid mesh response.");
  const code = asGenerationRecord(result.Error)?.Code;
  if (result.Error !== undefined) {
    const suffix =
      typeof code === "string" && /^[A-Za-z][A-Za-z0-9.]{0,80}$/.test(code)
        ? ` (${code})`
        : "";
    throw new Error(`Tencent rejected the mesh request${suffix}.`);
  }
  return result;
}

export async function tencentMeshResult(
  connection: TencentMeshConnection,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Response> {
  const submitted = await tencentRequest(
    connection,
    "SubmitHunyuanTo3DProJob",
    {
      Model: connection.model,
      Prompt: prompt,
      GenerateType: "Geometry",
    },
    signal,
    current,
  );
  const jobId = submitted.JobId;
  if (typeof jobId !== "string" || !/^\d{1,32}$/.test(jobId)) {
    throw new Error("Tencent did not return a valid mesh job ID.");
  }
  while (true) {
    const result = await tencentRequest(
      connection,
      "QueryHunyuanTo3DProJob",
      {
        JobId: jobId,
      },
      signal,
      current,
    );
    if (result.Status === "DONE") {
      const file = Array.isArray(result.ResultFile3Ds)
        ? result.ResultFile3Ds.map(asGenerationRecord).find((entry) =>
          entry?.Type === "GLB"
        )
        : undefined;
      const asset = typeof file?.Url === "string" && file.Url.length <= 8192
        ? URL.parse(file.Url)
        : null;
      if (
        asset?.protocol !== "https:" || asset.port || asset.username ||
        asset.password || asset.hash ||
        !/^(?:[a-z0-9-]+\.)?cos\.[a-z0-9-]+\.(?:tencentcos\.(?:cn|com)|myqcloud\.com)$/
          .test(asset.hostname)
      ) throw new Error("Tencent did not return a valid GLB download.");
      return await sendGenerationRequest(asset, signal, current);
    }
    if (result.Status !== "WAIT" && result.Status !== "RUN") {
      throw new Error("Tencent mesh generation failed.");
    }
    await waitForMesh(signal, 5_000);
  }
}
