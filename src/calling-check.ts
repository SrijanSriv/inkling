import { config } from "./config.js";
import { callingEnvironment, callingSettings } from "./calling-types.js";
import { TwilioCalls } from "./calling-twilio.js";
const parsed = callingSettings.safeParse(callingEnvironment());
console.info(`Calling is ${config.callingEnabled ? "enabled in configuration" : "off"}.`);
if (!parsed.success) {
  console.info(`Missing or invalid calling settings: ${[...new Set(parsed.error.issues.map(i => i.path.join(".")))].join(", ")}.`);
  console.info("See docs/phone-calls.md. No number was purchased and no call was made.");
  process.exitCode = 1;
} else if (process.argv.includes("--provider")) {
  try { await new TwilioCalls(parsed.data).check(); console.info("Provider account, owned voice number and USD billing verified. Public WSS, destination permissions, AI terms and a separately approved live call still need verification."); }
  catch { console.error("Provider check failed. Check the protected credentials, owned voice number and USD billing. No call was made."); process.exitCode = 1; }
} else console.info("Local calling settings are valid. Add --provider for read-only account checks. No call was made.");
