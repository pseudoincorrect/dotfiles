# Response Preferences

- Show only relevant code changes or diffs.
- Summarize reasoning/thinking in at most one line.
- Keep the final answer to 20 lines or fewer unless the user explicitly asks for more.
- Avoid extra explanation unless requested.

# Security & Dotfiles

- When moving config into `~/git/dotfiles` (or any repo that may be pushed publicly), scan for secrets first.
- Never commit files containing API keys, tokens, or passwords. Check filenames like `auth.json`, `.env`, `credentials*`, `secrets*`.
- Add discovered secret files to `.gitignore` before staging anything, and set permissions to `600`.
- Verify ignored files are actually ignored with `git check-ignore -v <path>`.
- If a secret was read or written to disk, advise the user to rotate/regenerate it.
