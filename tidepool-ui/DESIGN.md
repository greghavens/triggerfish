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

Crop the preview from original pixels. A panorama uses its center square. A portrait uses the same rule vertically. Preserve the original attachment for the conversation. Colors and black pixels inside that crop belong to the image. For PDF, Word, PowerPoint and Excel files, render the first page, slide or worksheet into the same square thumbnail in drafts, sent messages and restored history. Use the filename and type icon when a preview cannot be rendered. An image-only message consists of the image row and the usual message time.

Fit whole items in a single row, in attachment order. Measure the available **chat column** so opening the canvas or resizing a split pane updates the count. When all items fit, use the entire width. When they overflow, reserve room for an inline `+N` showing the exact remaining count. Selecting the count exposes those attachments. Draft removal and resizing both recalculate it. For example, a 293 px draft row with five images shows two thumbnails and `+3`. At 642 px all five fit.

The shared row owns placement and overflow. The tile owns the crop display, edge and remove affordance. The encoder supplies up to 244 square pixels from the original. Chat screens pass attachments and context to these components. [Row](src/lib/components/AttachmentRow.svelte) · [Tile](src/lib/components/AttachmentTile.svelte) · [Preview encoder](src/lib/chat_attachments.ts) · [Tokens](src/tokens.css)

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

Give long conversations a shared reading column. Align the composer, user-message trailing edge and assistant-message leading edge to that column. Keep the original left inset, from 16 px on narrow panes to 100 px as the pane grows from 768 to 936 px. Keep the transcript viewport 16 px below the chat header so its content and scrollbar stay inset while scrolling. On wide panes, leave 16 px from the transcript scrollbar to the 176 px session panel and 16 px from the panel to the window edge. The chat uses the width between the left inset and the panel. Show the panel for every chat, including empty sessions. List Canvas outputs and recorded file changes for the active conversation. On narrow panes show the Session results disclosure and use equal left and right chat insets. Wrap long chat text and scroll the transcript vertically. While reading earlier messages, the marks in the left gutter show which portion of the transcript is visible. Let tables, logs and canvas drawings use the width their content requires. Reflow controls at the width of their containing pane. Keep scrolling local to long lists, tables and code blocks.

## Navigation and interaction

- Use a stable row geometry for each class of destination. Identify the current item with a quiet filled selection, readable text and `aria-current` or `aria-selected`. Keep hover and keyboard focus distinguishable from selection.
- Lead an action with a verb. Give an icon-only button an accessible name. Keep common actions in the same location through loading, streaming and completion.
- Use the shared Icon set for the same action across screens. A typical glyph is 16–20 px inside a larger target. Give compact controls at least a 24 × 24 px target and favor 36–44 px for primary or touch controls.
- Use one word per visible control label. Keep field labels visible through editing. Put validation beside the affected field. Describe the correction in the error text. Retain entered values after a recoverable failure.
- Use the shared modal for decisions that require focus. Return focus to the invoking control after dismissal. Let Escape dismiss temporary pickers and keep native keyboard behavior for buttons and form fields.
- Give keyboard users a visible focus indicator. In the chat composer, text focus subtly brightens the single neutral outer border. The attachment and send buttons retain individual keyboard focus rings. Respect reduced motion. State changes must remain legible with animations turned off and with color removed.

Use the existing building blocks for shared interactions. [Icon](src/lib/components/Icon.svelte) · [Modal](src/lib/components/Modal.svelte) · [Section heading](src/lib/components/SectionHeading.svelte) · [Classification badge](src/lib/components/TaintBadge.svelte)

Raw HTML Canvas outputs own their document styles, including width, alignment, padding, text color and background. Display the supplied HTML directly in a sandboxed frame with a light default surface for transparent documents.

## Content and application states

In chat, preserve the user’s line breaks, give assistant prose a readable measure, and keep code blocks individually scrollable. Keep classification adjacent to the context it describes. During streaming, retain the position of the active stop or queue action and preserve the user’s scroll position when they are reading an earlier turn.

In list and detail views, keep the identifying name first, the deciding state second, and timestamps or identifiers subordinate. Group related settings under a section heading. In tables, put units in headings and align like values. In logs, keep level, time and source in stable columns and give the message the remaining space.

A loading state should occupy the region that will receive the content. An empty search should name the condition that produced zero matches. An empty workspace should expose the existing action that starts work. A recoverable error should identify the failed action and its available recovery. Announce meaningful status transitions to assistive technology while keeping routine stream updates quiet.

## Screen patterns

| Screen | Shared treatment |
| --- | --- |
| Chats | Place assistant prose on the flat canvas. Give user text a quiet raised surface. Keep classification readable in the status bar and align previews and the composer to the reading column. |
| Navigation | Use secondary text for inactive rows, a filled selection for the current destination, and a separate keyboard focus ring. |
| Settings, Management and Sentinel | Use the 20 px screen title, 16 px section headings and shared screen inset. Reflow toolbars within their pane. |
| Agents, Memory and Workflows | Lead the row with the session name, memory excerpt or workflow name. Follow it with state and classification. Use secondary text and tabular numbers for time. |
| Health and Logs | Keep settled metrics still, with their displayed value, unit where applicable, and a readable status. Align log time, severity, source and message in a grid. Stack the message below its metadata on narrow panes. |
| Dialogs and forms | Use the shared modal, persistent field labels, a 36 px standard control height and a 24 px minimum compact button target. Scope errors to the action and retain editable values for retry. |

## Reviewing a change

Start with the component that already owns the behavior. Put a shared dimension or color in the token stylesheet and a repeated interaction in the shared component. Keep screen files responsible for content and placement. A change to a shared component should be visible at each of its existing call sites.

For attachment changes, compare the draft and sent states side by side at normal zoom. Include wide and tall images, a mixed file selection, an image-only turn, restored history and a chat narrowed by the canvas. At the exact fit boundary, add one item and check the visible count. Widen again and check order. Use the repository’s build, install and desktop-launch sequence for product tests. [Testing instructions](../AGENTS.md)

The local and CI builds run `npm run check:design` in `tidepool-ui`. It checks component CSS for literal type sizes, radii, palette colors, low-contrast text and suppressed focus rings. The browser navigation suite checks the rendered layout across pane widths. Review content, reading order, labels, error recovery, focus and reduced motion in the rendered UI whenever the relevant interaction changes.
