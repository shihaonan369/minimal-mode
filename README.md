# pi-minimal-mode

Task-oriented minimal tool rendering for the [Pi coding agent](https://github.com/earendil-works/pi).

Every tool call in a run shares one collapsible tree. The current step animates in place, errors and warnings stay under their owning node instead of separate blocks, and thinking uses the same activity heading. Full native arguments, diffs and results are one click (or `Ctrl+O`) away.

## Install

```bash
pi install git:github.com/shihaonan369/minimal-mode
```

Or try it once without adding it to settings:

```bash
pi -e https://github.com/shihaonan369/minimal-mode
```

Update with `pi update --extensions`, remove with `pi remove git:github.com/shihaonan369/minimal-mode`.

## What it does

- **One tree per run.** `read`, `bash`, `edit`, `write`, `find`, `grep`, `ls` and `codemode` render into a single `┆ Tools` tree that opens by default. Each call shows its own status, elapsed time and notices.
- **Task titles.** The calling model supplies a short `description` on each call, used as the title. No extra model request or language-specific prompt is needed; old calls without one still render.
- **Errors where they belong.** A failed call keeps its error under its own node; successful calls keep truncation and limit warnings visible without a second result row.
- **Live content under the active heading.** While reasoning streams, `┆ Thinking ▾` shows the newest lines of the reasoning (cut inside a code fence is reopened/closed so it still renders). While a tool runs, its row shows the call's input (command, path, pattern, code) and, for tools that stream partial output such as `bash`, the newest output lines. When the step finishes, that window folds away.
- **Thinking in the same visual language.** Finished reasoning folds to `┆ Thinking ▸`. Messages are never rewritten.
- **Native details on demand.** Ctrl+O (or a click) swaps the tree for Pi's complete built-in arguments, diffs and result view; Ctrl+O also unfolds complete reasoning blocks.
- **Zero behavior change.** Execution, result schemas, prompt metadata and argument preparation remain those of Pi's built-in tools. Only the presentation changes.

## Behavior notes

- The tree replaces the default per-call shell for the grouped tools, and Pi's working indicator is hidden while a run is active: status lives on each tool row, not in the footer.
- It is active only in the interactive TUI. `rpc`, `json` and `print` modes are untouched.
- `codemode` keeps its raw-JavaScript schema and execution. Only its view changes.
- Confirmations still go through Pi's normal prompt; while waiting, the active row shows `Waiting`.
- The live reasoning window and the folded `┆ Thinking ▸` heading need Pi's thinking blocks set to **visible** (`Ctrl+T`). With thinking hidden, Pi draws every thinking block as one shared static label, which an extension can only swap globally, so no live content can be attached to a single block.

## Development

```bash
node --test test/minimal-mode.test.mjs
```

The tests use the locally installed Pi (`which pi`) to load the real extension and renderers. Set `PI_PACKAGE_DIR` to point at a different Pi checkout.

## License

MIT
