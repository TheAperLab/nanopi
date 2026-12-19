using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.ComponentModel.Design;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.ComponentModelHost;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Nanopi.VisualStudio.Chat;
using Nanopi.VisualStudio.Editor;

namespace Nanopi.VisualStudio;

[PackageRegistration(UseManagedResourcesOnly = true, AllowsBackgroundLoading = true)]
[ProvideMenuResource("Menus.ctmenu", 1)]
[ProvideToolWindow(typeof(ChatWindow), Style = VsDockStyle.Tabbed, Window = ToolWindowGuids80.SolutionExplorer)]
[ProvideOptionPage(typeof(NanopiOptions), "NanoPi", "General", 0, 0, true)]
[ProvideAutoLoad(UIContextGuids80.SolutionExists, PackageAutoLoadFlags.BackgroundLoad)]
[Guid("6f063826-dd91-4b6e-ad87-39b7e4b530fe")]
public sealed class NanopiPackage : AsyncPackage
{
    private static readonly Guid CommandSet = new("b245f42b-f158-42b3-9e0b-cd6ee20ea42a");
    private Workspace? workspace;
    private NanopiOptions? options;

    protected override async Task InitializeAsync(CancellationToken cancel, IProgress<ServiceProgressData> progress)
    {
        var components = await GetServiceAsync(typeof(SComponentModel)) as IComponentModel
            ?? throw new InvalidOperationException("Component model service is unavailable.");
        var commands = await GetServiceAsync(typeof(IMenuCommandService)) as OleMenuCommandService
            ?? throw new InvalidOperationException("Menu command service is unavailable.");
        await JoinableTaskFactory.SwitchToMainThreadAsync(cancel);
        var current = components.GetService<Workspace>()
            ?? throw new InvalidOperationException("Workspace service is unavailable.");
        var settings = (NanopiOptions)GetDialogPage(typeof(NanopiOptions));
        workspace = current;
        options = settings;
        settings.Applied += ApplyOptions;
        current.Initialize();
        ApplyOptions();

        commands.AddCommand(new MenuCommand((_, _) =>
        {
            _ = JoinableTaskFactory.RunAsync(async () =>
            {
                try { await ShowToolWindowAsync(typeof(ChatWindow), 0, true, DisposalToken); }
                catch (OperationCanceledException) { }
                catch (Exception error)
                {
                    await JoinableTaskFactory.SwitchToMainThreadAsync();
                    MessageBox.Show(error.Message, "NanoPi", MessageBoxButton.OK, MessageBoxImage.Error);
                }
            });
        }, new CommandID(CommandSet, 0x100)));
        commands.AddCommand(new MenuCommand((_, _) =>
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try { current.OpenTerminal(); }
            catch (Exception error) { MessageBox.Show(error.Message, "NanoPi", MessageBoxButton.OK, MessageBoxImage.Error); }
        }, new CommandID(CommandSet, 0x101)));
        commands.AddCommand(new MenuCommand((_, _) =>
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                var selection = current.ActiveSelection();
                if (selection == null)
                {
                    MessageBox.Show("Select code in an editor inside the open solution or folder.", "NanoPi",
                        MessageBoxButton.OK, MessageBoxImage.Information);
                    return;
                }
                var item = ContextItem.CreateSelection(selection.Path, selection.StartLine, selection.EndLine,
                    selection.Text, selection.Truncated);
                _ = JoinableTaskFactory.RunAsync(() => WithChatAsync(view => view.AddContext(item)));
            }
            catch (Exception error) { MessageBox.Show(error.Message, "NanoPi", MessageBoxButton.OK, MessageBoxImage.Error); }
        }, new CommandID(CommandSet, 0x102)));
        commands.AddCommand(new MenuCommand((_, _) =>
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                var selection = current.ActiveSelection();
                if (selection == null)
                {
                    MessageBox.Show("Select code in an editor inside the open solution or folder.", "NanoPi",
                        MessageBoxButton.OK, MessageBoxImage.Information);
                    return;
                }
                var item = ContextItem.CreateComment(selection.Path, selection.StartLine, selection.EndLine,
                    selection.Text, selection.Truncated);
                _ = JoinableTaskFactory.RunAsync(() => WithChatAsync(view => view.AddContext(item)));
            }
            catch (Exception error) { MessageBox.Show(error.Message, "NanoPi", MessageBoxButton.OK, MessageBoxImage.Error); }
        }, new CommandID(CommandSet, 0x103)));
        commands.AddCommand(new MenuCommand((_, _) =>
        {
            _ = JoinableTaskFactory.RunAsync(() => WithChatAsync(view => view.AddTerminalOutputToChat()));
        }, new CommandID(CommandSet, 0x104)));
    }

    private async Task WithChatAsync(Action<ChatView> action)
    {
        try
        {
            await ShowToolWindowAsync(typeof(ChatWindow), 0, true, DisposalToken);
            await JoinableTaskFactory.SwitchToMainThreadAsync(DisposalToken);
            if (ChatWindow.Current is ChatWindow window) window.Run(action);
        }
        catch (OperationCanceledException) { }
        catch (Exception error)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync();
            MessageBox.Show(error.Message, "NanoPi", MessageBoxButton.OK, MessageBoxImage.Error);
        }
    }

    private void ApplyOptions()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (options == null) return;
        var provider = options.InlineCompletionProvider switch
        {
            CompletionProvider.Devin => "devin",
            CompletionProvider.OpenAI => "openai",
            CompletionProvider.GitHubCopilot => "github-copilot",
            _ => null,
        };
        workspace?.Configure(options.Executable, options.InlineCompletion, provider);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && workspace != null)
        {
            JoinableTaskFactory.Run(async () =>
            {
                await JoinableTaskFactory.SwitchToMainThreadAsync();
                if (options != null) options.Applied -= ApplyOptions;
                await workspace.CloseAsync();
            });
        }
        base.Dispose(disposing);
    }
}

