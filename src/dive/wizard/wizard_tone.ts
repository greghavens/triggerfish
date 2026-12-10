/**
 * Communication tone prompt shared by the full and selective dive wizards.
 *
 * @module
 */

import { Input, Select } from "@cliffy/prompt";

import type { ToneChoice } from "./wizard_types.ts";

/** Prompt for communication tone and optional custom description. */
export async function promptAgentToneSelection(): Promise<{
  tone: ToneChoice;
  customTone: string;
}> {
  const tone = (await Select.prompt({
    message: "Communication tone",
    options: [
      { name: "Professional", value: "professional" },
      { name: "Casual", value: "casual" },
      { name: "Terse", value: "terse" },
      { name: "Custom", value: "custom" },
    ],
  })) as ToneChoice;

  let customTone = "";
  if (tone === "custom") {
    customTone = await Input.prompt({
      message: "Describe the tone you want",
    });
  }
  return { tone, customTone };
}
