import { connectArgoPi } from "./pi-assembly";
import { MANUAL_STARTUP_POLICY } from "./startup-modes";

export default connectArgoPi(MANUAL_STARTUP_POLICY, new URL("../../../entrypoints/pi/connect-argo.ts", import.meta.url).href);
