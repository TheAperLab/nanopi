using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using Microsoft.VisualStudio.ComponentModelHost;
using Microsoft.VisualStudio.Shell;
using Nanopi.VisualStudio.Editor;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView : UserControl
{
    private readonly Workspace workspace;
    private readonly IComponentModel components;
    private readonly DispatcherTimer paint;
    private readonly Dictionary<string, Conversation> conversations = new();
    private readonly Dictionary<string, Queue<ChatDraft>> rejectedNewDrafts = new();
    private readonly List<Attachment> attachments = new();
    private CancellationTokenSource? connected;
    private NanopiClient? client;
    private Conversation? selected;
    private JArray sessions = new();
    private JArray models = new();
    private string project = "";
    private string directory = "";
    private string? mode;
    private long modeRevision = -1;
    private string? model;
    private string? connectionError;
    private string? notice;
    private bool booting;
    private bool sending;
    private bool changingMode;
    private bool changingDirectory;
    private bool disposed;
    private bool updatingHistory;
    private bool drawer;
    private bool dark = true;
    private bool narrow = true;
    private bool pickingFiles;
    private int draftRevision;
    private int draftEdits;
    private int attachmentReads;
    private long historyRevision;
    private Window? diff;
    private JObject? diffPermission;

    internal ChatView(Workspace workspace, IComponentModel components)
    {
        this.workspace = workspace;
        this.components = components;
        InitializeComponent();
        paint = new DispatcherTimer(DispatcherPriority.Background, Dispatcher) { Interval = TimeSpan.FromMilliseconds(65) };
        paint.Tick += (_, _) =>
        {
            paint.Stop();
            RenderConversation();
        };
        ReadUiPreferences();
        ApplyLabels();
        DataObject.AddPastingHandler(Prompt, PasteImage);
        RenderConversation();
    }

    private static string uiLanguage = "zh";

    internal static string L(string en, string zh) =>
        uiLanguage == "zh" ? zh : WebUiAssets.Data["english"]?.Value<string>(zh) ?? en;

    private static string E(string value) => Uri.EscapeDataString(value);
    private static string SessionPath(Conversation chat) => $"/projects/{E(chat.Project)}/sessions/{E(chat.Id)}";
    private CancellationToken Token => connected?.Token ?? new CancellationToken(true);

    private void OnLoaded(object sender, RoutedEventArgs args)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        Open();
    }

    internal void Open()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (disposed || connected != null) return;
        Microsoft.Win32.SystemEvents.UserPreferenceChanged += SystemThemeChanged;
        RefreshSystemTheme();
        workspace.Changed += WorkspaceChanged;
        workspace.SetChatOpen(true);
        _ = ConnectAsync();
    }

    internal void Hide()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        Microsoft.Win32.SystemEvents.UserPreferenceChanged -= SystemThemeChanged;
        workspace.Changed -= WorkspaceChanged;
        if (connected == null) return;
        Disconnect();
        workspace.SetChatOpen(false);
    }

    internal void Close()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        disposed = true;
        Hide();
    }

    private void Disconnect()
    {
        RememberFileDraft();
        connected?.Cancel();
        connected?.Dispose();
        connected = null;
        client = null;
        CloseSettings();
        CloseTerminal();
        lastTerminalEntry = null;
        terminalDirectory = "";
        terminalWorkspace = "";
        diff?.Close();
        selected = null;
        conversations.Clear();
        runningIds.Clear();
        pickingFiles = false;
        filesPath = null;
        filesListing = null;
        filesError = null;
        openDirs.Clear();
        renamingItem = null;
        deletingRow = null;
        DeleteConfirm.Visibility = Visibility.Collapsed;
        oauthFlows.Clear();
        workspaceNotice = null;
        sessions = new JArray();
        models = new JArray();
        mode = null;
        modeRevision = -1;
        model = null;
        changingMode = false;
        changingDirectory = false;
        historyRevision++;
        paint.Stop();
    }

    private void WorkspaceChanged() => _ = ConnectAsync();

    private async Task ConnectAsync()
    {
        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
        Disconnect();
        connected = new CancellationTokenSource();
        var cancel = connected.Token;
        booting = true;
        sending = false;
        connectionError = null;
        notice = null;
        ResetDraft();
        ApplyNavigation();
        SessionSearch.Visibility = searchOpen ? Visibility.Visible : Visibility.Collapsed;
        UpdateSidebarTabs();
        FilePane.Visibility = Visibility.Collapsed;
        selectedFile = null;
        ComposerDock.Visibility = Visibility.Visible;
        RefreshSidebar();
        RenderConversation();
        try
        {
            var run = workspace.GetRun();
            var daemon = await run.ConnectAsync();
            cancel.ThrowIfCancellationRequested();
            var api = daemon.Client;
            if (pendingDirectoryChange is DirectoryChange change)
            {
                if (change.Client == api) await ConfirmDirectoryChangeAsync(change, cancel);
                else pendingDirectoryChange = null;
            }
            var projectRequest = api.GetAsync("/project", cancel);
            var catalogRequest = api.GetAsync("/models", cancel);
            var modeRequest = GetModeAsync(api, cancel);
            await Task.WhenAll(new Task[] { projectRequest, catalogRequest, modeRequest });
            var projectSnapshot = await projectRequest;
            project = projectSnapshot.Value<string>("project_hash") ?? "";
            directory = projectSnapshot.Value<string>("working_dir") ?? run.Root;
            ProjectName.Text = projectSnapshot.Value<string>("name") ?? Path.GetFileName(run.Root.TrimEnd('\\'));
            models = (JArray)await catalogRequest;
            // The last picked model wins while its provider still has a credential.
            var savedModel = ReadUiPreference("Provider");
            model = savedModel != null && AvailableModels().Any(row => row.Value<string>("provider") == savedModel)
                ? savedModel
                : AvailableModels().FirstOrDefault(row => row.Value<bool>("is_default"))?.Value<string>("provider")
                ?? AvailableModels().FirstOrDefault()?.Value<string>("provider");
            if (await modeRequest is JToken modeSnapshot) ApplyMode(modeSnapshot);
            await RefreshSessionsAsync(api, cancel);
            cancel.ThrowIfCancellationRequested();
            client = api;
            _ = RefreshProjectSubtitleAsync(api, directory, cancel);
            _ = WatchActivityAsync(api, cancel);
            if (mode != null) _ = WatchModeAsync(api, cancel);
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error)
        {
            connectionError = error.Message;
        }
        finally
        {
            if (!cancel.IsCancellationRequested)
            {
                booting = false;
                RenderComposer();
                RenderConversation();
            }
        }
    }

    private static async Task<JToken?> GetModeAsync(NanopiClient api, CancellationToken cancel)
    {
        try { return await api.GetAsync("/approval_mode", cancel); }
        catch (NanopiApiException error) when (error.Status == HttpStatusCode.NotFound) { return null; }
    }

    private void ApplyMode(JToken snapshot)
    {
        var revision = snapshot.Value<long>("revision");
        if (revision < modeRevision) return;
        modeRevision = revision;
        mode = snapshot.Value<string>("mode");
    }

    private async Task WatchModeAsync(NanopiClient api, CancellationToken cancel)
    {
        while (!cancel.IsCancellationRequested)
        {
            try
            {
                await api.StreamAsync(HttpMethod.Get, "/mode/stream", null, async evt =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(alwaysYield: true);
                    if (cancel.IsCancellationRequested) return;
                    ApplyMode(evt);
                    RenderComposer();
                }, cancel);
            }
            catch (Exception) when (cancel.IsCancellationRequested) { return; }
            catch (NanopiApiException error) when (error.Status == HttpStatusCode.NotFound) { return; }
            catch (Exception) { /* The activity poll reports disconnects. */ }
            try { await Task.Delay(1500, cancel); }
            catch (OperationCanceledException) { return; }
        }
    }

    private async Task WatchActivityAsync(NanopiClient api, CancellationToken cancel)
    {
        while (!cancel.IsCancellationRequested)
        {
            try
            {
                var chat = selected;
                var active = (JArray)await api.GetAsync(chat == null ? "/chat/active" : $"/chat/active?session_id={E(chat.Id)}", cancel);
                cancel.ThrowIfCancellationRequested();
                var turns = active.OfType<JObject>().Where(row => row["turn_id"] != null).ToArray();
                RefreshRunning(turns);
                if (chat != null && chat == selected && chat.Loaded)
                {
                    var item = turns.FirstOrDefault(row => row.Value<string>("session_id") == chat.Id);
                    if (item?.Value<string>("turn_id") is string turn && !chat.Running && turn != chat.LastTurn)
                        _ = RunTurnAsync(api, chat, turn, null, cancel);
                    var jobs = active.OfType<JObject>().FirstOrDefault(row => row.Value<string>("session_id") == chat.Id && row["subagents"] is JArray)?["subagents"] as JArray;
                    if (!JToken.DeepEquals(chat.Jobs, jobs) && !chat.Running)
                    {
                        chat.Jobs = jobs;
                        QueueRender();
                    }
                    var revision = active.OfType<JObject>()
                        .FirstOrDefault(row => row.Value<string>("session_id") == chat.Id && row["settled_turn_revision"] != null)
                        ?.Value<long>("settled_turn_revision") ?? 0;
                    if (item == null && !chat.Running && revision > chat.Settlement)
                        await ReloadAsync(api, chat, cancel);
                }
            }
            catch (Exception) when (cancel.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                connectionError = error.Message;
                client = null;
                RenderConversation();
                return;
            }
            try { await Task.Delay(1200, cancel); }
            catch (OperationCanceledException) { return; }
        }
    }

    private readonly HashSet<string> runningIds = new();

    private void RefreshRunning(IEnumerable<JObject> rows)
    {
        var ids = new HashSet<string>(rows.Select(row => row.Value<string>("session_id") ?? ""));
        foreach (var chat in conversations.Values)
            if (chat.Running) ids.Add(chat.Id);
        StopAllButton.Visibility = ids.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (runningIds.SetEquals(ids)) return;
        runningIds.Clear();
        runningIds.UnionWith(ids);
        RefreshSidebar();
    }

    private async Task RefreshSessionsAsync(NanopiClient api, CancellationToken cancel)
    {
        var revision = ++historyRevision;
        // The Web UI sidebar is scoped to the current project.
        var result = (JArray)await api.GetAsync(project.Length == 0 ? "/sessions" : $"/projects/{E(project)}/sessions", cancel);
        cancel.ThrowIfCancellationRequested();
        if (revision != historyRevision) return;
        sessions = result;
        RefreshSidebar();
    }

    private async Task ReloadAsync(NanopiClient api, Conversation chat, CancellationToken cancel)
    {
        try
        {
            var detail = (JObject)await api.GetAsync(SessionPath(chat), cancel);
            cancel.ThrowIfCancellationRequested();
            if (chat.Running) return;
            var settlement = detail.Value<long?>("settled_turn_revision") ?? 0;
            if (settlement < chat.Settlement) return;
            chat.Settlement = settlement;
            chat.Loaded = chat.Persisted = true;
            chat.Name = detail.Value<string>("name") ?? "";
            chat.ThinkingLevel = detail.Value<string>("thinking_level");
            chat.Stats = detail["stats"] as JObject;
            chat.StatsUnavailable = detail.Value<string>("stats_unavailable");
            chat.Plan = detail["plan"] as JArray;
            chat.Messages.Clear();
            var tools = new Dictionary<string, MessageBlock>();
            foreach (var row in Children(detail["messages"]))
            {
                var role = row.Value<string>("role");
                if (role == null || row.Value<bool>("synthetic")) continue;
                if (role == "tool")
                {
                    if (row["tool_result"] is JObject result && result.Value<string>("call_id") is string id
                        && tools.TryGetValue(id, out var target))
                    {
                        target.Text.Append(row.Value<string>("content") ?? result.Value<string>("summary"));
                        target.Failed = result.Value<bool?>("success") == false;
                    }
                    continue;
                }
                var message = new ChatMessage(role)
                {
                    Model = row.Value<string>("provider"),
                    Usage = row["usage"] as JObject,
                    Images = row["images"] as JArray,
                };
                if (role == "subagent")
                {
                    chat.Messages.Add(SubagentMessage(row));
                    continue;
                }
                if (message.Model != null) chat.Model = message.Model;
                foreach (var thought in (row["reasoning"] as JArray ?? new JArray()).Values<string>())
                {
                    var reasoning = new MessageBlock("reasoning");
                    reasoning.Text.Append(thought);
                    message.Blocks.Add(reasoning);
                }
                message.Append("text", row.Value<string>("content"));
                foreach (var call in Children(row["tool_calls"]))
                {
                    var block = new MessageBlock("tool")
                    {
                        Id = call.Value<string>("id"),
                        Name = call.Value<string>("name"),
                        Details = call.Value<string>("display"),
                        Arguments = call.Value<string>("arguments"),
                    };
                    if (block.Id != null) tools[block.Id] = block;
                    message.Blocks.Add(block);
                }
                chat.Messages.Add(message);
            }
        }
        catch (NanopiApiException error) when (error.Status == HttpStatusCode.NotFound && !chat.Persisted)
        {
            chat.Loaded = true;
        }
        if (selected == chat)
        {
            ForceTranscript();
            RenderComposer();
            RenderConversation();
        }
    }

    private static IEnumerable<JObject> Children(JToken? token) =>
        token is JArray array ? array.OfType<JObject>() : Enumerable.Empty<JObject>();

    private async Task RunTurnAsync(NanopiClient api, Conversation chat, string turn, object? prompt,
        CancellationToken cancel, Action? accepted = null, Action? rejected = null)
    {
        chat.Running = true;
        chat.Turn = turn;
        var reply = new ChatMessage("assistant") { Model = chat.Model };
        chat.Reply = reply;
        chat.Messages.Add(reply);
        QueueRender();
        var terminal = false;
        var started = false;
        try
        {
            var path = prompt == null ? $"/chat/attach?session_id={E(chat.Id)}" : "/chat";
            var attached = await api.StreamAsync(prompt == null ? HttpMethod.Get : HttpMethod.Post, path, prompt,
                async evt =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(alwaysYield: true);
                    if (cancel.IsCancellationRequested) return;
                    var type = evt.Value<string>("type");
                    if (type == "session_assigned" && !started)
                    {
                        started = true;
                        accepted?.Invoke();
                    }
                    if (type == "done" || type == "stopped" || type == "error" && !evt.Value<bool>("retrying")) terminal = true;
                    Receive(chat, evt, type);
                }, cancel, allowMissing: prompt == null);
            if (attached && !terminal)
                throw new IOException("The NanoPi stream closed before the turn settled.");
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (!started) rejected?.Invoke();
            var message = !started && prompt != null && error is not NanopiApiException
                ? $"{L("Delivery is unconfirmed. Check the transcript before sending again.", "发送结果未确认。再次发送前请检查会话记录。")} {error.Message}"
                : error.Message;
            SetAlert(chat, message, true);
        }
        finally
        {
            chat.Running = false;
            chat.Turn = null;
            if (terminal) chat.LastTurn = turn;
            chat.Reply = null;
            if (!cancel.IsCancellationRequested)
            {
                chat.Permission = null;
                chat.Question = null;
                if (!terminal && (prompt == null || !started))
                {
                    chat.Messages.Remove(reply);
                    if (selected == chat) ForceTranscript();
                }
                QueueRender();
                try
                {
                    if (terminal || prompt != null && started)
                    {
                        await ReloadAsync(api, chat, cancel);
                        await RefreshSessionsAsync(api, cancel);
                    }
                }
                catch (Exception) when (cancel.IsCancellationRequested) { }
                catch (Exception error) { SetAlert(chat, error.Message, true); }
            }
        }
    }

    private void Receive(Conversation chat, JObject evt, string? type)
    {
        var reply = chat.Reply!;
        reply.Version++;
        switch (type)
        {
            case "runtime_info":
                reply.Model = evt.Value<string>("provider");
                break;
            case "text":
            case "reasoning":
                reply.Append(type, evt.Value<string>("content"));
                break;
            case "command_output":
                reply.Append("text", $"\n\n{evt.Value<string>("text")}\n\n");
                break;
            case "tool_start":
            case "artifact_start":
                reply.Blocks.Add(new MessageBlock(type == "tool_start" ? "tool" : "artifact")
                {
                    Id = evt.Value<string>("id"),
                    Name = type == "artifact_start" ? evt.Value<string>("language") : evt.Value<string>("name"),
                    Arguments = evt["arguments"]?.ToString(),
                    Running = true,
                });
                break;
            case "tool_output":
            case "tool_progress":
            case "tool_result":
            case "artifact_content":
            case "artifact_end":
                if (evt["plan"] is JArray plan) chat.Plan = plan;
                var block = reply.Blocks.FindLast(item => item.Id != null && item.Id == evt.Value<string>("id"));
                if (block == null && type == "tool_result")
                {
                    block = new MessageBlock("tool") { Id = evt.Value<string>("id"), Name = evt.Value<string>("name") };
                    reply.Blocks.Add(block);
                }
                if (block == null) break;
                if (type == "tool_progress") block.Progress = evt.Value<string>("progress");
                else if (type == "artifact_end")
                {
                    reply.Blocks.Remove(block);
                    reply.Append("text", $"\n\n```{block.Name}\n{block.Text}\n```\n\n");
                }
                else if (type == "artifact_content") block.Text.Append(evt.Value<string>("content"));
                else
                {
                    block.Text.Clear();
                    block.Text.Append(evt.Value<string>("output"));
                    if (type == "tool_result")
                    {
                        block.Running = false;
                        block.Failed = !evt.Value<bool>("success");
                    }
                }
                break;
            case "permission_request":
                chat.Permission = evt;
                break;
            case "permission_explained":
                if (SameCard(chat.Permission, evt)) chat.Permission!["explaining"] = true;
                break;
            case "permission_resolved":
                if (SameCard(chat.Permission, evt)) chat.Permission = null;
                break;
            case "user_input_request":
                chat.Question = evt;
                break;
            case "user_input_resolved":
                if (SameCard(chat.Question, evt)) chat.Question = null;
                break;
            case "subagents":
                chat.Jobs = evt["jobs"] as JArray;
                break;
            case "subagent_report":
                if (evt["message"] is JObject report) chat.Messages.Add(SubagentMessage(report));
                break;
            case "session_usage":
                chat.Stats = evt["stats"] as JObject;
                break;
            case "done":
                chat.TurnStats = evt["stats"] as JObject;
                if (evt.Value<string>("stop_reason") == "error") SetAlert(chat, evt.Value<string>("message"), true);
                NotifyTurnDone();
                break;
            case "error":
                SetAlert(chat, evt.Value<string>("message"), true);
                break;
            case "retry":
            case "warning":
            case "persistence_warning":
            case "rate_limited":
                SetAlert(chat, evt.Value<string>("message"), false);
                break;
        }
        if (selected == chat) QueueRender();
    }

    private static ChatMessage SubagentMessage(JObject row)
    {
        var job = row["subagent"] is JObject payload ? (JObject)payload.DeepClone() : new JObject
        {
            ["id"] = "",
            ["status"] = "completed",
            ["scope"] = L("Subagent", "子代理"),
        };
        if (row.Value<string>("content") is string content && content.Length != 0) job["report"] = content;
        var message = new ChatMessage("subagent");
        message.Blocks.Add(new MessageBlock("subagent") { Job = job });
        return message;
    }

    private static bool SameCard(JObject? first, JObject second) =>
        first != null && first.Value<long>("request_id") == second.Value<long>("request_id")
        && first.Value<string>("session_id") == second.Value<string>("session_id");

    private void SetAlert(Conversation? chat, string? message, bool error)
    {
        if (chat == null) notice = message;
        else
        {
            chat.Alert = message;
            chat.AlertError = error;
        }
        QueueRender();
    }

    private void QueueRender()
    {
        if (!paint.IsEnabled) paint.Start();
    }

    private async Task WithClientAsync(Func<NanopiClient, CancellationToken, Task> action, Conversation? target = null)
    {
        if (client is not NanopiClient api) return;
        var cancel = Token;
        var chat = target ?? selected;
        try { await action(api, cancel); }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error) { SetAlert(chat, error.Message, true); }
    }

    private void SendClick(object sender, RoutedEventArgs args)
    {
        if (selected?.Running == true) _ = StopAsync();
        else _ = SendAsync();
    }

    private void PromptKeyDown(object sender, KeyEventArgs args)
    {
        if (args.Key != Key.Enter || Keyboard.Modifiers != ModifierKeys.None) return;
        args.Handled = true;
        _ = SendAsync();
    }

    private Task SendAsync() => WithClientAsync(async (api, cancel) =>
    {
        if (sending || changingMode || changingDirectory || attachmentReads != 0
            || selected?.Running == true || selected?.Loaded == false || CurrentModel() is not JObject current) return;
        var typed = Prompt.Text;
        var attached = attachments.ToArray();
        var queuedAtSend = contextItems.Select(item => (Item: item, Comment: item.Comment)).ToArray();
        var context = queuedAtSend.Select(entry => entry.Item.Snapshot()).ToList();
        ContextItem? terminal = null;
        if (HasTerminalMention(typed))
        {
            terminal = CurrentTerminalContext();
            if (terminal != null)
            {
                context.Add(terminal);
                typed = StripTerminalMention(typed);
            }
            else
            {
                SetAlert(selected, L("No terminal output to attach yet.", "终端还没有可附加的输出。"), false);
                return;
            }
        }
        if (string.IsNullOrWhiteSpace(typed) && attached.Length == 0 && context.Count == 0) return;
        var images = attached.Where(file => file.MediaType != null)
            .Select(file => new { media_type = file.MediaType, data = file.Content }).ToArray();
        if (images.Length != 0 && !current.Value<bool>("supports_image"))
            throw new InvalidOperationException(L("The selected model does not support images.", "当前模型不支持图片。"));

        var files = attached.Where(file => file.MediaType == null).Select(file =>
        {
            var fence = new string((char)96, Math.Max(4, System.Text.RegularExpressions.Regex.Matches(file.Content, "\x60+")
                .Cast<System.Text.RegularExpressions.Match>().Select(match => match.Length + 1).DefaultIfEmpty(4).Max()));
            return $"{fence}{file.Name}\n{file.Content}\n{fence}";
        }).ToArray();
        var message = files.Length == 0 ? typed : $"{typed.Trim()}\n\n{L("Attachments", "附件")}:\n{string.Join("\n\n", files)}".TrimStart();
        message = ContextPrompt(message, context);
        var selectedAtSend = selected;
        var projectAtSend = project;
        var revision = draftRevision;
        var edits = draftEdits;
        void RecoverDraft(Conversation? chat)
        {
            if (selected == chat && draftRevision == revision && draftEdits == edits)
            {
                if (terminal == null) return;
                Prompt.Text = typed;
                contextItems.Add(terminal);
                RenderContextItems();
                return;
            }
            var draft = new ChatDraft(typed, attached, context.ToArray());
            if (chat != null)
            {
                chat.RejectedDrafts.Enqueue(draft);
                RefreshSidebar();
            }
            else
            {
                if (!rejectedNewDrafts.TryGetValue(projectAtSend, out var newDrafts))
                    rejectedNewDrafts[projectAtSend] = newDrafts = new Queue<ChatDraft>();
                newDrafts.Enqueue(draft);
                QueueRender();
            }
        }
        var modelId = current.Value<string>("provider");
        var approvalMode = mode;
        sending = true;
        RenderComposer();
        try
        {
            var chat = selectedAtSend;
            if (chat == null)
            {
                JToken result;
                try { result = await api.PostAsync("/sessions", new { working_dir = directory }, cancel); }
                catch (Exception) when (!cancel.IsCancellationRequested)
                {
                    RecoverDraft(null);
                    throw;
                }
                cancel.ThrowIfCancellationRequested();
                chat = new Conversation(result.Value<string>("id")!, result.Value<string>("project_hash")!, result.Value<string>("working_dir")!)
                {
                    Loaded = true,
                };
                conversations[chat.Id] = chat;
                if (selected == selectedAtSend && draftRevision == revision) selected = chat;
            }
            chat.Model = modelId;
            chat.Alert = null;
            notice = null;
            var user = new ChatMessage("user") { Images = JArray.FromObject(images) };
            user.Append("text", message);
            var request = Guid.NewGuid().ToString("N");
            _ = RunTurnAsync(api, chat, request, new
            {
                message,
                session_id = chat.Id,
                request_id = request,
                working_dir = chat.Directory,
                provider = modelId,
                images,
                approval_mode = approvalMode,
            }, cancel, accepted: () =>
            {
                chat.Messages.Insert(chat.Messages.IndexOf(chat.Reply!), user);
                foreach (var entry in queuedAtSend)
                    if (entry.Item.Comment == entry.Comment) contextItems.Remove(entry.Item);
                if (selected == chat)
                {
                    ForceTranscript();
                    if (draftRevision == revision && draftEdits == edits) ResetDraft();
                    else
                    {
                        RenderContextItems();
                        RenderSend();
                    }
                }
            }, rejected: () => RecoverDraft(chat));
        }
        finally
        {
            if (!cancel.IsCancellationRequested)
            {
                sending = false;
                RenderComposer();
            }
        }
    });

    private Task StopAsync() => WithClientAsync(async (api, cancel) =>
    {
        if (selected is Conversation chat)
            await api.PostAsync("/chat/stop", new { session_id = chat.Id, request_id = chat.Turn }, cancel);
    });

    private void StopAllClick(object sender, RoutedEventArgs args)
    {
        StopAllButton.IsEnabled = false;
        StopAllLabel.Text = L("Stopping…", "正在停止…");
        _ = StopAllAsync();
        async Task StopAllAsync()
        {
            try { await WithClientAsync(async (api, cancel) => { await api.PostAsync("/chat/stop-all", null, cancel); }); }
            finally
            {
                StopAllButton.IsEnabled = true;
                StopAllLabel.Text = L("Stop all", "停止全部");
            }
        }
    }

    private void NewChatClick(object sender, RoutedEventArgs args)
    {
        selected = null;
        ResetDraft();
        ShowChatPane();
        drawer = false;
        ApplyNavigation();
        RefreshSidebar();
        ForceTranscript();
        RenderComposer();
        RenderConversation();
        Prompt.Focus();
    }

    private void HistoryChanged(object sender, SelectionChangedEventArgs args)
    {
        if (pickingFiles && !updatingHistory)
        {
            // The file tree lives in the list too; never mark its host selected.
            updatingHistory = true;
            History.SelectedItem = null;
            updatingHistory = false;
            return;
        }
        if (updatingHistory || pickingFiles || History.SelectedItem is not ListBoxItem { Tag: JObject row }) return;
        _ = WithClientAsync(async (api, cancel) =>
        {
            var id = row.Value<string>("id")!;
            if (!conversations.TryGetValue(id, out var chat))
            {
                chat = new Conversation(id, row.Value<string>("project_hash") ?? project,
                    row.Value<string>("working_dir") ?? directory) { Persisted = true, Name = row.Value<string>("name") ?? "" };
                conversations[id] = chat;
            }
            selected = chat;
            ResetDraft();
            BackToChatClick(sender, args);
            drawer = false;
            ApplyNavigation();
            RenderConversation();
            RenderComposer();
            if (!chat.Loaded) await ReloadAsync(api, chat, cancel);
        });
    }

    private void AlertActionClick(object sender, RoutedEventArgs args)
    {
        if (connectionError != null) _ = ConnectAsync();
        else
        {
            if (CurrentRejectedDrafts() is { Count: > 0 } drafts && CanRestoreDraft())
            {
                var rejected = drafts.Dequeue();
                if (selected == null && drafts.Count == 0) rejectedNewDrafts.Remove(project);
                Prompt.Text = rejected.Text;
                attachments.AddRange(rejected.Attachments);
                RenderAttachments();
                contextItems.AddRange(rejected.Context);
                RenderContextItems();
            }
            if (selected != null) selected.Alert = null;
            notice = null;
            RenderConversation();
        }
    }

    private Queue<ChatDraft>? CurrentRejectedDrafts() =>
        selected is Conversation chat ? chat.RejectedDrafts
            : rejectedNewDrafts.TryGetValue(project, out var drafts) ? drafts : null;

    private bool CanRestoreDraft() => !sending && attachmentReads == 0 && attachments.Count == 0
        && contextItems.Count == 0 && Prompt.Text.Length == 0;

    private void NotifyTurnDone()
    {
        if (!notificationsEnabled) return;
        try
        {
            var main = System.Diagnostics.Process.GetCurrentProcess().MainWindowHandle;
            // Only a turn that finishes while the IDE is in the background notifies.
            if (main == IntPtr.Zero || GetForegroundWindow() == main) return;
            var info = new FlashInfo
            {
                Size = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(FlashInfo)),
                Window = main,
                Flags = 0x3 | 0xC, // FLASHW_ALL | FLASHW_TIMERNOFG
                Count = 0,
                Timeout = 0,
            };
            FlashWindowEx(ref info);
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException) { }
    }

    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct FlashInfo
    {
        public uint Size;
        public IntPtr Window;
        public uint Flags;
        public uint Count;
        public uint Timeout;
    }

    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
    private static extern bool FlashWindowEx(ref FlashInfo info);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
}
