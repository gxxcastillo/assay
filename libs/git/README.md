# @assay/git

What a Git work tree says about a chosen set of files: the checked-out commit, which of the files differ from it, their digests now, and what a commit holds of them. Adapters use it to record which version of a scorer produced a result, and to ask whether two commits hold the same bytes of it.

```ts
import { GitStateError, openGitObjects, readFileState, repositoryRoot } from "@assay/sdk";

const repository = repositoryRoot("/path/inside/the/work/tree"); // the work-tree root

try {
  const state = readFileState(repository, ["src/check.ts", "data/bank.json"]);
  // { commit, dirty, changedPaths (sorted), files: { [path]: sha256 hex } }
} catch (error) {
  if (error instanceof GitStateError) {
    // Git or a file could not say; error.message names the git command, the repository and what Git wrote
  }
}

const objects = openGitObjects(repository);
objects.commit("ABC1234"); // the full lower-case id, or undefined
objects.blob(commit, "src/check.ts"); // the file's blob id at the commit, or undefined
objects.digest(commit, "src/check.ts"); // the SHA-256 (hex, no prefix) of the file's bytes at the commit, or undefined
```

## What it will not do

- It never finds a repository. Every function takes the work-tree root from its caller; `repositoryRoot` only normalizes a directory the caller names. Nothing is inferred from the working directory, a project, or this checkout.
- It never runs a shell. Git is spawned with an argument array and `--literal-pathspecs`, so a file name with a leading `-` or `:`, a space, a newline, `*`, `[` or pathspec magic selects exactly the file of that name.
- It decides nothing. It reports facts; whether two commits' files make two scorers interchangeable is for the project to say.

## Behavior to know

- `readFileState` reads fresh on every call. It refuses a repository whose HEAD is not a 40-digit id (a SHA-256 repository), and any selected file that cannot be read, so a deleted file always ends in a `GitStateError`. Unselected changes are ignored, so an empty selection is always clean (`dirty: false`, no changed paths, `files: {}`) whatever else changed in the work tree; a selected file that is modified, staged, deleted or untracked is in `changedPaths`.
- Commit ids passed to the lookups are 7 to 40 hex digits or 64, in either case, and are lower-cased before Git sees them; anything else answers `undefined` without running Git.
- A lookup remembers an answer Git gave, per `openGitObjects` instance, and never remembers an answer it could not give, so it is asked again next time. Nothing runs until a lookup is called.
- Error messages are not redacted: they name the repository path and Git's own message.

## Tests

`test/` makes temporary repositories with invented files and file names, including a SHA-256 repository when this machine's Git can make one.
