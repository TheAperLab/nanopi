# NanoPi for Visual Studio

The VSIX installs on x64 Visual Studio 2022 version 17.14 and later. Open a
solution or use **File > Open > Folder**, then select **View > NanoPi**.

The dialogue runs in a native WPF tool window. It shares the Web UI's palette,
English strings, greetings, and Markdown grammars and themes. The tool window
has the Web UI's responsive navigation, transcript, composer, model sheet,
usage display, and in-chat cards. Conversation history and provider credentials
are shared with the nanopi CLI. Windows text rendering determines the final
glyph metrics.

## CLI and editor settings

The VSIX ships a plugin-SKU `nanopi.js` and runs it through `node` (Node.js 24
or newer on `PATH`) by default. Set a different executable in **Tools > Options
> NanoPi > General**; without a custom path it falls back to `nanopi` on `PATH`
(including the Windows npm shim `nanopi.cmd`) when the bundle is absent.

The daemon starts in the solution directory or open folder. Chat and inline
completion share it. Inline suggestions appear after a typing pause when a
completion model is available. Press **Tab** to insert or **Esc** to dismiss.
The inline completion switch is in the same Options page. The selection and
credentials for the completion model belong to nanopi's `completion.model`
setting, as described in the [completion docs](../../packages/coding-agent/src/inline-completion/README.md).
To use a ChatGPT or Devin subscription, sign in under **Settings > Models**
in the NanoPi pane and set `"completion": { "model": "openai" }` or
`"completion": { "model": "devin" }` in `.nanopi/settings.json`.

The sidebar's **Terminal** tab opens the Web UI scratch terminal protocol in a
WPF pane. It keeps command history and output in the pane. On Windows, commands
use PowerShell when `SHELL` is unset. The sidebar's **Files** tab opens an
expandable workspace tree with Markdown preview and text editing. In
**Settings > Models**, you can sign in, add or edit provider accounts, discover
models, and manage the models on each account.

Choose **View > NanoPi Terminal** to open an interactive command prompt with
the workspace and editor context. The extension sets
`NANOPI_IDE_ENDPOINT` only for nanopi's daemon and the terminals it launches.
The listener publishes workspace-relative open files, the active file, the
caret and up to 2,000 characters of selection over loopback. Closing the chat
releases its claim on the daemon. Completion and any terminal launched by the
extension can keep the workspace channel alive.

## Review changes

File approval cards show the patch received from nanopi. **View in editor**
opens it in Visual Studio's native diff control with a read-only left side and
an editable draft on the right. **Approve changes** or **Ctrl+S** answers the
pending card. The daemon writes the approved revision after checking that the
file still matches the snapshot. **Deny** preserves an edited draft in an
unsaved window.

## Editor and terminal context

Select code and press **Ctrl+L** or right-click and choose **NanoPi: Add
Selection to Chat** to queue the selection in the chat composer. **Ctrl+Alt+M**
or **NanoPi: Comment for Selection** adds an editable comment draft for the
selection. Queued selections, terminal output and comments appear as cards
above the composer. You can remove any card and edit the text of a comment.
The cards used in a message clear once the server accepts it.

In the sidebar **Terminal** tab, **Add to chat** queues the latest command's
working directory, command line, exit code and the last 8,000 characters of
output. Typing `@terminal` in a chat message attaches that same snapshot
automatically.

## Build and install

The [Build Visual Studio VSIX](../../.github/workflows/build-visual-studio.yml)
workflow runs on `windows-2022` for PRs that touch the extension and can be
started manually from GitHub Actions. It exports the shared Web UI assets
before compiling the VSIX. Download its
`nanopi-visual-studio-vsix` artifact and open `nanopi-visual-studio.vsix` with
Visual Studio's VSIX Installer.

To verify an installed extension, open a solution, select an available model,
send a turn with a fenced code block, and switch to a second conversation while
the first streams. Compare the native chat to the Web UI at wide and narrow
widths with the same theme. Check that code can be copied, a scratch terminal
command completes in the pane, and a provider's discovered models can be
added from settings. Try
typing in a workspace file to accept an inline suggestion. For approval, review
a proposed edit in the diff, adjust the right side, and approve. Confirm that
the CLI wrote the edited revision. Run nanopi in **NanoPi Terminal** to check
that the active file and selection reach the CLI.
