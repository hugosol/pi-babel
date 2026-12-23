import { connectArgoPi } from "./pi-assembly";
import { AUTOMATIC_STARTUP_POLICY } from "./startup-modes";

export default connectArgoPi(AUTOMATIC_STARTUP_POLICY, new URL("../../../entrypoints/pi-auto/connect-argo.ts", import.meta.url).href);
