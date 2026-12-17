using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Differencing;
using Microsoft.VisualStudio.Utilities;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private readonly ContentControl planCard = new();
    private readonly ContentControl jobsCard = new();
    private readonly ContentControl permissionCard = new();
    private readonly ContentControl questionCard = new();
    private JObject? drawnPermission;
    private JObject? drawnQuestion;
    private JArray? drawnPlan;
    private JArray? drawnJobs;
    private bool planStreaming;
    private bool answeringDiff;

    private void RenderCards(Conversation? chat)
    {
        if (Cards.Children.Count == 0)
        {
            Cards.Children.Add(jobsCard);
            Cards.Children.Add(planCard);
            Cards.Children.Add(permissionCard);
            Cards.Children.Add(questionCard);
        }
        var plan = chat?.Plan;
        var jobs = chat?.Jobs;
        var permission = chat?.Permission;
        var question = chat?.Question;
        var streaming = chat?.Running == true;
        if (!JToken.DeepEquals(drawnPlan, plan) || planStreaming != streaming)
        {
            drawnPlan = plan;
            planStreaming = streaming;
            planCard.Content = plan?.Count > 0 ? PlanCard(plan, streaming) : null;
        }
        if (!JToken.DeepEquals(drawnJobs, jobs))
        {
            drawnJobs = jobs;
            jobsCard.Content = jobs?.Count > 0 ? JobsCard(jobs) : null;
        }
        if (!JToken.DeepEquals(drawnPermission, permission))
        {
            drawnPermission = permission == null ? null : (JObject)permission.DeepClone();
            permissionCard.Content = permission == null ? null : PermissionCard(chat!, permission);
        }
        if (!JToken.DeepEquals(drawnQuestion, question))
        {
            drawnQuestion = question;
            questionCard.Content = question == null ? null : QuestionCard(chat!, question);
        }
        if (!answeringDiff && diffPermission != null && (!conversations.TryGetValue(diffPermission.Value<string>("session_id") ?? "", out var source)
            || !SameCard(source.Permission, diffPermission)))
            diff?.Close();
    }

    private static Border? PlanCard(JArray plan, bool streaming)
    {
        var items = Children(plan).ToArray();
        var current = items.FirstOrDefault(step => step.Value<string>("status") == "in_progress")
            ?? items.FirstOrDefault(step => step.Value<string>("status") == "pending");
        if (current == null) return null;
        var steps = new StackPanel();
        var done = items.Count(step => step.Value<string>("status") == "completed");
        var title = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        FrameworkElement glyph = streaming ? Spinner() : Text("○", "Secondary", 14);
        glyph.Margin = new Thickness(0, 0, 8, 0);
        DockPanel.SetDock(glyph, Dock.Left);
        title.Children.Add(glyph);
        var heading = Text($"{done}/{items.Length} {L("steps", "步骤")}  {current.Value<string>("text")}", "Ink", 13);
        heading.TextTrimming = TextTrimming.CharacterEllipsis;
        heading.TextWrapping = TextWrapping.NoWrap;
        title.Children.Add(heading);
        steps.Children.Add(title);
        foreach (var step in items)
        {
            var status = step.Value<string>("status");
            var row = new DockPanel { Margin = new Thickness(0, 2, 0, 2) };
            var mark = status switch { "completed" => "✓", "in_progress" => "◉", "cancelled" => "×", _ => "●" };
            FrameworkElement icon = status == "in_progress" && streaming ? Spinner() : Text(mark, status == "completed" ? "Success" : "Secondary", 12);
            icon.Width = 16;
            icon.Margin = new Thickness(0, 0, 6, 0);
            DockPanel.SetDock(icon, Dock.Left);
            row.Children.Add(icon);
            var text = Text(step.Value<string>("text") ?? "", status is "cancelled" or "completed" ? "Secondary" : "Ink", 14);
            if (status == "cancelled") text.TextDecorations = TextDecorations.Strikethrough;
            if (step.Value<bool>("isVerification"))
            {
                var verify = new Run($"  {L("Verify", "验证")}") { FontSize = 11 };
                verify.SetResourceReference(TextElement.ForegroundProperty, "Secondary");
                text.Inlines.Add(verify);
            }
            row.Children.Add(text);
            steps.Children.Add(row);
        }
        return Capsule(steps);
    }

    private static Border JobsCard(JArray jobs)
    {
        var rows = new StackPanel();
        foreach (var job in Children(jobs))
        {
            var body = new StackPanel();
            body.Children.Add(Text(job.Value<string>("scope") ?? "", "Ink"));
            var description = job.Value<string>("report") ?? job.Value<string>("detail");
            if (!string.IsNullOrEmpty(description)) body.Children.Add(Text(description!, "Secondary", 12));
            rows.Children.Add(Capsule(new Expander
            {
                Header = Text($"{job.Value<string>("id")}  ·  {job.Value<string>("status")}  {job.Value<string>("elapsed")}", "Secondary"),
                Content = body,
            }, "Muted", false, 10));
        }
        return Capsule(new Expander
        {
            Header = Text($"{L("Subagents", "子代理")}  {jobs.Count}", "Secondary"),
            Content = rows,
        });
    }

    private Border PermissionCard(Conversation chat, JObject pending)
    {
        var change = pending["change"] as JObject;
        var panel = new StackPanel();
        panel.Children.Add(Text($"{(change == null ? L("Confirmation required", "需要确认") : L("Approve changes", "批准更改"))}  ·  {pending.Value<string>("tool_name")}"));
        panel.Children.Add(Text(pending.Value<string>("reason") ?? "", "Secondary", 12));
        if (change != null)
        {
            var preview = new StackPanel();
            var header = new DockPanel();
            var edit = AsyncButton(L("View in editor", "在编辑器中查看"), () => ShowDiffAsync(chat, pending));
            DockPanel.SetDock(edit, Dock.Right);
            header.Children.Add(edit);
            var name = Text($"{change.Value<string>("path")}    +{change.Value<int>("additions")}  −{change.Value<int>("deletions")}", "Secondary", 11);
            name.VerticalAlignment = VerticalAlignment.Center;
            header.Children.Add(name);
            preview.Children.Add(header);
            var lines = new TextBlock { FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 11 };
            var patch = (change.Value<string>("patch") ?? "").TrimEnd('\n').Split('\n');
            for (var i = 0; i < patch.Length; i++)
            {
                var line = patch[i];
                var added = i >= 2 && line.StartsWith("+", StringComparison.Ordinal);
                var removed = i >= 2 && line.StartsWith("-", StringComparison.Ordinal);
                var run = new Run(line.TrimEnd('\r'));
                run.SetResourceReference(TextElement.ForegroundProperty, added ? "Success" : removed ? "Danger" : "Secondary");
                lines.Inlines.Add(run);
                if (i + 1 < patch.Length) lines.Inlines.Add(new LineBreak());
            }
            preview.Children.Add(new ScrollViewer
            {
                Content = lines,
                MaxHeight = 220,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            });
            if (change.Value<bool>("truncated"))
                preview.Children.Add(Text(L("Only the beginning of the patch is shown.", "改动过长，只显示了前面一部分"), "Secondary", 11));
            panel.Children.Add(Capsule(preview, "Muted", false, 10));
            panel.Children.Add(Text(L("After approval, NanoPi checks that the file still matches the preview before writing.",
                "批准后，NanoPi 会在写入前检查文件是否仍与预览一致。"), "Secondary", 11));
        }
        else if (pending["arguments"]?.ToString() is string arguments && arguments.Length > 0 && arguments != "{}")
        {
            var detail = Text(arguments.Substring(0, Math.Min(2000, arguments.Length)), "Secondary", 11);
            detail.FontFamily = new FontFamily("Cascadia Mono, Consolas");
            panel.Children.Add(Capsule(new ScrollViewer { Content = detail, MaxHeight = 110 }, "Muted", false, 8));
        }
        var buttons = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 5, 0, 0) };
        void Add(string title, string decision, bool outline = false) =>
            buttons.Children.Add(AsyncButton(title, () => AnswerPermissionAsync(chat, pending, decision), outline));
        if (pending.Value<bool>("explainable") && !pending.Value<bool>("explaining"))
            Add(L("Explain this call", "解释这次调用"), "explain");
        Add(L("Deny", "拒绝"), "deny");
        Add(L("Let AI decide", "让 AI 决定"), "ai_decide");
        Add(L("Allow for this session", "本次会话允许"), "allow_session", true);
        Add(change != null ? L("Approve changes", "批准更改") : L("Allow once", "只允许这一次"), "allow_once", true);
        panel.Children.Add(buttons);
        return Capsule(panel);
    }

    private async Task<bool> AnswerPermissionAsync(Conversation chat, JObject pending, string decision, string? revision = null)
    {
        var answered = false;
        await WithClientAsync(async (api, cancel) =>
        {
            if (!SameCard(chat.Permission, pending)) throw new InvalidOperationException(L("The approval has settled.", "审批已结束。"));
            var requestId = pending.Value<long>("request_id");
            if (pending["change"] is JObject && decision is not ("deny" or "explain"))
                await api.RequestAsync(HttpMethod.Head, ChangePath(chat, requestId), null, cancel, requireSnapshotApproval: true);
            var body = new JObject
            {
                ["session_id"] = chat.Id,
                ["request_id"] = requestId,
                ["decision"] = decision,
            };
            if (revision != null) body["content"] = revision;
            var result = await api.PostAsync("/chat/permission", body, cancel);
            cancel.ThrowIfCancellationRequested();
            if (!result.Value<bool>("success"))
            {
                if (result.Value<string>("code") == "STALE_PERMISSION" && SameCard(chat.Permission, pending))
                    chat.Permission = null;
                throw new InvalidOperationException(result.Value<string>("error") ?? L("NanoPi could not accept the answer.", "NanoPi 未接受此回答。"));
            }
            if (SameCard(chat.Permission, pending) && decision != "explain") chat.Permission = null;
            answered = true;
            QueueRender();
        }, chat);
        return answered;
    }

    private static string ChangePath(Conversation chat, long requestId) =>
        $"/chat/permission/change?session_id={E(chat.Id)}&request_id={requestId}";

    private Task ShowDiffAsync(Conversation chat, JObject pending) => WithClientAsync(async (api, cancel) =>
    {
        if (diff != null && diffPermission != null && SameCard(diffPermission, pending))
        {
            diff.Activate();
            return;
        }

        var change = await api.RequestAsync(HttpMethod.Get, ChangePath(chat, pending.Value<long>("request_id")),
            null, cancel, requireSnapshotApproval: true);
        cancel.ThrowIfCancellationRequested();
        if (!SameCard(chat.Permission, pending)) return;

        var path = change.Value<string>("path") ?? "";
        var before = change.Value<string>("before") ?? "";
        var after = change.Value<string>("after") ?? "";
        var registry = components.GetService<IContentTypeRegistryService>();
        var types = components.GetService<IFileExtensionRegistryService>();
        var extension = System.IO.Path.GetExtension(path);
        var contentType = string.IsNullOrEmpty(extension) ? registry.GetContentType("text") : types.GetContentTypeForExtension(extension);
        if (contentType == null || contentType.TypeName == "UNKNOWN") contentType = registry.GetContentType("text");
        var buffers = components.GetService<ITextBufferFactoryService>();
        var left = buffers.CreateTextBuffer(before, contentType);
        var right = buffers.CreateTextBuffer(after, contentType);
        var difference = components.GetService<IDifferenceBufferFactoryService>()
            .CreateDifferenceBuffer(left, right, new StringDifferenceOptions(), disableEditing: false, wrapLeftBuffer: true);
        var viewer = components.GetService<IWpfDifferenceViewerFactoryService>().CreateDifferenceView(difference);
        viewer.ViewMode = DifferenceViewMode.SideBySide;
        var window = CreateWindow($"{L("Approve changes", "批准更改")} · {path}", 1050, 650);
        var layout = new DockPanel { Margin = new Thickness(8) };
        var buttons = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 4, 0, 0) };
        var error = Text("", "Danger", 12);
        DockPanel.SetDock(buttons, Dock.Bottom);
        DockPanel.SetDock(error, Dock.Bottom);
        layout.Children.Add(buttons);
        layout.Children.Add(error);
        layout.Children.Add(viewer.VisualElement);
        window.Content = layout;
        string? approved = null;
        var submitting = false;

        async Task AnswerDiffAsync(string decision)
        {
            if (submitting) return;
            var draft = right.CurrentSnapshot.GetText();
            submitting = true;
            answeringDiff = true;
            try
            {
                if (await AnswerPermissionAsync(chat, pending, decision, decision == "allow_once" && draft != after ? draft : null)
                    && decision == "allow_once") approved = draft;
            }
            finally
            {
                submitting = false;
                if (diff == window)
                {
                    answeringDiff = false;
                    if (!SameCard(chat.Permission, pending)) window.Close();
                    else error.Text = chat.Alert ?? "";
                }
            }
        }

        var accept = AsyncButton(L("Approve changes", "批准更改"), () => AnswerDiffAsync("allow_once"), true);
        buttons.Children.Add(ButtonFor(L("Inline / Side by side", "行内 / 并排"), () =>
            viewer.ViewMode = viewer.ViewMode == DifferenceViewMode.Inline ? DifferenceViewMode.SideBySide : DifferenceViewMode.Inline));
        buttons.Children.Add(AsyncButton(L("Deny", "拒绝"), () => AnswerDiffAsync("deny")));
        buttons.Children.Add(accept);
        window.PreviewKeyDown += (_, args) =>
        {
            if (args.Key != Key.S || Keyboard.Modifiers != ModifierKeys.Control || !accept.IsEnabled) return;
            args.Handled = true;
            accept.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        };

        diff?.Close();
        diffPermission = pending;
        diff = window;
        window.Closed += (_, _) =>
        {
            var edited = right.CurrentSnapshot.GetText();
            if (!viewer.IsClosed) viewer.Close();
            if (difference is IDisposable disposable) disposable.Dispose();
            if (diff != window) return;
            diff = null;
            diffPermission = null;
            answeringDiff = false;
            if (edited != after && edited != approved) OpenDraft(edited);
        };
        window.Show();
    }, chat);

    private Window CreateWindow(string title, double width, double height)
    {
        var window = new Window
        {
            Title = title, Width = width, Height = height, MinWidth = 360, MinHeight = 260,
            ShowInTaskbar = false, WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Background = (Brush)Resources["Canvas"], Foreground = (Brush)Resources["Ink"], FontFamily = FontFamily,
        };
        if (Window.GetWindow(this) is Window owner && owner.IsVisible) window.Owner = owner;
        window.Resources.MergedDictionaries.Add(Resources);
        return window;
    }

    private void OpenDraft(string draft, string? title = null)
    {
        var window = CreateWindow(title ?? L("Rejected change draft", "已拒绝的更改草稿"), 700, 450);
        window.Content = new TextBox
        {
            Text = draft, AcceptsReturn = true, AcceptsTab = true, FontFamily = new FontFamily("Consolas"),
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        window.Show();
    }

    private Border QuestionCard(Conversation chat, JObject pending)
    {
        var questions = Children(pending["questions"]).ToArray();
        if (questions.Length == 0) questions = new[] { pending };
        var panel = new StackPanel();
        var answers = new List<Func<object>>();
        var ready = new List<Func<bool>>();
        Button? submit = null;
        void RefreshReady() { if (submit != null) submit.IsEnabled = ready.All(hasValue => hasValue()); }
        foreach (var question in questions)
        {
            var labels = new HashSet<string>(StringComparer.Ordinal);
            var options = new WrapPanel { Margin = new Thickness(0, 4, 0, 4) };
            var kind = question.Value<string>("mode");
            var input = new TextBox { Margin = new Thickness(0, 2, 0, 7) };
            panel.Children.Add(Text(question.Value<string>("header") ?? L("Your input is needed", "需要你的输入"), "Brand", 11));
            panel.Children.Add(Text(question.Value<string>("question") ?? ""));
            foreach (var option in Children(question["options"]))
            {
                var label = option.Value<string>("label") ?? "";
                var choice = ButtonFor(label, () =>
                {
                    if (kind != "multiple")
                    {
                        labels.Clear();
                        labels.Add(label);
                        input.Clear();
                    }
                    else if (!labels.Add(label)) labels.Remove(label);
                    foreach (var button in options.Children.OfType<Button>())
                        button.SetResourceReference(Control.BackgroundProperty, labels.Contains((string)button.Content) ? "Selected" : "Canvas");
                    RefreshReady();
                }, true);
                choice.ToolTip = option.Value<string>("description");
                options.Children.Add(choice);
            }
            panel.Children.Add(options);
            if (kind == "text" || question.Value<bool?>("custom") != false)
            {
                Label(input, L("Enter an answer", "输入回答"));
                panel.Children.Add(input);
            }
            answers.Add(() => new { declined = false, selected = labels.ToArray(), text = string.IsNullOrWhiteSpace(input.Text) ? null : input.Text });
            ready.Add(() => labels.Count != 0 || !string.IsNullOrWhiteSpace(input.Text) || kind == "text");
            input.TextChanged += (_, _) =>
            {
                if (labels.Count > 0 && !string.IsNullOrWhiteSpace(input.Text))
                {
                    labels.Clear();
                    foreach (var button in options.Children.OfType<Button>())
                        button.SetResourceReference(Control.BackgroundProperty, "Canvas");
                }
                RefreshReady();
            };
        }

        async Task AnswerAsync(bool skip)
        {
            await WithClientAsync(async (api, cancel) =>
            {
                if (!SameCard(chat.Question, pending)) return;
                JObject body;
                if (skip) body = JObject.FromObject(new { declined = true, selected = Array.Empty<string>(), text = (string?)null });
                else if (answers.Count == 1) body = JObject.FromObject(answers[0]());
                else body = JObject.FromObject(new { responses = answers.Select(answer => answer()).ToArray() });
                body["session_id"] = chat.Id;
                body["request_id"] = pending.Value<long>("request_id");
                var response = await api.PostAsync("/chat/user-input", body, cancel);
                if (!response.Value<bool>("accepted"))
                    throw new InvalidOperationException(response.Value<string>("error") ?? L("NanoPi could not accept the answer.", "NanoPi 未接受此回答。"));
                if (SameCard(chat.Question, pending)) chat.Question = null;
                QueueRender();
            }, chat);
        }

        var buttons = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right };
        buttons.Children.Add(AsyncButton(L("Skip", "跳过"), () => AnswerAsync(true)));
        submit = ButtonFor(L("Submit", "提交"), async () =>
        {
            submit!.IsEnabled = false;
            try { await AnswerAsync(false); }
            finally { RefreshReady(); }
        }, true);
        RefreshReady();
        buttons.Children.Add(submit);
        panel.Children.Add(buttons);
        return Capsule(panel, "BrandSoft");
    }
}
