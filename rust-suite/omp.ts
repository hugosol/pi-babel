import { fileURLToPath } from "node:url";
import { ompAdapter } from "../adapters/omp";
import { RUST_MODE, rustImplementation } from "../extensions/rust/definition";

export default ompAdapter(RUST_MODE, {
	implementation: rustImplementation,
	startupPolicy: fileURLToPath(new URL("../extensions/rust/auto.yaml", import.meta.url)),
});
