/**
 * Prints the Google Workspace setup instructions during interactive connection.
 *
 * @module
 */

/** Print the OAuth credential creation steps. */
function printOAuthCredentialSteps(): void {
  console.log("  Quick setup:");
  console.log("    1. Go to https://console.cloud.google.com ");
  console.log("    2. Create a project (or select an existing one)");
  console.log('    3. Navigate to "APIs & Services" → "Credentials"');
  console.log(
    '    4. Click "+ CREATE CREDENTIALS" and select "OAuth client ID"',
  );
  console.log("    5. If prompted, configure the OAuth consent screen first");
  console.log(
    "       IMPORTANT: Add yourself as a test user on the consent screen,",
  );
  console.log('       or you\'ll get "Access blocked" when authorizing.');
  console.log(
    "       Full walkthrough: https://trigger.fish/integrations/google-workspace.html#google-workspace",
  );
  console.log(
    '    6. On the Create OAuth client ID screen, select "Desktop app" from',
  );
  console.log("       the Application type dropdown");
  console.log('    7. Name it "Triggerfish" (or anything you like)');
  console.log(
    "    8. Click Create, then copy the Client ID and Client Secret\n",
  );
}

/** Print the required Google API list. */
function printRequiredGoogleApis(): void {
  console.log("  You'll also need to enable these APIs in your project:");
  console.log("    • Gmail API");
  console.log("    • Google Calendar API");
  console.log("    • Google Tasks API");
  console.log("    • Google Drive API");
  console.log("    • Google Sheets API");
  console.log(
    "  Enable them at: https://console.cloud.google.com/apis/library\n",
  );
}

/** Print Google Workspace OAuth setup instructions. */
export function printGoogleSetupInstructions(): void {
  console.log("Connect Google Workspace\n");
  console.log(
    "This will connect your Google account for Gmail, Calendar, Tasks, Drive, and Sheets.\n",
  );
  console.log("You'll need OAuth2 credentials from Google Cloud Console.\n");
  printOAuthCredentialSteps();
  printRequiredGoogleApis();
}
