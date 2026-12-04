<script lang="ts">
  import type { TodoItem } from "../../lib/types.js";

  interface Props {
    items: TodoItem[];
  }

  let { items }: Props = $props();
</script>

{#if items.length > 0}
  <div class="todo-list">
    <div class="todo-header">Todo</div>
    {#each items as item}
      <div class="todo-item" class:done={item.status === "done"} class:active={item.status === "active"}>
        <span class="todo-icon">
          {#if item.status === "done"}
            &#10003;
          {:else if item.status === "active"}
            &#9654;
          {:else}
            &#9675;
          {/if}
        </span>
        <span class="todo-text">{item.text}</span>
      </div>
    {/each}
  </div>
{/if}

<style>
  .todo-list {
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    margin-bottom: var(--space-1);
  }

  .todo-header {
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-meta);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--fg2);
    border-bottom: 1px solid var(--border);
  }

  .todo-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-control);
  }

  .todo-item.done {
    color: var(--status-green);
    text-decoration: line-through;
    opacity: 0.7;
  }

  .todo-item.active {
    color: var(--accent);
  }

  .todo-icon {
    flex-shrink: 0;
    width: 16px;
    text-align: center;
  }
</style>
