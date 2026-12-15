import { connectBotPi } from "./pi-assembly";
import { AUTOMATIC_STARTUP_POLICY } from "./startup-modes";

export default connectBotPi(AUTOMATIC_STARTUP_POLICY, new URL("../../../entrypoints/pi-auto/connect-bot.ts", import.meta.url).href);
