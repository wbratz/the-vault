# Obsidian

**Does:** adds a the-vault to an Obsidian vault you already use. The agent can search and read your notes, and everything it writes stays in one new folder.

**Prevents:** starting a second knowledge base beside the notes you already keep, or an agent rewriting them.

```bash
npm i -g the-vault
the-vault init --obsidian ~/MyVault --hooks --schedule
```

## What changes in your vault

One new folder, `the-vault/`. No other file is created, changed, moved or renamed. Your plugins, themes, folders and templates stay as they are. No git repository is made, and `git.commit` starts as `false`, so it doesn't compete with a sync plugin. If you turn it on and your notes are already a git repository, it commits only `the-vault/`'s own files and never pulls or pushes.

To remove it: `the-vault schedule --uninstall` and `the-vault install --remove`, then delete the folder.

## Who writes where

| | Your notes | `the-vault/` |
|---|---|---|
| **Search and session start** | read | read |
| **The nightly loop** | read | read and write |
| **The agent in a session** | reads; edits one only when you ask it to | reads and writes |

The first two rows are enforced by the code: every folder the-vault writes to must be inside `the-vault/`, and a link in there that leads out makes it refuse to run. The last is a rule the agent is given at every session start: it can still edit a file if it goes against the rule, as it could without the-vault.

If a note looks wrong or out of date, the suggestion goes to `the-vault/proposed.md` and you decide. The nightly loop does the same when a page it keeps disagrees with one of your notes, with both sentences quoted.

## What it understands

- **A note's name.** The file name is the title, and `aliases` count as other titles. Asking for a note by either finds it first.
- **Tags**, from properties and from the text (`#billing/retries`).
- **`[[links]]`**, with headings, blocks, display text and folders. A link from your notes to one of its pages counts, so that page isn't reported as an orphan. A broken link on one of its own pages is reported. Your notes are never linted.
- **Links back.** A page it keeps gets a "See also" list of `[[links]]` to your notes that it names or that cover the same ground, so its pages show up in your graph and backlinks. Daily notes are left out of this.

A session started anywhere inside the Obsidian vault uses it. With the global hooks, so does every other project.

Rules that fire on an edit or a command ([file triggers](file-triggers.md)) are read from pages in `the-vault/` only. A rule in one of your notes is found by search.

## What stays out

- Folders and notes you name when setup asks, with `--exclude "Folder name, Other folder"`, or in `the-vault/vault.yaml`:

  ```yaml
  notes:
    path: ..
    exclude: ["Templates", "Journal", "Work/HR"]
  ```

  Keeping a note out later doesn't remove a quote already filed in `proposed.md`: delete that entry yourself.

  A bare name matches a folder or note of that name at any depth. A name with a slash is a path from the top, so `/Archive` is only the one at the top. Case and accents' Unicode form don't matter.
- What Obsidian already sets aside: the templates folder (core and Templater) and plain paths in its "Excluded files" setting. `init` copies these into `exclude` once, and prints any pattern it can't copy (a regular expression, part of a name).
- `.obsidian`, `.trash` and other dot folders, symbolic links, folders it may not open, Excalidraw drawings, files over 1 MB, and anything that isn't Markdown.

`init` stops if an `--exclude` name matches nothing, and `the-vault doctor` warns about one later, because a typo there would leave a private folder readable.

**Exclude keeps notes out of search and out of the nightly loop. It is not a lock:** an agent with file access can still open a file by its path. A note that isn't kept out can still name one that is. What search returns is sent to the model, and the nightly comparison sends pairs of a page and a note.

## Limits

- Search reads every note each time: about half a second for 5,000 notes on the author's laptop.
- Canvas files, Dataview results and embedded content are not read. A Dataview field is plain text.
- Search splits words at spaces and punctuation, so in a language written without spaces it finds a whole name or phrase, not a word inside one.
- `the-vault install --host codex` writes `.codex/hooks.json` in the folder you run it from. Run it in `the-vault/` or in a project, or pass `--global`.
- With a synced folder, let one computer run the nightly loop.
- The notes setting is read-only by design. There is no option to let the loop edit your notes.