public enum CompletionProvider
{
    UseNanoPiSettings,
    Devin,
    OpenAI,
    GitHubCopilot,
}

[ComVisible(true)]
public sealed class NanopiOptions : DialogPage
{
    [Category("Daemon")]
    [DisplayName("NanoPi executable")]
    [Description("Leave empty to use the bundled nanopi.js, or enter the path to nanopi.exe or nanopi.cmd, or a command on PATH.")]
    public string Executable { get; set; } = "";

    [Category("Editor")]
    [DisplayName("Inline completion")]
    [Description("Show NanoPi suggestions while typing. Tab accepts and Escape dismisses.")]
    public bool InlineCompletion { get; set; } = true;

    [Category("Editor")]
    [DisplayName("Inline completion provider")]
    [Description("UseNanoPiSettings reads completion.model from NanoPi's settings.json.")]
    public CompletionProvider InlineCompletionProvider { get; set; } = CompletionProvider.UseNanoPiSettings;

    internal event Action? Applied;

    protected override void OnApply(PageApplyEventArgs e)
    {
        base.OnApply(e);
        if (e.ApplyBehavior == ApplyKind.Apply) Applied?.Invoke();
    }
}

[Guid("4a817c14-e910-4244-841d-d2834fbbb965")]
public sealed class ChatWindow : ToolWindowPane, IVsWindowFrameNotify
{
    private readonly Queue<Action<ChatView>> pending = new();
    private ChatView? view;
    private IVsWindowFrame2? frameEvents;
    private uint frameCookie;

    internal static ChatWindow? Current { get; private set; }

    public ChatWindow() : base(null)
    {
        Caption = "NanoPi";
        Current = this;
    }

    internal void Run(Action<ChatView> action)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (view != null) action(view);
        else pending.Enqueue(action);
    }

    public override void OnToolWindowCreated()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        base.OnToolWindowCreated();
        var components = (IComponentModel)GetService(typeof(SComponentModel));
        view = new ChatView(components.GetService<Workspace>(), components);
        Content = view;
        while (pending.Count != 0) pending.Dequeue()(view);
        if (Frame is IVsWindowFrame2 events && ErrorHandler.Succeeded(events.Advise(this, out frameCookie)))
            frameEvents = events;
    }

    int IVsWindowFrameNotify.OnShow(int show)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        switch ((__FRAMESHOW)show)
        {
            case __FRAMESHOW.FRAMESHOW_WinShown:
            case __FRAMESHOW.FRAMESHOW_TabActivated:
                view?.Open();
                break;
            case __FRAMESHOW.FRAMESHOW_WinClosed:
            case __FRAMESHOW.FRAMESHOW_WinHidden:
                view?.Hide();
                break;
        }
        return VSConstants.S_OK;
    }

    int IVsWindowFrameNotify.OnMove() => VSConstants.S_OK;
    int IVsWindowFrameNotify.OnSize() => VSConstants.S_OK;
    int IVsWindowFrameNotify.OnDockableChange(int dockable) => VSConstants.S_OK;

    protected override void Dispose(bool disposing)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (disposing && view != null)
        {
            frameEvents?.Unadvise(frameCookie);
            view.Close();
        }
        if (ReferenceEquals(Current, this)) Current = null;
        base.Dispose(disposing);
    }
}
