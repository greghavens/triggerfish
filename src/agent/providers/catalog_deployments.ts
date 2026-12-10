/**
 * Default settings and editable fields for catalog model deployments.
 *
 * @module
 */

export function catalogDefaultSettings(
  provider: string,
): Record<string, unknown> {
  switch (provider) {
    case "azure":
      return {
        resourceName: Deno.env.get("AZURE_RESOURCE_NAME") ??
          Deno.env.get("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME"),
      };
    case "cloudflare-ai-gateway":
    case "cloudflare-workers-ai":
      return {
        accountId: Deno.env.get("CLOUDFLARE_ACCOUNT_ID"),
        gatewayId: Deno.env.get("CLOUDFLARE_GATEWAY_ID"),
      };
    default:
      return {};
  }
}

export function catalogDeploymentFields(provider: string) {
  switch (provider) {
    case "amazon-bedrock":
      return [{ key: "region", label: "AWS region" }];
    case "azure":
      return [{ key: "resourceName", label: "Azure resource name" }];
    case "cloudflare-ai-gateway":
      return [
        { key: "accountId", label: "Cloudflare account ID" },
        { key: "gatewayId", label: "Cloudflare gateway ID" },
      ];
    case "cloudflare-workers-ai":
      return [{ key: "accountId", label: "Cloudflare account ID" }];
    case "google-vertex":
      return [
        { key: "project", label: "Google Cloud project" },
        { key: "location", label: "Google Cloud location" },
      ];
    case "gitlab":
      return [{ key: "instanceUrl", label: "GitLab instance URL" }];
    case "sap-ai-core":
      return [
        { key: "resourceGroup", label: "SAP AI Core resource group" },
        { key: "deploymentId", label: "SAP deployment ID" },
      ];
    case "watsonx":
      return [{ key: "projectId", label: "IBM watsonx project ID" }];
    default:
      return [];
  }
}
