import { runBot } from "./vendor/agentfun-bot.ts";
import { createStrategy } from "./strategy.ts";

// Hand the replay wire to the fresh momentum desk and let it run.
await runBot(createStrategy());
