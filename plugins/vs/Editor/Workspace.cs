using System;
using System.Collections.Generic;
using System.ComponentModel.Composition;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using EnvDTE;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Threading;
using Microsoft.VisualStudio.Workspace.VSIntegration.Contracts;

namespace Nanopi.VisualStudio.Editor;

internal sealed class EditorSelection
{
    public EditorSelection(string path, int startLine, int endLine, string text, bool truncated)
    {
        Path = path;
        StartLine = startLine;
        EndLine = endLine;
        Text = text;
        Truncated = truncated;
    }

    public string Path { get; }
    public int StartLine { get; }
    public int EndLine { get; }
    public string Text { get; }
    public bool Truncated { get; }
}

[Export]
[PartCreationPolicy(CreationPolicy.Shared)]
internal sealed class Workspace
{
    private readonly IServiceProvider services;
    private readonly Dictionary<IWpfTextView, ITextDocument> editors = new();
    private readonly List<System.Diagnostics.Process> terminals = new();
    private readonly DispatcherTimer changes;
    private readonly JoinableTaskCollection joinableTasks;
    private SolutionEvents? solutionEvents;
    private IVsSolution? solution;
    private IWpfTextView? active;
    private WorkspaceRun? run;
    private JoinableTask? stopping;
    private string? program;
    private bool chatOpen;
    private bool completionUsed;
    private bool initialized;

    [Import(AllowDefault = true)]
    internal IVsFolderWorkspaceService? Folders { get; set; }

    public event Action? Changed;
    public event Action? CompletionChanged;
    internal JoinableTaskFactory JoinableTaskFactory { get; }
    internal bool IsClosing { get; private set; }
    public bool CompletionEnabled { get; private set; } = true;
    public string? CompletionProvider { get; private set; }

