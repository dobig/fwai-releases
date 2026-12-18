// oxlint-disable effecttsgo/node-builtin-import -- Reads `.git` files in the synced folder with node:fs.
// fwai: things in a synced folder that sync carries but the other machine cannot use.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_DEPTH = 2;

/**
 * `.git` files (a worktree's or submodule's) whose `gitdir:` is an absolute path: on the other
 * machine it points nowhere, so git there sees no repository. Looked for up to two levels down.
 */
export const gitdirProblems = (
  root: string,
): Array<{ readonly path: string; readonly message: string }> => {
  const found: Array<{ path: string; message: string }> = [];
  const look = (relative: string, depth: number) => {
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(NodePath.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.name === ".git" && entry.isFile()) {
        let text = "";
        try {
          text = NodeFS.readFileSync(NodePath.join(root, child), "utf8");
        } catch {
          continue;
        }
        const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
        if (gitdir !== undefined && (gitdir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gitdir))) {
          found.push({
            path: child,
            message: `"${child}" points git at ${gitdir}, a path on this computer only, so git in the cloud does not see this repository. Use a relative gitdir (git worktree repair --relative-paths) or keep the repository inside the folder.`,
          });
        }
      } else if (
        entry.isDirectory() &&
        depth > 0 &&
        entry.name !== "node_modules" &&
        !entry.name.startsWith(".")
      ) {
        look(child, depth - 1);
      }
    }
  };
  look("", MAX_DEPTH);
  return found;
};
