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
    private Conversation? drawnJobsConversation;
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
        if (drawnJobsConversation != chat || !JToken.DeepEquals(drawnJobs, jobs))
        {
            drawnJobsConversation = chat;
            drawnJobs = jobs;
            jobsCard.Content = jobs?.Count > 0 ? JobsCard(chat!, jobs) : null;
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

    private Border? PlanCard(JArray plan, bool streaming)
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
        var heading = Text($"{done}/{items.Length} {L("steps", "步骤")}", "Ink", 13);
        heading.FontWeight = FontWeights.Medium;
        heading.TextTrimming = TextTrimming.CharacterEllipsis;
        heading.TextWrapping = TextWrapping.NoWrap;
        title.Children.Add(heading);
        var currentText = Text(current.Value<string>("text") ?? "", "Secondary", 13);
        currentText.Margin = new Thickness(6, 0, 0, 0);
        currentText.TextTrimming = TextTrimming.CharacterEllipsis;
        currentText.TextWrapping = TextWrapping.NoWrap;
        currentText.VerticalAlignment = VerticalAlignment.Center;
        title.Children.Add(currentText);
        steps.Children.Add(title);
        foreach (var step in items)
        {
            var status = step.Value<string>("status");
            var row = new DockPanel { Margin = new Thickness(0, 2, 0, 2) };
            // An in-progress step spins whether or not the reply still streams.
            FrameworkElement icon = status == "in_progress" ? Spinner("Brand")
                : Text(status switch { "completed" => "✓", "cancelled" => "×", _ => "●" },
                    status == "completed" ? "Success" : "Secondary", 12);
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

    private Border JobsCard(Conversation chat, JArray jobs)
    {
        var rows = new StackPanel();
        var active = Children(jobs).Where(job => job.Value<string>("status") is "running" or "queued").ToArray();
        var completed = Children(jobs).Count(job => job.Value<string>("status") == "completed");
        foreach (var job in Children(jobs))
        {
            var body = new StackPanel { Margin = new Thickness(0, 0, 0, 6) };
            var meta = new WrapPanel();
            meta.Children.Add(Text(job.Value<string>("id") ?? "", "Secondary", 11));
            meta.Children.Add(Text($"  {job.Value<string>("status")}", "Secondary", 11));
            if (job.Value<string>("elapsed") is string elapsed && elapsed.Length != 0)
                meta.Children.Add(Text($"  {elapsed}", "Secondary", 11));
            if (job.Value<long?>("toolUses") is long tools) meta.Children.Add(Text($"  {tools} tools", "Secondary", 11));
            if (job.Value<long?>("tokens") is long tokens) meta.Children.Add(Text($"  {tokens} tokens", "Secondary", 11));
            body.Children.Add(meta);
            body.Children.Add(Text(job.Value<string>("scope") ?? "", "Ink"));
            if (job["recentActivities"]?.Last?.Value<string>() is string activity && activity.Length != 0)
                body.Children.Add(Text(activity, "Secondary", 11));
            var description = job.Value<string>("report") ?? job.Value<string>("detail");
            if (!string.IsNullOrEmpty(description))
                body.Children.Add(new ScrollViewer
                {
                    Content = Text(description!, "Secondary", 11),
                    MaxHeight = 192,
                    VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                });
            rows.Children.Add(Capsule(body, "Muted", false, 12));
        }
        var header = new DockPanel();
        if (active.Length != 0)
        {
            var dot = new System.Windows.Shapes.Ellipse { Width = 6, Height = 6, VerticalAlignment = VerticalAlignment.Center };
            dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, "Brand");
            dot.Margin = new Thickness(0, 0, 8, 0);
            DockPanel.SetDock(dot, Dock.Left);
            header.Children.Add(dot);
        }
        header.Children.Add(Text(active.Length > 0
            ? $"{L("Subagents", "子代理")}  {string.Join(" · ", active.Select(job => job.Value<string>("scope") ?? job.Value<string>("id")))}"
            : $"{L("Subagents", "子代理")}  {completed}/{jobs.Count} {L("tasks succeeded", "个任务成功")}", "Secondary"));
        var disclosure = new Expander
        {
            Header = header,
            Content = rows,
            IsExpanded = chat.JobsExpanded ?? active.Length > 0,
        };
        void RememberDisclosure(object sender, RoutedEventArgs args)
        {
            if (args.Source == disclosure) chat.JobsExpanded = disclosure.IsExpanded;
        }
        disclosure.Expanded += RememberDisclosure;
        disclosure.Collapsed += RememberDisclosure;
        disclosure.SetResourceReference(StyleProperty, "TranscriptExpander");
        return Capsule(disclosure);
    }

    private Brush Tint(string resource, byte alpha)
    {
        if (TryFindResource(resource) is SolidColorBrush brush)
            return new SolidColorBrush(Color.FromArgb(alpha, brush.Color.R, brush.Color.G, brush.Color.B));
        return Brushes.Transparent;
    }

    private Border PermissionCard(Conversation chat, JObject pending)
    {
        var change = pending["change"] as JObject;
        var explaining = pending.Value<bool>("explaining");
        var panel = new StackPanel();

        var heading = new DockPanel { Margin = new Thickness(0, 0, 0, 4) };
        // ShieldAlert in a muted circle, as the browser card leads with.
        var shield = new Border
        {
            Width = 28, Height = 28, CornerRadius = new CornerRadius(14), Margin = new Thickness(0, 0, 10, 0),
            Child = new System.Windows.Shapes.Path
            {
                Width = 15, Height = 15, Stretch = Stretch.Uniform, StrokeThickness = 1.6,
                Data = Geometry.Parse(
                    "M20,13 C20,18 16.5,20.5 12.34,21.95 A1,1 0 0 1 11.67,21.94 C7.5,20.5 4,18 4,13 V6 A1,1 0 0 1 5,5 C7,5 9.5,3.8 11.24,2.28 A1,1 0 0 1 12.76,2.28 C14.51,3.81 17,5 19,5 A1,1 0 0 1 20,6 Z M12,8 V12 M12,16 L12.01,16"),
                HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center,
            },
        };
        shield.SetResourceReference(Border.BackgroundProperty, "Muted");
        ((System.Windows.Shapes.Path)shield.Child).SetResourceReference(System.Windows.Shapes.Shape.StrokeProperty, "Secondary");
        DockPanel.SetDock(shield, Dock.Left);
        heading.Children.Add(shield);
        var titles = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        var titleLine = new DockPanel();
        var titleText = Text(change == null ? L("Confirmation required", "需要确认") : L("Approve changes", "批准更改"));
        titleText.FontWeight = FontWeights.Medium;
        DockPanel.SetDock(titleText, Dock.Left);
        titleLine.Children.Add(titleText);
        var toolName = Text(pending.Value<string>("tool_name") ?? "", "Secondary", 11);
        toolName.Margin = new Thickness(8, 0, 0, 0);
        toolName.VerticalAlignment = VerticalAlignment.Center;
        titleLine.Children.Add(toolName);
        titles.Children.Add(titleLine);
        titles.Children.Add(Text(pending.Value<string>("reason") ?? "", "Secondary", 12));
        heading.Children.Add(titles);
        panel.Children.Add(heading);

        if (change != null)
        {
            var preview = new StackPanel();
            var header = new DockPanel { Margin = new Thickness(0, 0, 0, 4) };
            var edit = AsyncButton(L("View in editor", "在编辑器中查看"), () => ShowDiffAsync(chat, pending));
            DockPanel.SetDock(edit, Dock.Right);
            header.Children.Add(edit);
            var deletions = Text($"-{change.Value<int>("deletions")}", "Danger", 11);
            deletions.VerticalAlignment = VerticalAlignment.Center;
            deletions.Margin = new Thickness(6, 0, 8, 0);
            DockPanel.SetDock(deletions, Dock.Right);
            header.Children.Add(deletions);
            var additions = Text($"+{change.Value<int>("additions")}", "Success", 11);
            additions.VerticalAlignment = VerticalAlignment.Center;
            additions.Margin = new Thickness(6, 0, 0, 0);
            DockPanel.SetDock(additions, Dock.Right);
            header.Children.Add(additions);
            if (change.Value<bool>("created"))
            {
                var created = new Border
                {
                    CornerRadius = new CornerRadius(4), Padding = new Thickness(6, 0, 6, 0), Margin = new Thickness(6, 0, 0, 0),
                    Child = Text(L("New file", "新文件"), "Success", 11), VerticalAlignment = VerticalAlignment.Center,
                };
                DockPanel.SetDock(created, Dock.Right);
                header.Children.Add(created);
            }
            var name = Text(change.Value<string>("path") ?? "", "Ink", 11);
            name.FontFamily = new FontFamily("Cascadia Mono, Consolas");
            name.VerticalAlignment = VerticalAlignment.Center;
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            name.TextWrapping = TextWrapping.NoWrap;
            name.ToolTip = change.Value<string>("path");
            header.Children.Add(name);
            preview.Children.Add(header);

            var patchLines = new StackPanel();
            var patch = (change.Value<string>("patch") ?? "").TrimEnd('\n').Split('\n');
            for (var i = 0; i < patch.Length; i++)
            {
                var line = patch[i].TrimEnd('\r');
                // Only the first two lines are the ---/+++ file headers; a
                // content line such as "++i;" still reads as an addition.
                var headerLine = i < 2 || line.StartsWith("@@", StringComparison.Ordinal);
                var added = !headerLine && line.StartsWith("+", StringComparison.Ordinal);
                var removed = !headerLine && line.StartsWith("-", StringComparison.Ordinal);
                var text = new TextBlock
                {
                    Text = line.Length == 0 ? " " : line,
                    FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 11,
                    TextWrapping = TextWrapping.NoWrap,
                };
                text.SetResourceReference(TextBlock.ForegroundProperty, added ? "Success" : removed ? "Danger" : "Secondary");
                if (headerLine) text.Opacity = 0.7;
                var row = new Border { Padding = new Thickness(4, 0, 4, 0) };
                if (added) row.Background = Tint("Success", 24);
                else if (removed) row.Background = Tint("Danger", 24);
                row.Child = text;
                patchLines.Children.Add(row);
            }
            preview.Children.Add(new ScrollViewer
            {
                Content = patchLines,
                MaxHeight = 288,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            });
            if (change.Value<bool>("truncated"))
                preview.Children.Add(Text(L("Only the beginning of the patch is shown.", "改动过长，只显示了前面一部分"), "Secondary", 11));
            panel.Children.Add(Capsule(preview, "Muted", false, 10));
        }
        else if (pending["arguments"]?.ToString() is string arguments && arguments.Length > 0 && arguments != "{}")
        {
            var detail = Text(arguments.Substring(0, Math.Min(2000, arguments.Length)), "Secondary", 11);
            detail.FontFamily = new FontFamily("Cascadia Mono, Consolas");
            panel.Children.Add(Capsule(new ScrollViewer { Content = detail, MaxHeight = 128 }, "Muted", false, 8));
        }
        panel.Children.Add(Text(explaining
            ? change != null
                ? L("The explanation follows; decide here afterwards: approve, allow for the session, or deny.",
                    "解释如下，读完后在这里决定：批准更改、本次会话允许，或拒绝。")
                : L("The explanation follows; decide here afterwards: allow once, allow for the session, or deny.",
                    "解释如下，读完后在这里决定：只允许这一次、本次会话允许，或拒绝。")
            : change != null
                ? L("Nothing is written yet: approval writes it. Deny and approve apply to this call only.",
                    "文件还没有改动：批准后才写入。拒绝和批准更改都只针对这一次调用。")
                : L("Deny and allow once cover this call only; allow for the session remembers the tool; let AI decide hands this kind of call to the model.",
                    "拒绝和只允许这一次都只针对这一次调用；本次会话允许会记住这个工具；让 AI 决定则由模型裁决这一类调用。"), "Secondary", 11));

        var buttons = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 5, 0, 0) };
        void Add(string title, string decision, bool outline = false) =>
            buttons.Children.Add(AsyncButton(title, () => AnswerPermissionAsync(chat, pending, decision), outline));
        if (pending.Value<bool>("explainable") && !explaining)
            Add(L("Explain this call", "解释这次调用"), "explain");
        Add(L("Deny", "拒绝"), "deny");
        Add(L("Let AI decide", "让 AI 决定"), "ai_decide");
        Add(L("Allow for this session", "本次会话允许"), "allow_session", true);
        Add(change != null ? L("Approve changes", "批准更改") : L("Allow once", "只允许这一次"), "allow_once", true);
        panel.Children.Add(buttons);
        return Capsule(panel);
    }

    private async Task AnswerPermissionAsync(Conversation chat, JObject pending, string decision, string? revision = null)
    {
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
            QueueRender();
        }, chat);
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
        var submitting = false;

        async Task AnswerDiffAsync(string decision)
        {
            if (submitting) return;
            var draft = right.CurrentSnapshot.GetText();
            submitting = true;
            answeringDiff = true;
            try
            {
                await AnswerPermissionAsync(chat, pending, decision, decision == "allow_once" && draft != after ? draft : null);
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
            if (edited != after) OpenDraft(edited, L("Change draft", "更改草稿"));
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
        var submit = ButtonFor(L("Submit", "提交"), () => { }, true);
        void RefreshReady()
        {
            var complete = ready.All(hasValue => hasValue());
            submit.IsEnabled = complete;
            submit.SetResourceReference(Control.BackgroundProperty, complete ? "Ink" : "Muted");
            submit.SetResourceReference(Control.ForegroundProperty, complete ? "Canvas" : "Secondary");
        }
        foreach (var question in questions)
        {
            var index = answers.Count;
            var labels = new HashSet<string>(StringComparer.Ordinal);
            var options = new WrapPanel { Margin = new Thickness(0, 4, 0, 4) };
            var kind = question.Value<string>("mode");
            var input = new TextBox { Margin = new Thickness(0, 2, 0, 7) };
            var header = new DockPanel();
            var heading = Text(question.Value<string>("header") ?? L("Your input is needed", "需要你的输入"), "Brand", 11);
            heading.FontWeight = FontWeights.Medium;
            DockPanel.SetDock(heading, Dock.Left);
            header.Children.Add(heading);
            if (questions.Length > 1)
            {
                var counter = Text($"{index + 1}/{questions.Length}", "Secondary", 11);
                counter.Margin = new Thickness(8, 0, 0, 0);
                DockPanel.SetDock(counter, Dock.Left);
                header.Children.Add(counter);
            }
            panel.Children.Add(header);
            panel.Children.Add(Text(question.Value<string>("question") ?? ""));
            var optionButtons = new List<Button>();
            void PaintOptions()
            {
                foreach (var button in optionButtons)
                {
                    var chosen = labels.Contains((string)button.Tag);
                    button.SetResourceReference(Control.BackgroundProperty, chosen ? "Brand" : "Canvas");
                    button.SetResourceReference(Control.ForegroundProperty, chosen ? "BrandInk" : "Ink");
                    button.SetResourceReference(Control.BorderBrushProperty, chosen ? "Brand" : "Hairline");
                }
            }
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
                    PaintOptions();
                    RefreshReady();
                }, true);
                choice.Tag = label;
                choice.ToolTip = option.Value<string>("description");
                optionButtons.Add(choice);
                options.Children.Add(choice);
            }
            panel.Children.Add(options);
            if (kind == "text" || question.Value<bool?>("custom") != false)
            {
                Label(input, kind == "text" ? L("Enter an answer", "输入回答") : L("Or enter a custom answer", "或输入自定义回答"));
                panel.Children.Add(input);
            }
            answers.Add(() => new { declined = false, selected = labels.ToArray(), text = string.IsNullOrWhiteSpace(input.Text) ? null : input.Text });
            ready.Add(() => labels.Count != 0 || !string.IsNullOrWhiteSpace(input.Text) || kind == "text");
            input.TextChanged += (_, _) =>
            {
                if (labels.Count > 0 && !string.IsNullOrWhiteSpace(input.Text))
                {
                    labels.Clear();
                    PaintOptions();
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
        submit.Click += (_, _) =>
        {
            submit.IsEnabled = false;
            _ = SubmitAsync();
            async Task SubmitAsync()
            {
                try { await AnswerAsync(false); }
                finally { RefreshReady(); }
            }
        };
        RefreshReady();
        buttons.Children.Add(submit);
        panel.Children.Add(buttons);
        return Capsule(panel, "BrandSoft");
    }
}
