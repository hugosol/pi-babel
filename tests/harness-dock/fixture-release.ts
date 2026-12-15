import { dlopen, ptr } from "bun:ffi";
import { readdirSync } from "node:fs";
import { join } from "node:path";

export async function awaitFixtureRelease(root: string, cwd: string, daemonDir: string, deadline: number): Promise<void> {
  if (process.platform !== "win32") return;
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "bool" },
    GetLastError: { args: [], returns: "u32" },
  });
  const DELETE_ACCESS = 0x10000;
  const SHARE_READ_WRITE_DELETE = 7;
  const OPEN_EXISTING = 3;
  const OPEN_DIRECTORY = 0x02000000;
  const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
  const FILE_NOT_FOUND = 2;
  const PATH_NOT_FOUND = 3;
  const SHARING_VIOLATION = 32;
  try {
    // A detached OMP daemon can outlive the RPC clients. Its SQLite handle
    // and inherited cwd are independent: a successful cwd probe says nothing
    // about the database's delete sharing. Observe both before the single rm.
    const database = join(daemonDir, "daemon.db");
    const blocked: string[] = [];
    async function awaitDeleteSharing(target: string, isDirectory: boolean, optional: boolean) {
      const path = Buffer.from(`${target}\0`, "utf16le");
      for (;;) {
        const handle = kernel.symbols.CreateFileW(ptr(path), DELETE_ACCESS, SHARE_READ_WRITE_DELETE, null, OPEN_EXISTING, isDirectory ? OPEN_DIRECTORY : 0, null);
        if (handle !== INVALID_HANDLE) {
          if (!kernel.symbols.CloseHandle(handle)) throw new Error(`Could not close the delete-sharing probe handle for ${target}`);
          break;
        }
        const error = kernel.symbols.GetLastError();
        if (optional && (error === FILE_NOT_FOUND || error === PATH_NOT_FOUND)) break;
        const remaining = deadline - performance.now();
        if (error !== SHARING_VIOLATION || remaining <= 0) {
          throw new Error(`OMP fixture path did not release delete sharing: ${target} (Windows error ${error})`);
        }
        if (blocked[blocked.length - 1] !== target) blocked.push(target);
        // Windows exposes no notification for delete-sharing release on a path.
        await Bun.sleep(Math.min(25, remaining));
      }
    }
    for (const target of [database, `${database}-wal`, `${database}-shm`]) {
      await awaitDeleteSharing(target, false, true);
    }
    await awaitDeleteSharing(cwd, true, false);
    await awaitDeleteSharing(root, true, false);
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      await awaitDeleteSharing(join(entry.parentPath, entry.name), entry.isDirectory(), true);
    }
    if (blocked.length) console.log(JSON.stringify({ fixtureDeleteSharingReleased: blocked }));
  } finally {
    kernel.close();
  }
}