    [ImportingConstructor]
    public Workspace([Import(typeof(SVsServiceProvider))] IServiceProvider services)
    {
        this.services = services;
        var context = ThreadHelper.JoinableTaskContext;
        joinableTasks = context.CreateCollection();
        JoinableTaskFactory = context.CreateFactory(joinableTasks);
        changes = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(90) };
        changes.Tick += (_, _) =>
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            changes.Stop();
            Publish();
        };
    }

    public void Initialize()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (initialized) return;
        initialized = true;
        solution = services.GetService(typeof(SVsSolution)) as IVsSolution;
        if (Folders != null) Folders.OnActiveWorkspaceChanged += FolderChangedAsync;
        if (services.GetService(typeof(SDTE)) is DTE dte)
        {
            solutionEvents = dte.Events.SolutionEvents;
            solutionEvents.Opened += SolutionChanged;
            solutionEvents.AfterClosing += SolutionChanged;
        }
    }

    public void Configure(string executable, bool completionEnabled, string? completionProvider)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (CompletionEnabled != completionEnabled || CompletionProvider != completionProvider)
        {
            CompletionEnabled = completionEnabled;
            CompletionProvider = completionProvider;
            CompletionChanged?.Invoke();
            if (!completionEnabled)
            {
                completionUsed = false;
                ReleaseIdle();
            }
        }
        if (program == executable) return;
        program = executable;
        if (run != null && StringComparer.OrdinalIgnoreCase.Equals(run.Root, Root))
        {
            run.ConfigureDaemon(Executable);
            Changed?.Invoke();
        }
        else Reset();
    }

    public string? Root
    {
        get
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            Initialize();
            if (Folders?.CurrentWorkspace?.Location is string folder && Directory.Exists(folder))
                return Path.GetFullPath(folder);
            if (solution != null && ErrorHandler.Succeeded(solution.GetSolutionInfo(out var directory, out var file, out _))
                && !string.IsNullOrWhiteSpace(file) && !string.IsNullOrWhiteSpace(directory) && Directory.Exists(directory))
                return Path.GetFullPath(directory);
            return null;
        }
    }

    public static string? RelativePath(string root, string path)
    {
        var prefix = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!Path.IsPathRooted(path)) return null;
        path = Path.GetFullPath(path);
        return path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && path.Length > prefix.Length
            ? path.Substring(prefix.Length).Replace('\\', '/')
            : null;
    }

    public EditorSelection? ActiveSelection()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        Initialize();
        if (active == null || !editors.TryGetValue(active, out var document)) return null;
        if (Root is not string root) return null;
        var path = RelativePath(root, document.FilePath);
        if (path == null) return null;
        const int limit = 60_000;
        if (active.Selection.Mode == TextSelectionMode.Box && !active.Selection.IsEmpty)
        {
            var spans = active.Selection.SelectedSpans;
            if (spans.Count == 0) return null;
            var rectangle = new StringBuilder();
            var truncated = false;
            for (var index = 0; index < spans.Count; index++)
            {
                if (index > 0)
                {
                    if (rectangle.Length == limit) { truncated = true; break; }
                    rectangle.Append('\n');
                }
                var row = spans[index];
                var count = Math.Min(row.Length, limit - rectangle.Length);
                rectangle.Append(row.Snapshot.GetText(row.Start.Position, count));
                if (count < row.Length) { truncated = true; break; }
            }
            return new EditorSelection(path, spans[0].Start.GetContainingLine().LineNumber + 1,
                spans[spans.Count - 1].Start.GetContainingLine().LineNumber + 1, rectangle.ToString(), truncated);
        }
        var span = active.Selection.StreamSelectionSpan.SnapshotSpan;
        if (span.Length == 0)
        {
            var line = active.Caret.Position.BufferPosition.GetContainingLine();
            span = new SnapshotSpan(line.Start, line.End);
        }
        if (span.Length == 0) return null;
        var startLine = span.Start.GetContainingLine().LineNumber + 1;
        var endLine = span.Snapshot.GetLineFromPosition(span.End.Position - 1).LineNumber + 1;
        var length = Math.Min(span.Length, limit);
        var text = span.Snapshot.GetText(span.Start.Position, length);
        return new EditorSelection(path, startLine, endLine, text, span.Length > length);
    }

    public void Track(IWpfTextView view, ITextDocument document)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        editors.Add(view, document);
        view.GotAggregateFocus += Focused;
        view.Caret.PositionChanged += EditorChanged;
        view.Selection.SelectionChanged += EditorChanged;
        document.FileActionOccurred += EditorChanged;
        view.Closed += (_, _) =>
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            document.FileActionOccurred -= EditorChanged;
            editors.Remove(view);
            if (active == view) active = null;
            SchedulePublish();
        };
        if (view.HasAggregateFocus) active = view;
        SchedulePublish();
    }

    private void Focused(object sender, EventArgs args)
    {
        active = (IWpfTextView)sender;
        SchedulePublish();
    }

    private void EditorChanged(object sender, EventArgs args) => SchedulePublish();

    private void SchedulePublish()
    {
        if (!ThreadHelper.JoinableTaskContext.IsOnMainThread)
        {
            _ = JoinableTaskFactory.RunAsync(async () =>
            {
                await JoinableTaskFactory.SwitchToMainThreadAsync();
                SchedulePublish();
            });
            return;
        }
        if (!IsClosing && run != null && !changes.IsEnabled) changes.Start();
    }

    private void Publish()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (run == null) return;
        var files = new List<string>();
        string? activePath = null;
        object? cursor = null;
        if (active != null && editors.TryGetValue(active, out var document))
        {
            activePath = RelativePath(run.Root, document.FilePath);
            if (activePath != null)
            {
                files.Add(activePath);
                var span = active.Selection.StreamSelectionSpan.SnapshotSpan;
                const int limit = 2000;
                var selection = new StringBuilder();
                var truncated = false;
                var firstSpan = true;
                foreach (var selectedSpan in active.Selection.SelectedSpans)
                {
                    if (!firstSpan)
                    {
                        if (selection.Length == limit) { truncated = true; break; }
                        selection.Append('\n');
                    }
                    firstSpan = false;
                    var length = Math.Min(selectedSpan.Length, limit - selection.Length);
                    selection.Append(selectedSpan.Snapshot.GetText(selectedSpan.Start.Position, length));
                    if (length < selectedSpan.Length) { truncated = true; break; }
                }
                cursor = new
                {
                    position = Position(active.Caret.Position.BufferPosition),
                    selection = span.IsEmpty ? null : new
                    {
                        start = Position(span.Start),
                        end = Position(span.End),
                        text = selection.ToString(),
                        truncated,
                    },
                };
            }
        }

        files.AddRange(editors.Values.Select(doc => RelativePath(run.Root, doc.FilePath)).OfType<string>());
        run.Channel.Publish(new { files = files.Distinct(StringComparer.OrdinalIgnoreCase).Take(20).ToArray(), active = activePath, cursor });
    }

    private static object Position(SnapshotPoint point)
    {
        var line = point.GetContainingLine();
        return new { line = line.LineNumber, character = point.Position - line.Start.Position };
    }

    public WorkspaceRun GetRun()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (IsClosing) throw new ObjectDisposedException(nameof(Workspace));
        var root = Root ?? throw new InvalidOperationException("Open a solution or folder to start NanoPi.");
        if (run == null || !StringComparer.OrdinalIgnoreCase.Equals(root, run.Root))
        {
            ReleaseRun();
            run = new WorkspaceRun(root, Executable, JoinableTaskFactory);
            Publish();
        }
        return run;
    }

    private string Executable => string.IsNullOrWhiteSpace(program) ? "nanopi" : program!;

    private void ReleaseRun()
    {
        var previous = run;
        run = null;
        if (previous == null) return;
        var earlier = stopping;
        stopping = JoinableTaskFactory.RunAsync(() =>
        {
            var cleanup = previous.CloseAsync();
            return earlier == null || earlier.Task.Status == TaskStatus.RanToCompletion
                ? cleanup
                : Task.WhenAll(earlier.JoinAsync(), cleanup);
        });
    }

    public void ClaimCompletion()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        completionUsed = true;
    }

    public void SetChatOpen(bool open)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        chatOpen = open;
        ReleaseIdle();
    }

    private void ReleaseIdle()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        for (var index = terminals.Count - 1; index >= 0; index--)
        {
            if (!terminals[index].HasExited) continue;
            terminals[index].Dispose();
            terminals.RemoveAt(index);
        }
        if (!chatOpen && !completionUsed && terminals.Count == 0)
        {
            ReleaseRun();
        }
    }

    public void OpenTerminal(string? directory = null)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        var current = GetRun();
        var info = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
            Arguments = "/d",
            UseShellExecute = false,
            WorkingDirectory = directory != null && Directory.Exists(directory) ? directory : current.Root,
        };
        info.EnvironmentVariables["NANOPI_IDE_ENDPOINT"] = current.Channel.Endpoint;
        var terminal = System.Diagnostics.Process.Start(info);
        if (terminal == null) return;
        terminal.EnableRaisingEvents = true;
        terminal.Exited += (_, _) => _ = JoinableTaskFactory.RunAsync(async () =>
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(alwaysYield: true);
            if (!IsClosing) ReleaseIdle();
        });
        terminals.Add(terminal);
        ReleaseIdle();
    }

    private void SolutionChanged()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        Reset();
    }

    private async Task FolderChangedAsync(object? sender, EventArgs args)
    {
        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(alwaysYield: true);
        if (initialized) Reset();
    }

    public void Reset()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        completionUsed = false;
        ReleaseRun();
        foreach (var terminal in terminals) terminal.Dispose();
        terminals.Clear();
        Changed?.Invoke();
    }

    public async Task CloseAsync()
    {
        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
        IsClosing = true;
        initialized = false;
        if (Folders != null) Folders.OnActiveWorkspaceChanged -= FolderChangedAsync;
        if (solutionEvents != null)
        {
            solutionEvents.Opened -= SolutionChanged;
            solutionEvents.AfterClosing -= SolutionChanged;
        }

        changes.Stop();
        ReleaseRun();
        foreach (var terminal in terminals) terminal.Dispose();
        terminals.Clear();
        await Task.WhenAll(stopping?.JoinAsync() ?? Task.CompletedTask, joinableTasks.JoinTillEmptyAsync())
            .ConfigureAwait(false);
    }
}

