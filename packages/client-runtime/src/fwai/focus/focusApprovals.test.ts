import {
  EnvironmentId,
  FwaiLocalExecutionId,
  RuntimeRequestId,
  ThreadId,
  type ProviderApprovalOption,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { fwaiLocalExecRequestId } from "../../state/fwaiLocalExec.ts";
import type { ThreadPendingApproval } from "../../state/threadRequests.ts";
import {
  focusApprovalAccess,
  groupFocusApprovals,
  isRoutineFocusApproval,
  type FocusApprovalAccess,
} from "./focusApprovals.ts";
import { focusCommandSignature } from "./focusCommandSignature.ts";

const owner: FocusApprovalAccess = { canRespond: true, sharedEnvironment: false };

function approval(overrides: Partial<ThreadPendingApproval> = {}): ThreadPendingApproval {
  return {
    requestId: RuntimeRequestId.make("request-1"),
    requestKind: "command",
    createdAt: "2026-12-22T00:00:00.000Z",
    detail: "vp test run a.test.ts",
    responseCapability: "live",
    ...overrides,
  };
}

const options = (...entries: ReadonlyArray<ProviderApprovalOption>) => ({ options: entries });

describe("routine approvals", () => {
  it.each<[string, Partial<ThreadPendingApproval>, FocusApprovalAccess, boolean]>([
    ["fallback options (accept, session, decline)", {}, owner, true],
    ["a file read", { requestKind: "file-read" }, owner, true],
    ["a file change", { requestKind: "file-change" }, owner, true],
    [
      "accept beside acceptAlways (a batch still sends only accept)",
      options({ decision: "accept", label: "Once" }, { decision: "acceptAlways", label: "Always" }),
      owner,
      true,
    ],
    [
      "only acceptForSession",
      options(
        { decision: "acceptForSession", label: "Session" },
        { decision: "decline", label: "No" },
      ),
      owner,
      false,
    ],
    [
      "only acceptAlways",
      options({ decision: "acceptAlways", label: "Always" }, { decision: "decline", label: "No" }),
      owner,
      false,
    ],
    [
      "a warning on any option",
      options(
        { decision: "accept", label: "Once" },
        { decision: "acceptForSession", label: "Session", warning: "Lets it write anywhere." },
      ),
      owner,
      false,
    ],
    ["a provider that can no longer answer", { responseCapability: "not_resumable" }, owner, false],
    ["an MCP elicitation", { requestKind: "mcp-elicitation" }, owner, false],
    ["a permission request", { requestKind: "permission" }, owner, false],
    ["a full-access override", { fullAccessOverride: "provider_check" }, owner, false],
    [
      "push hooks",
      { pushHooks: { branch: "main", files: [".husky/pre-push"], commands: [] } },
      owner,
      false,
    ],
    ["a collaborator's run", { requestedByAccountId: "account-2" }, owner, false],
    [
      "a command for the owner's computer",
      { requestId: fwaiLocalExecRequestId(FwaiLocalExecutionId.make("exec-1")) },
      owner,
      false,
    ],
    ["a command with blank text", { detail: "  " }, owner, false],
    ["an account that cannot answer", {}, { canRespond: false, sharedEnvironment: false }, false],
    ["a shared environment", {}, { canRespond: true, sharedEnvironment: true }, false],
  ])("%s", (_name, overrides, access, routine) => {
    expect(isRoutineFocusApproval(approval(overrides), access)).toBe(routine);
  });

  it("never batches a command it cannot show", () => {
    const { detail: _detail, ...withoutDetail } = approval();
    expect(isRoutineFocusApproval(withoutDetail, owner)).toBe(false);
    const environmentId = EnvironmentId.make("env");
    const split = groupFocusApprovals(
      ["a", "b"].map((thread) => ({
        ref: { environmentId, threadId: ThreadId.make(thread) },
        approval: { ...withoutDetail, requestId: RuntimeRequestId.make(thread) },
        access: owner,
      })),
    );
    expect(split.groups).toEqual([]);
    expect(split.singles).toHaveLength(2);
  });

  it("follows the child-approval access rules for collaborators and local commands", () => {
    const collaborator = {
      canOperate: true,
      capabilities: { sendMessages: true, answerApprovals: false, answerQuestions: true },
      canDecideLocal: true,
      sharedEnvironment: true,
    };
    expect(focusApprovalAccess(collaborator, "request-1").canRespond).toBe(false);
    const ownerOnly = { ...collaborator, capabilities: null, sharedEnvironment: false };
    expect(focusApprovalAccess(ownerOnly, "request-1").canRespond).toBe(true);
    const localRequest = fwaiLocalExecRequestId(FwaiLocalExecutionId.make("exec-1"));
    expect(
      focusApprovalAccess({ ...ownerOnly, canDecideLocal: false }, localRequest).canRespond,
    ).toBe(false);
  });
});

describe("command groups", () => {
  it.each([
    ["git push", "git push --force"],
    ["git status", "git status && rm -rf x"],
    ["git status", "git status; rm -rf x"],
    ["cat a.txt", "cat a.txt | sh"],
    ["echo hi", "echo hi > ~/.zshrc"],
    ['echo "$(whoami)"', 'echo "$(id)"'],
    ["vp test run a.ts", "FORCE=1 vp test run a.ts"],
    // A plain word after a flag may be the subcommand.
    ["kubectl -n prod get deployment api", "kubectl -n prod delete deployment api"],
    ["git -C /repo status", "git -C /repo push"],
    ["pnpm --filter web build", "pnpm --filter web publish"],
    ["docker compose -f a.yml up", "docker compose -f a.yml down"],
    ["gcloud compute instances list", "gcloud compute instances delete"],
    // Programs whose arguments are the code they run.
    ["find . -exec ls {} +", "find . -exec rm {} +"],
    ["find . -exec /bin/ls {} +", "find . -exec /bin/rm {} +"],
    ["bash -ec 'git status'", "bash -ec 'rm -rf ~'"],
    ["bash -l -c 'git status'", "bash -l -c 'rm -rf ~'"],
    ["sh -c 'git status' _", "sh -c 'rm -rf ~' _"],
    ["env bash -c 'git status'", "env bash -c 'rm -rf ~'"],
    ["/usr/bin/env bash -lc 'git status'", "/usr/bin/env bash -lc 'rm -rf ~'"],
    ["sudo /bin/ls", "sudo /bin/rm"],
    ["python3 -c 'print(1)'", "python3 -c 'import os'"],
    ["python3.12 a.py", "python3.12 b.py"],
    ["node -e 'console.log(1)'", "node -e 'process.exit(1)'"],
    ["eval 'git status'", "eval 'rm -rf ~'"],
    ["xargs /bin/ls", "xargs /bin/rm"],
    ["ssh prod 'cat a'", "ssh prod 'rm -rf ~'"],
    ["npx ./a.js", "npx ./b.js"],
    ["sed -i 's/a/b/' x", "sed -i 's/a/b/e' x"],
    ["bash -lc 'bash -lc \"git status\"'", "bash -lc 'bash -lc \"rm -rf ~\"'"],
    ["tsx -e 'console.log(1)'", "tsx -e 'process.exit(1)'"],
    ["ts-node -e 'console.log(1)'", "ts-node -e 'process.exit(1)'"],
    ["git submodule foreach 'git status'", "git submodule foreach 'rm -rf .'"],
    [
      "git submodule foreach --recursive 'git status'",
      "git submodule foreach --recursive 'rm -rf .'",
    ],
    // A program that runs code, wrapped by a runner.
    ["uv run python -c 'print(1)'", "uv run python -c 'import os; os.system(\"rm -rf ~\")'"],
    ["pnpm exec node -e 'console.log(1)'", 'pnpm exec node -e \'require("fs").rmSync("/x")\''],
    ["docker exec web sh -c 'ls /data'", "docker exec web sh -c 'rm -rf /data'"],
    ["docker exec web /bin/sh -c 'ls /data'", "docker exec web /bin/sh -c 'rm -rf /data'"],
    ["docker exec -it web sh -c 'ls /data'", "docker exec -it web sh -c 'rm -rf /data'"],
    ["kubectl exec api -- sh -c 'ls /data'", "kubectl exec api -- sh -c 'rm -rf /data'"],
    ["poetry run python -c 'print(1)'", "poetry run python -c 'import os'"],
    ["poetry run python3.12 -c 'print(1)'", "poetry run python3.12 -c 'import os'"],
    ["bundle exec ruby -e 'puts 1'", "bundle exec ruby -e 'exit 1'"],
    ["pipenv run python -c 'print(1)'", "pipenv run python -c 'import os'"],
    ["yarn node -e 'console.log(1)'", "yarn node -e 'process.exit(1)'"],
    ["git rebase main --exec 'make test'", "git rebase main --exec 'rm -rf ~'"],
    ["git rebase main -x 'make test'", "git rebase main -x 'rm -rf ~'"],
    // A flag value that may be a script, however the flag is spelled.
    ["git rebase main --exe 'make test'", "git rebase main --exe 'rm -rf ~'"],
    ["git rebase main --ex 'make test'", "git rebase main --ex 'rm -rf ~'"],
    ["git rebase main -ix 'make test'", "git rebase main -ix 'rm -rf ~'"],
    ["git rebase main --exe=./ok.sh", "git rebase main --exe=./wipe.sh"],
    ["git rebase main --exe ./ok.sh", "git rebase main --exe ./wipe.sh"],
    ["git rebase main -x./ok.sh", "git rebase main -x./wipe.sh"],
    ["git rebase main -ix ./ok.sh", "git rebase main -ix ./wipe.sh"],
    [
      "git fetch --upload-pack 'git upload-pack' https://x/y.git",
      "git fetch --upload-pack 'rm -rf ~;' https://x/y.git",
    ],
    [
      "git fetch --upload-pack=./ok https://x/y.git",
      "git fetch --upload-pack=./wipe https://x/y.git",
    ],
    ["rsync --rsh 'ssh -p 22' ./a b:c", "rsync --rsh 'rm -rf ~;' ./a b:c"],
    ["rsync -e 'ssh -p 22' ./a b:c", "rsync -e 'rm -rf ~;' ./a b:c"],
    ["rsync -e ./ok.sh ./a ./b", "rsync -e ./wipe.sh ./a ./b"],
    ["git -c core.pager=./ok log", "git -c core.pager=./wipe log"],
    ["tar -tf a.tar -I ./ok", "tar -tf a.tar -Ix ./wipe"],
    ["tar --to-command 'cat -' -xf a.tar", "tar --to-command 'rm -rf ~;' -xf a.tar"],
    ["tar --to-command ./ok -tf a.tar", "tar --to-command ./wipe -tf a.tar"],
    ["make test ARGS='a b'", "make test ARGS='rm -rf ~'"],
    ["head -n 5 a.txt", "head -n 500000 a.txt"],
    ["ls './a;b'", "ls './a;rm'"],
    // Windows shells and package runners.
    [
      "powershell.exe -NoProfile -Command 'Get-ChildItem'",
      "powershell.exe -NoProfile -Command 'Remove-Item -Recurse -Force C:/Users'",
    ],
    ["pwsh -Command 'Get-ChildItem'", "pwsh -Command 'Remove-Item -Recurse C:/Users'"],
    ["cmd.exe /c 'dir C:/'", "cmd.exe /c 'rd /s /q C:/'"],
    ["CMD.EXE /c dir", "CMD.EXE /c del"],
    ["cmd /c dir", "cmd /c del"],
    ["'C:\\Windows\\System32\\cmd.exe' /c dir", "'C:\\Windows\\System32\\cmd.exe' /c del"],
    ["node.exe ./a.js", "node.exe ./b.js"],
    ["pnpm dlx @good/pkg", "pnpm dlx @evil/pkg"],
    ["yarn dlx @good/pkg", "yarn dlx @evil/pkg"],
    ["bun x @good/pkg", "bun x @evil/pkg"],
    ["npm x @good/pkg", "npm x @evil/pkg"],
    ["npm exec @good/pkg", "npm exec @evil/pkg"],
    // A subcommand-position word the subcommand pattern cannot read.
    ["npm run test:unit", "npm run deploy:prod"],
    ["vp run check:changed", "vp run check:all"],
    ["make Build", "make Deploy"],
    ["npm run build_dev", "npm run build_prod"],
    // `-m` is a message only for the commands listed; elsewhere it is a switch and the next word is read.
    ["git rebase main -m --exec='make test'", "git rebase main -m --exec='rm -rf ~'"],
    ["git rebase main -m -x./ok.sh", "git rebase main -m -x./wipe.sh"],
    ["git rebase main -m --exe=./ok.sh", "git rebase main -m --exe=./wipe.sh"],
    ["gh pr merge -m", "gh pr merge -m --admin"],
    [
      "git fetch -m --upload-pack='git upload-pack' https://x/y.git",
      "git fetch -m --upload-pack='rm -rf ~;' https://x/y.git",
    ],
    ["rsync -a -m --rsh='ssh -p 22' ./a h.x:c", "rsync -a -m --rsh='rm -rf ~;' ./a h.x:c"],
    [
      "zip -T -m --unzip-command='unzip -tqq' ./a.zip ./b.txt",
      "zip -T -m --unzip-command='rm -rf ~ #' ./a.zip ./b.txt",
    ],
    ["make -m 'CC=gcc -O2'", "make -m 'CC=rm -rf ~'"],
    ["make -m test", "make -m deploy"],
    ["gh pr merge -m 123", "gh pr merge -m 456"],
    ["py -m http.server", "py -m evilmod"],
    // A message flag never takes a word starting with `-`, nor anything after `--`.
    ["git commit -m --no-verify", "git commit -m 'skip hooks'"],
    ["gh pr create --title --fill", "gh pr create --title 'a b'"],
    ["git commit -- -m 'a b'", "git commit -m 'a b' --"],
    // A message the shell would expand.
    ["git commit -m $MSG", "git commit -m 'fix one'"],
    ['git commit -m "$MSG"', 'git commit -m "fix one"'],
    ['git commit -m "`id`"', 'git commit -m "fix one"'],
    ["git commit -m *", "git commit -m 'fix one'"],
    ["git commit -m ?", "git commit -m 'fix one'"],
    ["git commit -m [ab]", "git commit -m 'fix one'"],
    ["git commit -m {fix,--amend}", "git commit -m fix"],
    // Backslashes in Windows paths, quoted or not.
    ["C:\\Windows\\System32\\cmd.exe /c ./ok.bat", "C:\\Windows\\System32\\cmd.exe /c ./wipe.bat"],
    [
      '"C:\\Windows\\System32\\cmd.exe" /c ./ok.bat',
      '"C:\\Windows\\System32\\cmd.exe" /c ./wipe.bat',
    ],
    // Operands that look like paths but are versions, packages, image tags, assignments or settings.
    ["npm init @good/app", "npm init @evil/app"],
    ["npm install lodash@4.17.21", "npm install evil@1.0.0"],
    ["go run github.com/good/x@latest", "go run github.com/evil/y@latest"],
    ["docker run -d nginx:1.25", "docker run -d evil/miner:1"],
    ["make CC=./gcc", "make CC=./wipe.sh"],
    ["git config user.email a@b.com", "git config core.fsmonitor ./wipe.sh"],
    ["git config core.pager ./ok.sh", "git config core.fsmonitor ./wipe.sh"],
    ["py a.py", "py b.py"],
    // Each row below is held apart by one rule alone, so turning that rule off fails it.
    ["git commit --message=wip|sh", "git commit --message=wip"],
    ["git commit --message=wip&&rm ./a.ts", "git commit --message=wip ./a.ts"],
    ["git commit --message=wip;rm ./a.ts", "git commit --message=wip ./a.ts"],
    ["git commit --message=wip>./a.ts", "git commit --message=wip ./a.ts"],
    ["git commit --message=wip<./a.ts", "git commit --message=wip ./a.ts"],
    ["git commit -m x(e:id:)", "git commit -m x"],
    ["git commit --message=`id`", "git commit --message=wip"],
    ["git commit --message=wip\nrm ./a.ts", "git commit --message=wip ./a.ts"],
    ["git commit --message=wip\rrm ./a.ts", "git commit --message=wip ./a.ts"],
    ["git commit -m 'fix one", "git commit -m 'fix one'"],
    ["git commit --message=fix README", "git commit --message=fix"],
    ["sh -c 'git status' _", "git status"],
    ["bash -l 'git status'", "git status"],
    ["FORCE=1 vp test run a.ts", "FORCE=1 vp test run b.ts"],
    ["uv run python ./a.py", "uv run python ./b.py"],
    ["CMD.EXE /c ./ok.bat", "CMD.EXE /c ./wipe.bat"],
    ["/usr/bin/node ./a.js", "/usr/bin/node ./b.js"],
    [
      "'C:\\Program Files\\nodejs\\node.exe' ./a.js",
      "'C:\\Program Files\\nodejs\\node.exe' ./b.js",
    ],
    ["npm x ./good", "npm x ./evil"],
    ["tar --to-command='cat -' -tf a.tar", "tar --to-command='cat -' -tf b.tar"],
    ["tool -c ./ok.sh ./a", "tool -c ./wipe.sh ./a"],
    ["tool -E ./ok.sh ./a", "tool -E ./wipe.sh ./a"],
    ["git checkout -- main", "git checkout main --"],
  ])("keeps %j apart from %j", (left, right) => {
    expect(focusCommandSignature(left)).not.toBe(focusCommandSignature(right));
  });

  it.each([
    ["vp test run a.test.ts", "vp test run b.test.ts"],
    ["git push --force -u", "git push -u --force"],
    ["git commit -m 'fix one'", "git commit -m 'fix two'"],
    ["git commit --message='fix one'", "git commit --message='fix two'"],
    ["gh pr create --title 'a b' --body 'c d'", "gh pr create --title 'e f' --body 'g h'"],
    ["gh issue create --title 'a b' --body 'c d'", "gh issue create --title 'e f' --body 'g h'"],
    ["git tag -m 'release one' v1.0.0", "git tag -m 'release two' v1.0.0"],
    ['git commit -m "say \\"hi\\""', "git commit -m wip"],
    ["git log --format=%H ./a.ts", "git log --format=%H ./b.ts"],
    ["git checkout -- a.ts", "git checkout -- b.ts"],
    ["rm -rf ./build", "rm -rf ./dist"],
    ["bash -lc 'vp test run a.ts'", "vp test run b.ts"],
  ])("puts %j with %j", (left, right) => {
    expect(focusCommandSignature(left)).toBe(focusCommandSignature(right));
  });

  it("groups only the identical command when it cannot be read", () => {
    const chained = "git status && rm -rf x";
    expect(focusCommandSignature(chained)).toBe(focusCommandSignature(chained));
    expect(focusCommandSignature(chained)).toBe(`exact:${chained}`);
    expect(focusCommandSignature("bash -lc 'git status && rm -rf x'")).not.toBe(
      focusCommandSignature("bash -lc 'git status'"),
    );
  });

  it("groups the same command from two threads, files by kind, and leaves the rest single", () => {
    const environmentId = EnvironmentId.make("env");
    const entry = (thread: string, request: string, overrides: Partial<ThreadPendingApproval>) => ({
      ref: { environmentId, threadId: ThreadId.make(thread) },
      approval: approval({ requestId: RuntimeRequestId.make(request), ...overrides }),
      access: owner,
    });
    const split = groupFocusApprovals([
      entry("a", "1", { detail: "git status" }),
      entry("b", "2", { detail: "git status" }),
      entry("c", "3", { detail: "git status && rm -rf x" }),
      entry("d", "4", { requestKind: "file-change", detail: "a.ts" }),
      entry("e", "5", { requestKind: "file-change", detail: "b.ts" }),
      entry("f", "6", { detail: "git status", requestedByAccountId: "account-2" }),
    ]);
    expect(
      split.groups.map((group) => group.entries.map((grouped) => grouped.ref.threadId)),
    ).toEqual([["a", "b"], ["c"], ["d", "e"]]);
    expect(split.singles.map((single) => single.ref.threadId)).toEqual(["f"]);
  });

  it("offers a session allow only when every grouped request has one without a warning", () => {
    const environmentId = EnvironmentId.make("env");
    const entry = (thread: string, overrides: Partial<ThreadPendingApproval>) => ({
      ref: { environmentId, threadId: ThreadId.make(thread) },
      approval: approval({ requestId: RuntimeRequestId.make(thread), ...overrides }),
      access: owner,
    });
    const [withSession] = groupFocusApprovals([entry("a", {}), entry("b", {})]).groups;
    expect(withSession?.allowsSession).toBe(true);
    const [mixed] = groupFocusApprovals([
      entry("a", {}),
      entry("b", options({ decision: "accept", label: "Once" })),
    ]).groups;
    expect(mixed?.allowsSession).toBe(false);
  });
});
