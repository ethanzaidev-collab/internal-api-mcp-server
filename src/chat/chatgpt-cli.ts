import { chosenModel, login, logout, models, PLAN_SCOPE, PlanError, Store, USAGE_URL } from "./chatgpt-plan.ts";

/**
 * npm run chatgpt -- login | status | models | logout
 *
 * Lets the chat window answer on your own ChatGPT plan in place of an API key. `login --new` registers again.
 */
const [command = "", ...flags] = process.argv.slice(2);
const store = new Store();
try {
  if (command === "login") {
    const result = await login({ store, fresh: flags.includes("--new") });
    console.log(`Signed in as ${result.email ?? "your ChatGPT account"}.`);
    if (!result.planUsage) {
      console.log("ChatGPT plan use is not enabled for this sign-in, so questions cannot run on your plan.");
      console.log("Run the login again and allow plan usage, or set an API key instead.");
      process.exitCode = 1;
    } else {
      console.log("Questions in the chat window now count against your ChatGPT plan.");
      console.log(`Manage usage in your ChatGPT settings: ${USAGE_URL}`);
      console.log("Start it with: npm start");
    }
  } else if (command === "status") {
    const { tokens, account, model } = store.load();
    if (!tokens) {
      console.log(`Not signed in.${account?.client_id ? " A registration is saved; login will reuse it." : ""}`);
      process.exitCode = 1;
    } else {
      const minutes = Math.max(0, Math.round((tokens.expires_at - Date.now()) / 60_000));
      console.log(`Signed in as ${account?.email ?? account?.sub}.`);
      console.log(
        `Plan usage: ${tokens.scopes.includes(PLAN_SCOPE) ? "enabled" : "not enabled"}. The access token is valid for ${minutes} more minutes and renews by itself.`,
      );
      console.log(`Model: ${process.env.CHATGPT_MODEL || model || "chosen at the first question"}`);
    }
  } else if (command === "models") {
    const listed = await models(store);
    const chosen = await chosenModel(store, undefined, process.env.CHATGPT_MODEL || undefined);
    for (const name of listed) console.log(`${name}${name === chosen ? "   (used by the chat window)" : ""}`);
  } else if (command === "logout") {
    const confirmed = await logout(store);
    console.log(
      `Signed out.${confirmed ? "" : " OpenAI did not confirm the revocation; you can also disconnect the app in ChatGPT settings."}`,
    );
  } else {
    console.log("Usage: npm run chatgpt -- login | status | models | logout");
    process.exitCode = 1;
  }
} catch (err) {
  if (!(err instanceof PlanError)) throw err;
  console.log(err.message);
  process.exitCode = 1;
}
