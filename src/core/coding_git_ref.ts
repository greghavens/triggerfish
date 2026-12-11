/** GitHub repository and branch choices shared by Code clients and the gateway. */
const repositoryName = /^[a-z\d][a-z\d_-]{0,38}\/[a-z\d_.-]{1,100}$/i;

export function repositorySlug(value: unknown): value is string {
  return typeof value === "string" && repositoryName.test(value) &&
    !value.endsWith("/.") && !value.endsWith("/..");
}

export function codeBranchName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 &&
    value !== "HEAD" && !value.startsWith("-") && !value.endsWith(".") &&
    !value.includes("..") && !value.includes("@{") && value !== "@" &&
    !/[\s\p{Cc}\p{Cf}~^:?*\[\\]/u.test(value) &&
    value.split("/").every((part) =>
      part && !part.startsWith(".") && !part.endsWith(".lock")
    );
}

export function preferredCodeBranch(branches: ReadonlySet<string>, defaultBranch: string): string {
  if (branches.has("main")) return "main";
  return branches.has(defaultBranch) ? defaultBranch : "";
}
