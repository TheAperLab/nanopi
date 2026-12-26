using System;
using System.Collections.Generic;
using System.Globalization;
using System.Threading.Tasks;
using System.Linq;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private Conversation? shown;
    private readonly List<ChatMessage> rendered = new();
    private StackPanel? liveMessage;
    private ChatMessage? liveContent;
    private int liveVersion;
    private JObject? landingPoem;
    private string welcomeDetail = "";

    private void SetPalette()
    {
        var palette = (JObject)WebUiAssets.Data["palettes"]![dark ? "dark" : "light"]!;
        foreach (var entry in palette.Properties())
        {
            var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(entry.Value.ToString()));
            brush.Freeze();
            Resources[entry.Name] = brush;
        }
        Resources["Code"] = Resources["Card"];
        // Not in the shared palette: the warning tint follows the GitHub theme pair.
        var warning = new SolidColorBrush((Color)ColorConverter.ConvertFromString(dark ? "#d29922" : "#9a6700"));
        warning.Freeze();
        Resources["Warning"] = warning;
        var theme = WebUiAssets.Data["themes"]![dark ? "dark" : "light"]!;
        var codeInk = theme["settings"]?[0]?["settings"]?.Value<string>("foreground") ?? "#e1e4e8";
        var codeBrush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(codeInk));
        codeBrush.Freeze();
        Resources["CodeInk"] = codeBrush;
    }

    private void ApplyLabels()
    {
        var hour = DateTime.Now.Hour;
        var period = hour < 6 ? "夜深了" : hour < 12 ? "早上好" : hour < 18 ? "下午好" : "晚上好";
        Greeting.Text = uiLanguage == "zh" ? "想从哪里入手？" : L(period, period);
        var poems = (JArray)WebUiAssets.Data["poems"]!;
        landingPoem ??= (JObject)poems[new Random().Next(poems.Count)]!;
        welcomeDetail = uiLanguage == "zh"
            ? $"{landingPoem.Value<string>("text")} —— {landingPoem.Value<string>("source")}"
            : L("What do you want to get done?", "今天要完成什么？");
        ConfigureModels.Content = L("Open settings", "去设置");
        Placeholder.Text = L("Ask anything", "问点什么");
        Footer.Text = L("NanoPi can make mistakes. Check important information.", "NanoPi 可能会出错，请核对重要信息。");
        FilesLabel.Text = L("Files", "文件");
        SessionsLabel.Text = L("Chat", "对话");
        TerminalLabel.Text = L("Terminal", "终端");
        QuickActionsLabel.Text = L("Quick actions", "快捷操作");
        NewChatLabel.Text = L("New chat", "新对话");
        StopAllLabel.Text = L("Stop all", "停止全部");
        SettingsLabel.Text = L("Settings", "设置");
        DeleteCancel.Content = L("Cancel", "取消");
        DeleteAccept.Content = L("Delete", "删除");
        DeleteConfirmTitle.Text = L("Delete this session?", "删除会话？");
        TerminalPlaceholder.Text = L("Enter a command", "输入命令，回车执行");
        Label(UsageButton, L("Context usage", "上下文使用率"));
        Label(BackToChat, L("Close file", "关闭文件"));
        Label(CloseTerminalButton, L("Close terminal", "关闭终端"));
        Label(ClearTerminalButton, L("Clear terminal", "清空终端"));
        AddTerminalToChatButton.Content = L("Add to chat", "添加到对话");
        Label(AddTerminalToChatButton, L("Add terminal output to chat", "将终端输出添加到对话"));
        Label(TerminalCommand, L("Enter a command", "输入命令，回车执行"));
        Label(SearchSessionsButton, L("Search sessions", "搜索会话"));
        Label(CloseNavigation, L("Close navigation", "关闭导航"));
        Label(NewChatButton, L("New chat", "新建会话"));
        Label(AttachButton, L("Attach files", "添加附件"));
        Label(SessionSearch, L("Search sessions", "搜索会话"));
        Label(ModelSearch, L("Search models", "搜索模型"));
        Label(Prompt, Placeholder.Text);
        Suggestions.Children.Clear();
        Suggestions.Children.Add(Text(L("Try these", "试试这些"), "Secondary", 11));
        var suggestions = new[]
        {
            L("Explain this project\x27s structure", "解释一下这个项目的结构"),
            L("Find and fix a bug", "找到并修复一个 bug"),
            L("Add tests for the current code", "为当前代码补充测试"),
        };
        for (var index = 0; index < suggestions.Length; index++)
        {
            var text = suggestions[index];
            var chip = ButtonFor(text, () => { Prompt.Text = text; Prompt.Focus(); });
            chip.MinHeight = 44;
            chip.Margin = new Thickness(0);
            chip.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            var row = new DockPanel();
            var trailing = Text("›", "Secondary", 16);
            DockPanel.SetDock(trailing, Dock.Right);
            row.Children.Add(trailing);
            row.Children.Add(Text($"✧  {text}", "Secondary", 14));
            chip.Content = row;
            var divider = new Border { Child = chip, BorderThickness = new Thickness(0, 0, 0, index < suggestions.Length - 1 ? 1 : 0) };
            divider.SetResourceReference(Border.BorderBrushProperty, "HairlineSoft");
            Suggestions.Children.Add(divider);
        }
        UpdateHeader();
    }

    private static void Label(FrameworkElement element, string text)
    {
        element.ToolTip = text;
        AutomationProperties.SetName(element, text);
    }

    private static TextBlock Text(string value, string color = "Ink", double size = 13)
    {
        var output = new TextBlock { Text = value, FontSize = size, TextWrapping = TextWrapping.Wrap };
        output.SetResourceReference(TextBlock.ForegroundProperty, color);
        return output;
    }

    private static Button ButtonFor(string text, Action action, bool outlined = false)
    {
        var button = new Button { Content = text, Margin = new Thickness(2, 0, 2, 0), MinHeight = 30 };
        if (outlined) button.SetResourceReference(Control.BorderBrushProperty, "Hairline");
        button.Click += (_, _) => action();
        return button;
    }

    private static Button AsyncButton(string text, Func<Task> action, bool outlined = false)
    {
        Button? button = null;
        button = ButtonFor(text, () =>
        {
            _ = RunAsync();
            async Task RunAsync()
            {
                button!.IsEnabled = false;
                try { await action(); }
                finally { button.IsEnabled = true; }
            }
        }, outlined);
        return button;
    }

    private static Border Capsule(UIElement child, string background = "Card", bool outlined = true, double radius = 16)
    {
        var border = new Border
        {
            Child = child,
            CornerRadius = new CornerRadius(radius),
            Padding = new Thickness(12, 9, 12, 9),
            Margin = new Thickness(0, 0, 0, 8),
        };
        border.SetResourceReference(Border.BackgroundProperty, background);
        if (outlined)
        {
            border.BorderThickness = new Thickness(1);
            border.SetResourceReference(Border.BorderBrushProperty, "Hairline");
        }
        return border;
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs args) => ApplyNavigation();
    private void ToggleNavigation(object sender, RoutedEventArgs args)
    {
        if (HasAuxiliaryPane) ShowChatPane();
        else { drawer = !drawer; ApplyNavigation(); }
    }
    private void DismissNavigation(object sender, MouseButtonEventArgs args) { drawer = false; ApplyNavigation(); }

    private void ApplyNavigation()
    {
        narrow = ActualWidth < 768;
        NavigationWidth.Width = new GridLength(narrow ? 0 : 268);
        Grid.SetColumnSpan(Navigation, narrow ? 2 : 1);
        Navigation.Width = narrow ? ActualWidth : double.NaN;
        Navigation.HorizontalAlignment = narrow ? HorizontalAlignment.Left : HorizontalAlignment.Stretch;
        Navigation.Visibility = !narrow || drawer ? Visibility.Visible : Visibility.Collapsed;
        Navigation.BorderThickness = new Thickness(0, 0, narrow ? 0 : 1, 0);
        CloseNavigation.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        Scrim.Visibility = narrow && drawer ? Visibility.Visible : Visibility.Collapsed;
        CompactHeader.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        Footer.Visibility = narrow ? Visibility.Collapsed : Visibility.Visible;
        ApplyChatColumns(Welcome.Visibility == Visibility.Visible);
        // Match the Web UI dock: keep the controls visible while cards, attachments and long drafts scroll.
        var extraHeight = Math.Max(0, ActualHeight - 320);
        CardScroll.MaxHeight = Math.Min(280, Math.Max(40, extraHeight / 2));
        AttachmentScroll.MaxHeight = Math.Min(140, Math.Max(24, extraHeight / 4));
        Prompt.MaxHeight = Math.Min(208, 48 + extraHeight / 4);
        UsageFrame.Width = Math.Min(320, Math.Max(0, ActualWidth - 32));
        UsageFrame.MaxHeight = ActualHeight / 2;
        AttachButton.Width = AttachButton.Height = SendButton.Width = SendButton.Height = ModelButton.Height = narrow ? 44 : 32;
        SendIcon.Width = SendIcon.Height = narrow ? 20 : 18;
        TerminalDirectory.Visibility = CloseTerminalButton.Visibility = narrow ? Visibility.Collapsed : Visibility.Visible;
        UpdateFileToolbar();
        SetSettingsLayout();
        SetModelPickerSize();
    }

    private void ApplyChatColumns(bool welcome)
    {
        var gutter = ActualWidth >= 1024 ? 40 : ActualWidth >= 640 ? 24 : 16;
        Transcript.Margin = new Thickness(gutter, ActualHeight <= 420 ? 8 : 24, gutter, 32);
        Transcript.MaxWidth = 840 - 2 * gutter;
        WelcomeContent.Margin = new Thickness(gutter + 16, 40, gutter + 16, 32);
        WelcomeContent.MaxWidth = 704 - 2 * (gutter + 16);
        ComposerDock.Margin = new Thickness(gutter, 0, gutter, welcome ? 16 : 8);
        ComposerDock.MaxWidth = welcome ? 704 - 2 * gutter : Transcript.MaxWidth;
    }

    private bool rebuildTranscript;

    private void ForceTranscript() => rebuildTranscript = true;

    private void RenderConversation()
    {
        var chat = selected;
        BootOverlay.Visibility = booting ? Visibility.Visible : Visibility.Collapsed;
        var welcome = chat == null || chat.Loaded && chat.Messages.Count == 0;
        if (welcome != (Welcome.Visibility == Visibility.Visible)) ApplyChatColumns(welcome);
        Welcome.Visibility = welcome ? Visibility.Visible : Visibility.Collapsed;
        TranscriptScroll.Visibility = welcome ? Visibility.Collapsed : Visibility.Visible;
        UpdateHeader();
        Prompt.MinHeight = welcome ? 48 : 40;
        UpdateComposerBorder();
        WelcomeDetail.Text = booting ? L("Connecting to NanoPi…", "正在连接 NanoPi…")
            : CurrentModel() == null ? L("No model configured", "还没有配置模型") : welcomeDetail;
        Suggestions.Visibility = !booting && CurrentModel() != null ? Visibility.Visible : Visibility.Collapsed;
        ConfigureModels.Visibility = !booting && client != null && CurrentModel() == null ? Visibility.Visible : Visibility.Collapsed;
        var error = connectionError ?? chat?.Alert ?? notice;
        Alert.Visibility = error == null ? Visibility.Collapsed : Visibility.Visible;
        AlertText.Text = error ?? "";
        AlertText.SetResourceReference(TextBlock.ForegroundProperty, connectionError != null || chat?.AlertError == true ? "Danger" : "Secondary");
        AlertAction.Content = connectionError != null ? L("Retry", "重试") : L("Dismiss", "关闭");

        var changeSession = chat != shown;
        var offset = TranscriptScroll.VerticalOffset;
        var stick = changeSession || TranscriptScroll.ScrollableHeight - offset < 120;
        var restoreOffset = rebuildTranscript && !stick;
        if (changeSession || rebuildTranscript || chat == null)
        {
            if (changeSession) CardScroll.ScrollToHome();
            Transcript.Children.Clear();
            rendered.Clear();
            shown = chat;
            liveMessage = null;
            liveContent = null;
            rebuildTranscript = false;
        }
        if (chat != null)
        {
            if (!chat.Loaded)
            {
                Transcript.Children.Clear();
                Transcript.Children.Add(Text(L("Loading…", "正在加载…"), "Secondary"));
            }
            else
            {
                var current = chat.Messages;
                if (rendered.Count == 0 && Transcript.Children.Count != 0) Transcript.Children.Clear();
                for (var index = rendered.Count; index < current.Count; index++)
                {
                    var item = current[index];
                    var content = new StackPanel();
                    if (item == chat.Reply)
                    {
                        liveMessage = content;
                        liveContent = item;
                        liveVersion = item.Version;
                    }
                    FillMessage(content, item, chat.Reply == item && chat.Running);
                    var isUser = item.Role == "user";
                    var row = new Grid { Margin = new Thickness(0, 0, 0, 24) };
                    if (isUser)
                    {
                        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(15, GridUnitType.Star) });
                        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(85, GridUnitType.Star) });
                        content.HorizontalAlignment = HorizontalAlignment.Right;
                        Grid.SetColumn(content, 1);
                    }
                    row.Children.Add(content);
                    Transcript.Children.Add(row);
                    rendered.Add(item);
                }
                if (liveMessage != null && liveContent != null)
                {
                    if (liveVersion != liveContent.Version || !chat.Running)
                    {
                        FillMessage(liveMessage, liveContent, chat.Running && liveContent == chat.Reply);
                        liveVersion = liveContent.Version;
                    }
                    if (!chat.Running) { liveMessage = null; liveContent = null; }
                }
            }
        }
        if (stick) TranscriptScroll.ScrollToEnd();
        else if (restoreOffset) TranscriptScroll.ScrollToVerticalOffset(offset);
        RenderCards(chat);
        RenderUsage();
        RenderSend();
    }

    private static string FormatTokens(long n) => n switch
    {
        < 1000 => n.ToString(CultureInfo.InvariantCulture),
        < 10000 => (n / 1000d).ToString("0.0", CultureInfo.InvariantCulture) + "k",
        < 1000000 => Math.Floor(n / 1000d + 0.5).ToString(CultureInfo.InvariantCulture) + "k",
        < 10000000 => (n / 1000000d).ToString("0.0", CultureInfo.InvariantCulture) + "M",
        _ => Math.Floor(n / 1000000d + 0.5).ToString(CultureInfo.InvariantCulture) + "M",
    };

    private void RenderUsage()
    {
        var current = CurrentModel();
        var chat = selected;
        var stats = chat?.Stats;
        var window = current?.Value<long?>("context_window");
        var estimate = CurrentContextEstimate(window);
        var used = estimate?.Value<long?>("tokens");
        var count = window.GetValueOrDefault();
        var percent = used.HasValue && count > 0 ? 100d * used.Value / count : estimate?.Value<double?>("percent");
        var percentage = percent.HasValue ? $" ({percent.Value.ToString("0.0", CultureInfo.InvariantCulture)}%)" : "";
        var context = $"{(used.HasValue ? FormatTokens(used.Value) : "?")} / {(count > 0 ? FormatTokens(count) : "?")}{percentage}";
        usageContextLabel = context;
        var input = (stats?.Value<long>("input") ?? 0) + (stats?.Value<long>("cache_read") ?? 0) + (stats?.Value<long>("cache_write") ?? 0);
        var cache = input > 0 ? $"  ·  {L("Cache", "缓存")} {100d * Math.Min(1, (double)(stats?.Value<long>("cache_read") ?? 0) / input):0}%" : "";
        var cost = stats?.Value<double>("cost") ?? 0;
        var costText = cost > 0 ? $"  ·  {FormatCost(cost)}" : "";
        var turn = chat?.Running == false ? chat.TurnStats : null;
        const string unavailable = "上下文压缩过，会话累计无法从记录重建";
        var billed = chat?.StatsUnavailable != null ? $"  ·  {L(unavailable, unavailable)}"
            : stats == null ? "" : $"  ·  {FormatTokens(input + stats.Value<long>("output"))} tokens{cache}{costText}";
        var turnText = turn == null ? ""
            : $"  ·  {L("Turn", "本轮")} {FormatDuration(turn.Value<long>("duration_ms"))} · {FormatTokens(TurnTokens(turn))} tokens";
        Usage.Text = stats == null && chat?.StatsUnavailable == null && turn == null ? "" : $"{context} ›{billed}{turnText}";
        UsageButton.Visibility = Usage.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        if (UsagePopup.IsOpen) RenderUsageDetail();
    }

    private static long TurnTokens(JObject turn) =>
        turn.Value<long>("prompt_tokens") + turn.Value<long>("cached_tokens") + turn.Value<long>("completion_tokens");

    private static string FormatDuration(long milliseconds)
    {
        if (milliseconds < 1000) return $"{Math.Max(0, milliseconds)}ms";
        if (milliseconds < 60000) return (milliseconds / 1000d).ToString("0.0", CultureInfo.InvariantCulture) + "s";
        return $"{milliseconds / 60000}m{(milliseconds % 60000 + 500) / 1000:00}s";
    }

    private void ToggleUsage(object sender, RoutedEventArgs args)
    {
        UsagePopup.IsOpen = !UsagePopup.IsOpen;
        if (UsagePopup.IsOpen) RenderUsageDetail();
    }

    private string usageContextLabel = "";

    private static DockPanel DetailRow(string label, string value)
    {
        var row = new DockPanel { Margin = new Thickness(0, 2, 0, 2) };
        var right = Text(value, "Ink", 11);
        DockPanel.SetDock(right, Dock.Right);
        row.Children.Add(right);
        row.Children.Add(Text(label, "Secondary", 11));
        return row;
    }

    private void RenderUsageDetail()
    {
        UsageDetail.Children.Clear();
        var chat = selected;
        var stats = chat?.Stats;
        var estimate = CurrentContextEstimate(CurrentModel()?.Value<long?>("context_window"));
        var title = new DockPanel { Margin = new Thickness(0, 0, 0, 4) };
        var readout = Text(usageContextLabel, "Ink", 11);
        DockPanel.SetDock(readout, Dock.Right);
        title.Children.Add(readout);
        var heading = Text(L("Context usage", "上下文使用率"), "Ink", 11);
        heading.FontWeight = FontWeights.Medium;
        title.Children.Add(heading);
        UsageDetail.Children.Add(title);

        var segments = Children(estimate?["breakdown"]).ToArray();
        if (segments.Length != 0)
        {
            var meter = new Grid { Height = 6, Margin = new Thickness(0, 4, 0, 8) };
            foreach (var segment in segments)
            {
                var tokens = Math.Max(0, segment.Value<long>("tokens"));
                var swatch = new Border();
                swatch.SetResourceReference(Border.BackgroundProperty, "Brand");
                try
                {
                    if (segment.Value<string>("color") is string color)
                        swatch.Background = (Brush)new BrushConverter().ConvertFromInvariantString(color);
                }
                catch (FormatException) { }
                Grid.SetColumn(swatch, meter.ColumnDefinitions.Count);
                meter.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(tokens, GridUnitType.Star) });
                meter.Children.Add(swatch);
            }
            UsageDetail.Children.Add(meter);
        }
        if (estimate?.Value<long?>("message_count") is long messages)
            UsageDetail.Children.Add(DetailRow(L("Messages", "消息数"), messages.ToString(CultureInfo.InvariantCulture)));
        foreach (var segment in segments)
        {
            var tokens = Math.Max(0, segment.Value<long>("tokens"));
            var row = new DockPanel { Margin = new Thickness(0, 2, 0, 2) };
            var dot = new System.Windows.Shapes.Ellipse { Width = 8, Height = 8, VerticalAlignment = VerticalAlignment.Center };
            try
            {
                if (segment.Value<string>("color") is string color)
                    dot.Fill = (Brush)new BrushConverter().ConvertFromInvariantString(color);
            }
            catch (FormatException) { }
            DockPanel.SetDock(dot, Dock.Left);
            row.Children.Add(dot);
            var count = Text(FormatTokens(tokens), "Ink", 11);
            DockPanel.SetDock(count, Dock.Right);
            row.Children.Add(count);
            var name = Text(segment.Value<string>("label") ?? "", "Secondary", 11);
            name.Margin = new Thickness(8, 0, 8, 0);
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            name.TextWrapping = TextWrapping.NoWrap;
            row.Children.Add(name);
            UsageDetail.Children.Add(row);
        }
        if (estimate?.Value<long?>("compact_threshold") is long threshold && threshold > 0)
            UsageDetail.Children.Add(DetailRow(L("Auto-compact threshold", "自动压缩阈值"), FormatTokens(threshold)));
        if (estimate?.Value<long?>("provider_input") is long providerInput && providerInput > 0)
            UsageDetail.Children.Add(DetailRow(L("Provider input", "供应商输入"), FormatTokens(providerInput)));
        var input = (stats?.Value<long>("input") ?? 0) + (stats?.Value<long>("cache_read") ?? 0) + (stats?.Value<long>("cache_write") ?? 0);
        if (input > 0)
            UsageDetail.Children.Add(DetailRow(L("Cache hit rate", "Cache 命中率"),
                $"{Math.Min(100, 100d * (stats?.Value<long>("cache_read") ?? 0) / input):0}%"));
        if (stats?.Value<long>("cache_read") is long cached && cached > 0)
            UsageDetail.Children.Add(DetailRow(L("Cache read", "Cache 读取"), FormatTokens(cached)));
        if (chat?.StatsUnavailable != null)
            UsageDetail.Children.Add(Text(L("The transcript was compacted; totals cannot be rebuilt.", "上下文压缩过，会话累计无法从记录重建"), "Secondary", 11));
        else if (stats != null)
        {
            UsageDetail.Children.Add(DetailRow(L("Session tokens", "会话累计 tokens"), FormatTokens(input + stats.Value<long>("output"))));
            var cost = stats.Value<double>("cost");
            if (cost > 0)
                UsageDetail.Children.Add(DetailRow(L("Session cost", "会话累计费用"), FormatCost(cost)));
        }
        if (chat?.Running == false && chat.TurnStats is JObject turn)
        {
            UsageDetail.Children.Add(DetailRow(L("Turn duration", "本轮耗时"), FormatDuration(turn.Value<long>("duration_ms"))));
            UsageDetail.Children.Add(DetailRow(L("Turn tokens", "本轮 tokens"), FormatTokens(TurnTokens(turn))));
        }
        if (segments.Length == 0 && chat?.StatsUnavailable == null)
            UsageDetail.Children.Add(Text(L("Context estimate unavailable", "上下文估算暂不可用"), "Secondary", 11));
    }

    private JObject? CurrentContextEstimate(long? window) =>
        selected?.Stats?["context_usage"] is JObject estimate && estimate.Value<long?>("context_window") == window
            ? estimate : null;

    private void PromptChanged(object sender, TextChangedEventArgs args)
    {
        if (Placeholder == null) return;
        draftEdits++;
        Placeholder.Visibility = Prompt.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        RenderSend();
    }

    private void RenderSend()
    {
        if (SendButton == null) return;
        var running = selected?.Running == true;
        SendIcon.Data = Geometry.Parse(running ? "M7,4 H17 Q20,4 20,7 V17 Q20,20 17,20 H7 Q4,20 4,17 V7 Q4,4 7,4 Z" : "M12,19 V5.75 M6.5,10.5 L12,5 L17.5,10.5");
        if (running) SendIcon.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, "BrandInk");
        else SendIcon.Fill = Brushes.Transparent;
        Label(SendButton, running ? L("Stop", "停止") : L("Send", "发送"));
        SendButton.IsEnabled = client != null && (running || !booting && !sending && !changingMode && !changingDirectory
            && attachmentReads == 0 && selected?.Loaded != false
            && CurrentModel() != null && (!string.IsNullOrWhiteSpace(Prompt.Text) || attachments.Count != 0 || contextItems.Count != 0));
        AttachButton.IsEnabled = client != null;
        ModelButton.IsEnabled = client != null;
        if (connectionError == null && CurrentRejectedDrafts() is { Count: > 0 })
        {
            Alert.Visibility = Visibility.Visible;
            AlertText.Text = (selected == null ? notice : selected.Alert) ?? L("A message was not sent.", "有一条消息未发送。");
            AlertAction.Content = L("Restore draft", "恢复草稿");
            AlertAction.IsEnabled = CanRestoreDraft();
        }
        else AlertAction.IsEnabled = true;
    }

    private void ComposerFocusChanged(object sender, DependencyPropertyChangedEventArgs args) => UpdateComposerBorder();

    private void UpdateComposerBorder()
    {
        var docked = selected?.Messages.Count > 0;
        ComposerFrame.SetResourceReference(Border.BorderBrushProperty,
            ComposerFrame.IsKeyboardFocusWithin ? "FocusEdge" : docked ? "HairlineSoft" : "FieldEdge");
    }
}
