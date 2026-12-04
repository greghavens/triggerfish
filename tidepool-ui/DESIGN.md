# Tidepool UI design guide

Use this guide for the desktop and web clients. Both render the same Svelte UI. The terminal supports its own input conventions, including `@path` and dropped paths. Keep visual specifications in CSS pixels.

## Attachment reference

The two December 4 reference captures show the same attachment in two states. At 2×, the draft tile measures 244 × 244 image pixels and the sent tile measures 160 × 160. The crop stays recognizable through the change in size. The draft sits above the text entry. The sent image and the user’s text share a right edge, with a small gap between them.

| Property | While composing | After send, including restored history |
| --- | --- | --- |
| Outer dimensions | 122 × 122 px | 80 × 80 px |
| Alignment | Start of the composer, above the input | End of the conversation column, above the user bubble |
| Image treatment | Centered square crop, filled edge to edge | Same crop |
| Edge | 1 px translucent white, 8 px radius | Same edge |
| Spacing | 8 px between items and before the input | 8 px between items and before the bubble |
| Resting appearance | Image alone | Image alone |
| Editing | Remove control on pointer hover or keyboard focus, visible on touch | Read-only |

Crop the preview from original pixels. A panorama uses its center square. A portrait uses the same rule vertically. Preserve the original attachment for the conversation. Colors and black pixels inside that crop belong to the image. A file without a usable image preview uses its filename and type icon. An image-only message consists of the image row and the usual message time.

Fit whole items in a single row, in attachment order. Measure the available **chat column** so opening the canvas or resizing a split pane updates the count. When all items fit, use the entire width. When they overflow, reserve room for an inline `+N` showing the exact remaining count. Selecting the count exposes those attachments. Draft removal and resizing both recalculate it. For example, a 293 px draft row with five images shows two thumbnails and `+3`. At 642 px all five fit.

The shared row owns placement and overflow. The tile owns the crop display, edge and remove affordance. The encoder supplies up to 244 square pixels from the original. Chat screens pass attachments and context to these components. [Row](src/lib/components/AttachmentRow.svelte) · [Tile](src/lib/components/AttachmentTile.svelte) · [Preview encoder](src/lib/chat_attachments.ts) · [Tokens](src/app.css)

## Surfaces and color

Use the canvas for reading, the sidebar for navigation and a raised surface for editing or choosing. The reference makes the conversation easy to scan by giving the composer and the user’s words distinct surfaces. Tidepool can use that hierarchy with its existing deep-blue palette.

| Role | Tidepool token | Use |
| --- | --- | --- |
| Workspace | `--bg` | Conversation, reading and detail views |
| Secondary surface | `--bg2` | Navigation, toolbars and persistent side panels |
| Raised surface | `--bg3` | Composer, selected list row and compact controls |
| Higher emphasis | `--bg4` | An active control on an already raised surface |
| Primary text | `--fg` | Body text, titles, current values |
| Secondary text | `--fg2` | Metadata, inactive destinations, meaningful helper text |
| Subtle marks | `--fg3`, `--border` | Dividers and low-emphasis decoration |
| Action and focus | `--accent` | Primary action, current focus |
| Classification and operational status | `--taint-*`, `--status-*` | Existing levels and states, with a readable name |

Use a single 1 px divider where neighboring surfaces need separation. Use the existing 4 px radius for compact controls, 8 px for tiles and fields, and 12 px for panels. Circular buttons suit single-icon actions with square bounds. Keep semantic status legible on every surrounding surface. Reserve shadow for elevation where one surface overlaps another.

## Type, density and layout

Use Inter or the system sans fallback for interface text. Use the existing monospace stack for commands, code, logs and identifiers. Left-align prose and labels. Right-align comparable numeric table values and use tabular numerals for frequently updating counts.

| Role | Recommended size and weight | Typical use |
| --- | --- | --- |
| Screen title | 20 px, 600 | One title identifying the current view |
| Section title | 16 px, 600 | Settings groups and detail panels |
| Body and input | 14 px, 400, 1.5 line height | Chat, descriptions, editable text |
| Compact control | 13–14 px, 500 | Rows, commands, field labels |
| Metadata | 12 px, 400 | Time, source, secondary status |
| Code and logs | 12–13 px monospace | Structured output and identifiers |

Space related marks 4 px apart, neighboring controls 8 px apart, compact groups by 12 px, and content regions by 16 or 24 px. Align headers, content and actions to the same column inset. Control density can vary by task. Keep a stable row height within one list.

