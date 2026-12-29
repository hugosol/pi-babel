// Pi Roam 1.12 uses directory symlinks for temporary plugin check/test roots.
// Use a directory junction only if Windows denies that symlink. This preload
// only runs in the local dev scripts, never in the plugin or the running Pi.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute } from "node:path";

if (process.platform === "win32") {
	const symlink = fs.symlink;
	fs.symlink = async (source, destination, type) => {
		try {
			return await symlink(source, destination, type);
		} catch (error) {
			if (error.code !== "EPERM" || type !== "dir" || !isAbsolute(source)) throw error;
			return symlink(source, destination, "junction");
		}
	};
	syncBuiltinESMExports();
}
