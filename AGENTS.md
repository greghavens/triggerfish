# Triggerfish testing

Before running any Triggerfish test, complete this sequence:

1. Rebuild the Triggerfish gateway and the native Tidepool desktop app from the source under test, including the Tidepool UI bundle.
2. Install both builds at the paths used by the local gateway service and the desktop launcher.
3. Stop the running gateway and close all Tidepool desktop instances. Verify that the previous gateway and desktop processes have exited.
4. Start the installed gateway and wait for it to become healthy. Then start the installed Tidepool desktop app and verify that it connects to the gateway. Confirm that both running processes use the newly installed binaries.
5. Run the test only after these checks pass. After testing, close Tidepool and verify that its process exited. Leave the updated gateway running.

When asked to test Triggerfish, carry out this sequence without asking again for routine restart approval.

# Tidepool UI

Follow the [Tidepool UI design guide](tidepool-ui/DESIGN.md) for desktop and web changes. Reuse the shared component and its tokens when a screen needs an existing UI pattern. Before completing a UI change, check the affected states against the guide at wide and narrow pane widths, including keyboard use. Put shared visual values in `tidepool-ui/src/tokens.css`. The UI build runs the design check.

## Chat and Code windows

Chat is the authoritative implementation of session windowing. Code is a repository-bound Chat session. Both must use the same window, title bar, tab controls, sidebar session list, and underlying session-navigation code. Changes to Chat window behavior must apply to Code through that shared implementation.

With no open sessions, show the centered starter. With sessions open, show their titles and close icons in the title bar, followed by the new-session button. The sidebar lists saved sessions. Opening, switching, closing, reopening, keyboard focus, and restoring tabs after restart must behave identically. Switching or closing a tab must keep the running turn associated with its original session. Closing a tab keeps the saved session available in history.

Code supplies repository and branch selection, the coding tool scope, and Mode through the shared interface. Use Chat's existing event handling for messages, progress, model and connection status, and session history.