Give long conversations a shared reading column. Align the composer, user-message trailing edge and assistant-message leading edge to that column. A starting width for a future chat layout pass is the roughly 736 px column visible in the reference. Let tables, logs and canvas drawings use the width their content requires. Reflow controls at the width of their containing pane. Keep scrolling local to long lists, tables and code blocks.

## Navigation and interaction

- Use a stable row geometry for each class of destination. Identify the current item with a quiet filled selection, readable text and `aria-current` or `aria-selected`. Keep hover and keyboard focus distinguishable from selection.
- Lead an action with a verb. Give an icon-only button an accessible name. Keep common actions in the same location through loading, streaming and completion.
- Use the shared Icon set for the same action across screens. A typical glyph is 16–20 px inside a larger target. Give compact controls at least a 24 × 24 px target and favor 36–44 px for primary or touch controls.
- Keep field labels visible through editing. Put validation beside the affected field. Describe the correction in the error text. Retain entered values after a recoverable failure.
- Use the shared modal for decisions that require focus. Return focus to the invoking control after dismissal. Let Escape dismiss temporary pickers and keep native keyboard behavior for buttons and form fields.
- Give keyboard users a visible focus ring. Respect reduced motion. State changes must remain legible with animations turned off and with color removed.

Use the existing building blocks for shared interactions. [Icon](src/lib/components/Icon.svelte) · [Modal](src/lib/components/Modal.svelte) · [Section heading](src/lib/components/SectionHeading.svelte) · [Classification badge](src/lib/components/TaintBadge.svelte)

## Content and application states

In chat, preserve the user’s line breaks, give assistant prose a readable measure, and keep code blocks individually scrollable. Keep classification adjacent to the context it describes. During streaming, retain the position of the active stop or queue action and preserve the user’s scroll position when they are reading an earlier turn.

In list and detail views, keep the identifying name first, the deciding state second, and timestamps or identifiers subordinate. Group related settings under a section heading. In tables, put units in headings and align like values. In logs, keep level, time and source in stable columns and give the message the remaining space.

A loading state should occupy the region that will receive the content. An empty search should name the condition that produced zero matches. An empty workspace should expose the existing action that starts work. A recoverable error should identify the failed action and its available recovery. Announce meaningful status transitions to assistive technology while keeping routine stream updates quiet.

## Review of the current UI

These are proposed improvements for subsequent design work. The attachment row above is implemented.

| Area | Current observation | Recommended change and review criterion |
| --- | --- | --- |
| Chat | The honeycomb canvas, tinted user bubble, glass assistant bubble and classification glow can all be visible in a single turn. | Try a flat reading surface and subtler user bubble. Keep classification in the existing status treatment. Review a long conversation containing prose, code and a warning together. |
| Navigation and timestamps | Inactive navigation uses `--fg3` on `--bg2`, a contrast ratio of about 2.67 to 1. Message times also use `--fg3`. | Use `--fg2` for readable secondary text. It measures about 6.65 to 1 on the sidebar. Use a steady filled selection across top-level and nested rows. |
| Settings, Management and Sentinel | Their heading sizes are 16 px, about 20 px and 25 px respectively. Header padding also varies. | Use the screen and section roles above. Switching sections should keep the first heading and content edge in a predictable position. |
| Agents, Memory and Workflows | Session, memory and run items each define small text and their own row or card treatment. | Align name, state and metadata consistently. Use a compact row when scanning a list and a card when the user compares grouped values. |
| Health and Logs | Health combines animated dots with colored values. Logs put level, time and source alongside dense operational text. | Reserve motion for a transition. Give a stable healthy metric a readable value and unit. Keep log severity identifiable by text and preserve column alignment when a message wraps. |
| Dialogs and forms | Shared modal focus behavior exists. Management and chat controls also carry local padding, borders and font sizes. | Reuse the modal and define common field and button dimensions centrally during the next form revision. Check errors, long labels and keyboard focus at narrow widths. |

## Reviewing a change

Start with the component that already owns the behavior. Put a shared dimension or color in the token stylesheet and a repeated interaction in the shared component. Keep screen files responsible for content and placement. A change to a shared component should be visible at each of its existing call sites.

For attachment changes, compare the draft and sent states side by side at normal zoom. Include wide and tall images, a mixed file selection, an image-only turn, restored history and a chat narrowed by the canvas. At the exact fit boundary, add one item and check the visible count. Widen again and check order. Use the repository’s build, install and desktop-launch sequence for product tests. [Testing instructions](../AGENTS.md)
