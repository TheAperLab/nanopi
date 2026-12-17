using System;
using System.Collections.Generic;
using System.ComponentModel.Composition;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using EnvDTE;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Workspace.VSIntegration.Contracts;

namespace Nanopi.VisualStudio.Editor;

[Export]
[PartCreationPolicy(CreationPolicy.Shared)]
internal sealed class Workspace
{
    private readonly IServiceProvider services;
    private readonly Dictionary<IWpfTextView, ITextDocument> editors = new();
    private readonly List<System.Diagnostics.Process> terminals = new();
    private readonly DispatcherTimer changes;
    private SolutionEvents? solutionEvents;
    private IVsSolution? solution;
    private IWpfTextView? active;
    private WorkspaceRun? run;
    private string? program;
    private bool chatOpen;
    private bool completionUsed;
    private bool initialized;

    [Import(AllowDefault = true)]
    internal IVsFolderWorkspaceService? Folders { get; set; }

    public event Action? Changed;
    public event Action? CompletionChanged;
    public bool CompletionEnabled { get; private set; } = true;

    [ImportingConstructor]
    public Workspace([Import(typeof(SVsServiceProvider))] IServiceProvider services)
    {
        this.services = services;
        changes = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(90) };
        changes.Tick += (_, _) =>
        {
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

    public void Configure(string executable, bool completionEnabled)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (CompletionEnabled != completionEnabled)
        {
            CompletionEnabled = completionEnabled;
            CompletionChanged?.Invoke();
            if (!completionEnabled)
            {
                completionUsed = false;
                ReleaseIdle();
            }
        }
        if (program == executable) return;
        program = executable;
        Reset();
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
        if (!changes.Dispatcher.CheckAccess())
        {
            _ = changes.Dispatcher.InvokeAsync(SchedulePublish);
            return;
        }
        changes.Stop();
        if (run != null) changes.Start();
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
                var length = Math.Min(span.Length, 2000);
                cursor = new
                {
                    position = Position(active.Caret.Position.BufferPosition),
                    selection = span.IsEmpty ? null : new
                    {
                        start = Position(span.Start),
                        end = Position(span.End),
                        text = span.Snapshot.GetText(span.Start.Position, length),
                        truncated = length < span.Length,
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
        var root = Root ?? throw new InvalidOperationException("Open a solution or folder to start NanoPi.");
        if (run == null || !StringComparer.OrdinalIgnoreCase.Equals(root, run.Root))
        {
            run?.Dispose();
            run = new WorkspaceRun(root, string.IsNullOrWhiteSpace(program) ? "nanopi" : program!);
            Publish();
        }
        return run;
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
            run?.Dispose();
            run = null;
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
        terminal.Exited += (_, _) => _ = changes.Dispatcher.InvokeAsync(ReleaseIdle);
        terminals.Add(terminal);
        ReleaseIdle();
    }

    private void SolutionChanged()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        Reset();
    }

    private Task FolderChangedAsync(object sender, EventArgs args) =>
        changes.Dispatcher.InvokeAsync(() =>
        {
            if (initialized) Reset();
        }).Task;

    public void Reset()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        completionUsed = false;
        run?.Dispose();
        run = null;
        foreach (var terminal in terminals) terminal.Dispose();
        terminals.Clear();
        Changed?.Invoke();
    }

    public void Dispose()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        initialized = false;
        if (Folders != null) Folders.OnActiveWorkspaceChanged -= FolderChangedAsync;
        if (solutionEvents != null)
        {
            solutionEvents.Opened -= SolutionChanged;
            solutionEvents.AfterClosing -= SolutionChanged;
        }

        changes.Stop();
        run?.Dispose();
        run = null;
        foreach (var terminal in terminals) terminal.Dispose();
        terminals.Clear();
    }
}

internal sealed class WorkspaceRun : IDisposable
{
    private readonly CancellationTokenSource lifetime = new();
    private readonly string executable;
    private Task<Daemon>? pending;
    public string Root { get; }
    public IdeChannel Channel { get; } = new();
    public CancellationToken Token { get; }

    public WorkspaceRun(string root, string executable)
    {
        Root = root;
        this.executable = executable;
        Token = lifetime.Token;
    }

    public Task<Daemon> ConnectAsync()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (pending?.Status == TaskStatus.RanToCompletion && !pending.Result.Running)
        {
            pending.Result.Dispose();
            pending = null;
        }
        if (pending == null || pending.IsFaulted || pending.IsCanceled)
            pending = Task.Run(() => Daemon.StartAsync(executable, Root, Channel.Endpoint, Token));
        return pending;
    }

    public void Dispose()
    {
        lifetime.Cancel();
        Channel.Dispose();
        if (pending != null) _ = DisposeDaemonAsync(pending);
        lifetime.Dispose();
    }

    private static async Task DisposeDaemonAsync(Task<Daemon> started)
    {
        try { (await started.ConfigureAwait(false)).Dispose(); }
        catch (Exception ex) when (ex is OperationCanceledException || started.IsFaulted) { }
    }
}
