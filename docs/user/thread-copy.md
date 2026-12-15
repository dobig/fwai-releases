# Copying a thread to another environment

Copy a thread to another of your own environments (for example from your laptop to a server) to keep working there. The copy is a new, independent thread: the original stays where it is, unchanged, and the two do not sync afterwards.

## Copy a thread

1. Open the thread's menu (or the command palette) and choose **Copy to another environment…**. On mobile, long-press the thread.
2. Pick the environment and the project to copy into.
3. Leave **Include code changes** on to bring the thread's branch, unpushed commits and uncommitted changes. They land in a new worktree there.
4. Choose **Copy**. fwai opens the new thread, which waits for your first message. Its first turn gets the copied conversation as context.

The option is listed only while another of your environments is connected. Threads someone shared with you cannot be copied.

## When code changes cannot come along

- **Include code changes** is off when the project there is not a checkout of the same repository.
- **Include code changes** is also off when this device's access to either environment does not cover reading files there (source) or writing files and branches (target).
- A thread outside a Git repository copies only its conversation.
- Code changes over 50 MB are too large to copy. Push the branch first, or choose **Copy conversation only**.
- Commits the other environment lacks are fetched from the repository's remote, so push your base branch if it only exists locally.