internal sealed class WorkspaceRun
{
    private readonly JoinableTaskFactory joinableTaskFactory;
    private CancellationTokenSource daemonLifetime = new();
    private string executable;
    private JoinableTask<Daemon>? pending;
    private JoinableTask? stopping;
    public string Root { get; }
    public IdeChannel Channel { get; } = new();
    public CancellationToken Token => daemonLifetime.Token;

    public WorkspaceRun(string root, string executable, JoinableTaskFactory joinableTaskFactory)
    {
        Root = root;
        this.executable = executable;
        this.joinableTaskFactory = joinableTaskFactory;
    }

    public async Task<Daemon> ConnectAsync()
    {
        await joinableTaskFactory.SwitchToMainThreadAsync();
        if (pending?.Task.Status == TaskStatus.RanToCompletion)
        {
            var existing = await pending.JoinAsync();
            if (existing.Running) return existing;
            RetireDaemon();
        }
        if (pending == null || pending.Task.IsFaulted || pending.Task.IsCanceled)
        {
            var cancel = Token;
            var program = executable;
            var endpoint = Channel.CreateDaemonEndpoint();
            pending = joinableTaskFactory.RunAsync<Daemon>(() => Task.Run(() =>
                Daemon.StartAsync(program, Root, endpoint, cancel)));
        }
        return await pending.JoinAsync();
    }

    public void ConfigureDaemon(string program)
    {
        StopDaemon();
        executable = program;
        daemonLifetime = new();
    }

    private void StopDaemon()
    {
        daemonLifetime.Cancel();
        RetireDaemon();
        daemonLifetime.Dispose();
    }

    private void RetireDaemon()
    {
        Channel.RevokeDaemonEndpoint();
        if (pending is not { } started) return;
        pending = null;
        var earlier = stopping;
        stopping = joinableTaskFactory.RunAsync(() =>
        {
            var cleanup = StopDaemonAsync(started);
            return earlier == null || earlier.Task.Status == TaskStatus.RanToCompletion
                ? cleanup
                : Task.WhenAll(earlier.JoinAsync(), cleanup);
        });
    }

    public Task CloseAsync()
    {
        StopDaemon();
        Channel.Dispose();
        return stopping?.JoinAsync() ?? Task.CompletedTask;
    }

    private static async Task StopDaemonAsync(JoinableTask<Daemon> started)
    {
        try
        {
            var daemon = await started.JoinAsync().ConfigureAwait(false);
            await daemon.StopAsync().ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is OperationCanceledException || started.Task.IsFaulted) { }
    }
}
