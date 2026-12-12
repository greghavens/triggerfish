<script lang="ts">
  let { diff }: { diff: string } = $props();

  // A file can have several saved patches. Hunk lengths distinguish the next
  // patch's file headers from changed source text that itself starts with ++ or --.
  const lines = $derived.by(() => {
    let before = 0;
    let after = 0;
    return diff.split("\n").map(text => {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text);
      if (hunk) {
        before = Number(hunk[1] ?? 1);
        after = Number(hunk[2] ?? 1);
      } else if (before || after) {
        if (text.startsWith("-") && before > 0) {
          before--;
          return { text, kind: "removed" };
        }
        if (text.startsWith("+") && after > 0) {
          after--;
          return { text, kind: "added" };
        }
        if (text.startsWith(" ")) { before--; after--; }
      }
      return { text };
    });
  });
</script>

<pre>{#each lines as line, i}{#if i}{"\n"}{/if}<span class={line.kind}>{line.text}</span>{/each}</pre>

<style>
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding: var(--space-3);
    background: var(--bg2);
    max-height: 34rem;
    overflow: auto;
  }
  .added { color: var(--status-green); }
  .removed { color: var(--status-red); }
</style>
