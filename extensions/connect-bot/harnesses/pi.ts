import { connectBotPi } from "./pi-assembly";
import { MANUAL_STARTUP_POLICY } from "./startup-modes";

export default connectBotPi(MANUAL_STARTUP_POLICY, new URL("../../../entrypoints/pi/connect-bot.ts", import.meta.url).href);
