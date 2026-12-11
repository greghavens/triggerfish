/** Read only authorized, bounded checkout diffs and resolve selected review context. */
import { createHash } from "node:crypto";
import {
  attachmentPath,
  readWorkspaceAttachmentWithMode,
} from "../exec/attachment_identity.ts";
import { CheckoutReferenceError } from "../core/conversation/checkout_file_references.ts";
import {
  type CodeReviewComment,
  type CodeReviewPreview,
  reviewCommentLabel,
  reviewDiffLines,
  reviewSelection,
} from "../core/conversation/code_review_comment.ts";
import type { FileContentBlock } from "../core/image/content.ts";
import { projectDiffPreview } from "./project_diff_preview.ts";
import type { ProjectPreviewChange } from "./project_diff_preview.ts";

type Git = (args: string[]) => Promise<string>;
type Authorize = (path: string) => Promise<boolean>;

const maxSourceBytes = 64 * 1024;
const maxPreviewFiles = 16;
const maxContextBytes = 24_000;

function missing(error: unknown) {
  return error && typeof error === "object" && "code" in error &&
    error.code === "ENOENT";
}

async function reviewFile(
  repo: string,
  head: string,
  scope: string,
  path: string,
  git: Git,
): Promise<(ProjectPreviewChange & { digest: string }) | undefined> {
  // An exact literal path and a known object ID avoid interpreting a selected filename as Git syntax.
  const entry = await git(["ls-tree", "-z", head, "--", ":(literal)" + path]);
  const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/
    .exec(entry);
  if (entry && (!match || match[3] !== path)) return;
  const object = match?.[2];
  let from: ProjectPreviewChange["from"] = null;
  if (object) {
    const size = Number((await git(["cat-file", "-s", object])).trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > maxSourceBytes) {
      return;
    }
    const text = await git(["cat-file", "blob", object]);
    // Non-UTF-8 and binary objects have no selectable text review.
    if (
      new TextEncoder().encode(text).length !== size || text.includes("\0") ||
      text.includes("�")
    ) return;
    from = {
      content: new TextEncoder().encode(text).toBase64(),
      executable: match?.[1] === "100755",
    };
  }
  let to: ProjectPreviewChange["to"] = null;
  try {
    const { bytes, mode } = readWorkspaceAttachmentWithMode(
      repo,
      path,
      maxSourceBytes,
    );
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    to = { content: bytes.toBase64(), mode, executable: !!(mode & 0o100) };
  } catch (error) {
    if (!missing(error)) return;
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        scope,
        path,
        object ?? null,
        match?.[1] ?? null,
        to?.mode ?? null,
        to?.content ?? null,
      ]),
    )
    .digest("hex");
  return { path, from, to, digest };
}

function readHead(git: Git) {
  return git(["rev-parse", "--verify", "HEAD"]).then((value) => {
    const head = value.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) {
      throw Error("The checkout has no reviewable baseline.");
    }
    return head;
  });
}

export async function checkoutReviewPreview(
  repo: string,
  scope: string,
  git: Git,
  authorize: Authorize,
): Promise<CodeReviewPreview[]> {
  const head = await readHead(git);
  const paths = new Set([
    ...(await git([
      "diff",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      head,
      "--",
    ])).split("\0"),
    ...(await git(["ls-files", "-z", "--others", "--exclude-standard"])).split(
      "\0",
    ),
  ]);
  const changes: (ProjectPreviewChange & { digest: string })[] = [];
  for (const path of [...paths].slice(0, 100)) {
    if (changes.length >= maxPreviewFiles) break;
    if (!attachmentPath(path) || !await authorize(path)) continue;
    const change = await reviewFile(repo, head, scope, path, git);
    if (change) changes.push(change);
  }
  return projectDiffPreview(changes).flatMap((file, index) =>
    file.diff ? [{ ...file, digest: changes[index].digest }] : []
  );
}

export async function resolveCodeReviewComments(
  repo: string,
  scope: string,
  git: Git,
  authorize: Authorize,
  comments: readonly CodeReviewComment[],
) {
  const head = await readHead(git);
  const opened = new Map<string, CodeReviewPreview>();
  const attachments: FileContentBlock[] = [];
  const notes: string[] = [];
  const encoder = new TextEncoder();
  let remaining = maxContextBytes;
  for (const comment of comments) {
    const { path, side, start, end, digest, text } = comment;
    if (!attachmentPath(path) || !await authorize(path)) {
      throw new CheckoutReferenceError(
        "A review file is unavailable under the project read policy.",
      );
    }
    let preview = opened.get(path);
    if (!preview) {
      const change = await reviewFile(repo, head, scope, path, git);
      if (change) {
        preview = { ...projectDiffPreview([change])[0], digest: change.digest };
        opened.set(path, preview);
      }
    }
    const selected = preview?.digest === digest && preview.diff
      ? reviewSelection(reviewDiffLines(preview.diff), side, start, end)
      : undefined;
    if (!selected) {
      throw new CheckoutReferenceError(
        "The selected diff changed. Refresh the diff and select its lines again.",
      );
    }
    const label = reviewCommentLabel(comment);
    const bytes = encoder.encode(
      `Diff selection: ${label}\n\n${
        selected.map((line) => `${line[side]}  ${line.text.slice(1)}`).join(
          "\n",
        )
      }`,
    );
    if (bytes.length > Math.min(8_000, remaining)) {
      throw new CheckoutReferenceError(
        "The selected diff context exceeds the attachment limit.",
      );
    }
    remaining -= bytes.length;
    attachments.push({
      type: "file",
      name: reviewCommentLabel({ ...comment, path: path.split("/").at(-1)! }),
      data: bytes.toBase64(),
    });
    notes.push(`Review comment on ${JSON.stringify(label)}:\n${text}`);
  }
  return { attachments, notes };
}
