import type { Box } from "../providers/index.ts";
import { checkoutRoot, clonedPath, quote, root, runProgram, t3DataDir } from "./runtime.ts";

/**
 * Says what on a VM would be lost if it were deleted now, or "clear". Only work git can prove is on a remote counts as
 * safe, so whatever it cannot read, reach or place keeps the VM:
 * - every repository, worktree and submodule in the checkouts, T3's worktrees and the home folder has nothing
 *   uncommitted, and no merge, rebase or stash under way;
 * - every commit a branch or HEAD there reaches is on a remote, fetched now, and every tag too. T3's own checkpoints
 *   (`refs/t3`) are copies of the worktree and do not count. Remote branches deleted since, as after a merge, still do;
 * - no other files are in the checkouts' folder, and none in the home folder since the clone (`cloned`).
 * Files git ignores, temporary folders and hidden folders in the home folder do not count.
 */
export const unsavedProgram = (workspace = checkoutRoot, t3 = t3DataDir, env = `${root}/env`, cloned = clonedPath) => `. ${quote(env)}
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0
keep() { printf '%s' "$1"; exit 0; }
workspace=${quote(workspace)}
cloned=${quote(cloned)}
[ -f "$cloned" ] || keep "VM Bridge cannot tell when its repository was cloned."
shopt -s nullglob dotglob
for entry in "$workspace"/*; do
  name="\${entry##*/}"
  case "$name" in .vmbridge|lost+found) continue ;; esac
  [ -e "$entry/.git" ] || keep "$name in $workspace is in no repository."
done
if [ "$HOME" != "$workspace" ]; then
  newer="$(find "$HOME" -mindepth 1 -maxdepth 1 ! -name '.*' ! -path "$workspace" -newer "$cloned")" || keep "VM Bridge cannot read the home folder."
  newer="\${newer%%$'\\n'*}"
  [ -z "$newer" ] || keep "\${newer##*/} in the home folder is in no repository."
fi

# Not inside node_modules, whose packages can bring a .git of their own.
found="$(
  find "$workspace" -path "$workspace/.vmbridge" -prune -o -name node_modules -prune -o -name .git -print -prune
  [ ! -d ${quote(`${t3}/worktrees`)} ] || find ${quote(`${t3}/worktrees`)} -name node_modules -prune -o -name .git -print -prune
  find "$HOME" -mindepth 1 \\( -path "$HOME/.*" ! -name .git -o -path "$workspace" -o -name node_modules \\) -prune -o -name .git -print -prune
)" || keep "VM Bridge cannot read every folder."
mapfile -t dirs <<< "$found"
[ -n "\${dirs[0]}" ] || keep "VM Bridge found no repository."

declare -A seen fetched
for ((i = 0; i < \${#dirs[@]}; i++)); do
  dir="\${dirs[i]%/.git}"
  [ -z "\${seen[$dir]:-}" ] || continue
  seen[$dir]=1
  name="\${dir##*/}"
  status="$(git -C "$dir" status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null)" || keep "git cannot read $name."
  [ -z "$status" ] || keep "$name has changes that are not committed."
  # Files git was told not to look at.
  hidden="$(git -C "$dir" ls-files -v 2>/dev/null | awk '/^[a-zS]/ { n++ } END { print n + 0 }')" || keep "git cannot read $name."
  [ "$hidden" = 0 ] || keep "$name has files git does not check for changes."
  own="$(git -C "$dir" rev-parse --absolute-git-dir 2>/dev/null)" || keep "git cannot read $name."
  for state in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG; do
    [ ! -e "$own/$state" ] || keep "$name is in the middle of a merge or rebase."
  done

  common="$(cd "$dir" && cd "$(git rev-parse --git-common-dir)" && pwd -P)" || keep "git cannot read $name."
  [ -z "\${fetched[$common]:-}" ] || continue
  fetched[$common]=1
  others="$(git -C "$dir" worktree list --porcelain 2>/dev/null)" || keep "git cannot read $name."
  while IFS= read -r line; do
    case "$line" in "worktree "*) other="\${line#worktree }"; [ ! -e "$other/.git" ] || dirs+=("$other/.git") ;; esac
  done <<< "$others"
  if git -C "$dir" rev-parse -q --verify refs/stash >/dev/null 2>&1; then keep "$name has stashed changes."; fi

  remotes="$(git -C "$dir" remote 2>/dev/null)" || keep "git cannot read $name."
  [ -n "$remotes" ] || keep "$name has no remote, so nothing in it is pushed."
  pushed=()
  tags=""
  while IFS= read -r remote; do
    url="$(git -C "$dir" remote get-url "$remote" 2>/dev/null)" || keep "git cannot read $name."
    case "$url" in
      *localhost*|*127.0.0.1*) keep "$name pushes to this VM itself." ;;
      https://*|ssh://*|*@*:*) ;;
      *) keep "$name pushes to this VM itself." ;;
    esac
    # Not pruned: a branch deleted on the remote after its merge was pushed all the same.
    timeout 120 git -C "$dir" -c fetch.prune=false -c "remote.$remote.prune=false" fetch --quiet --no-tags --no-recurse-submodules "$remote" >/dev/null 2>&1 ||
      keep "$name could not be compared with its remote."
    tags+="$(timeout 60 git -C "$dir" ls-remote --tags "$remote" 2>/dev/null)"$'\\n' || keep "$name could not be compared with its remote."
    pushed+=("--remotes=$remote")
  done <<< "$remotes"
  ahead="$(git -C "$dir" rev-list --max-count=1 --exclude='refs/t3/*' --exclude='refs/tags/*' --all --not "\${pushed[@]}" 2>/dev/null)" || keep "git cannot read $name."
  [ -z "$ahead" ] || keep "$name has commits that are not pushed."
  mine="$(git -C "$dir" for-each-ref --format='%(objectname)%09%(refname)' refs/tags 2>/dev/null)" || keep "git cannot read $name."
  while IFS= read -r tag; do
    [ -z "$tag" ] || [[ $'\\n'"$tags" == *$'\\n'"$tag"$'\\n'* ]] || keep "$name has a tag that is not pushed."
  done <<< "$mine"
done
printf clear`;

/** What on a VM would be lost if it were deleted now, in a sentence. Null when nothing would. Throws when it cannot tell. */
export async function unsavedWork(box: Box): Promise<string | null> {
  const answer = (await runProgram(box, unsavedProgram(), "Checking for work that is not pushed", 10 * 60_000)).trim();
  if (answer === "clear") return null;
  return answer || "VM Bridge could not check it.";
}
