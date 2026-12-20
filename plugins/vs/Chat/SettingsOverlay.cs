using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using Microsoft.Win32;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private CancellationTokenSource? settingsLifetime;
    private CancellationTokenSource? settingsPageLifetime;
    private string settingsSection = "appearance";
    private bool settingsDetail;
    private string themeChoice = "dark";
    private bool notificationsEnabled;
    private string? workspaceNotice;
    private DirectoryChange? pendingDirectoryChange;

    private static IEnumerable<(string Id, string Name, string Glyph)> SettingsSections()
    {
        yield return ("appearance", L("Appearance", "外观"), "◐");
        yield return ("models", L("Models", "模型"), "▣");
        yield return ("skills", L("Skills", "技能"), "✧");
        yield return ("mcp", "MCP", "⇄");
        yield return ("workspace", L("Workspace", "工作区"), "▤");
        yield return ("about", L("About", "关于"), "ⓘ");
    }

    private void SettingsClick(object sender, RoutedEventArgs args)
    {
        if (settingsLifetime == null)
        {
            settingsLifetime = new CancellationTokenSource();
            foreach (var flow in oauthFlows.Values) flow.TimedOut = false;
        }
        drawer = false;
        ApplyNavigation();
        settingsDetail = !narrow;
        SettingsOverlay.Visibility = Visibility.Visible;
        SelectSettingsPage(settingsSection);
        SettingsOverlay.MoveFocus(new TraversalRequest(FocusNavigationDirection.First));
    }

    private void CloseSettingsClick(object sender, RoutedEventArgs args) => CloseSettings();
    private void DismissSettings(object sender, MouseButtonEventArgs args) => CloseSettings();

    private void SettingsKeyDown(object sender, KeyEventArgs args)
    {
        if (args.Key != Key.Escape) return;
        args.Handled = true;
        CloseSettings();
    }

    private void CloseSettings()
    {
        if (settingsLifetime == null) return;
        settingsPageLifetime?.Cancel();
        settingsPageLifetime?.Dispose();
        settingsPageLifetime = null;
        settingsLifetime.Cancel();
        settingsLifetime.Dispose();
        settingsLifetime = null;
        DetachOAuthCards();
        SettingsOverlay.Visibility = Visibility.Collapsed;
        SettingsPage.Children.Clear();
    }

    private void BackToSettingsClick(object sender, RoutedEventArgs args)
    {
        settingsDetail = false;
        SetSettingsLayout();
    }

    private void SetSettingsLayout()
    {
        if (SettingsOverlay == null || SettingsOverlay.Visibility != Visibility.Visible) return;
        var tabs = !narrow || !settingsDetail;
        // The settings page is a full-screen surface, like the browser overlay.
        SettingsNavigationWidth.Width = new GridLength(narrow ? tabs ? ActualWidth : 0 : 264);
        SettingsNavigation.Visibility = tabs ? Visibility.Visible : Visibility.Collapsed;
        SettingsContent.Visibility = !narrow || settingsDetail ? Visibility.Visible : Visibility.Collapsed;
        SettingsBack.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        SettingsClose.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        SettingsBackBottom.Visibility = tabs ? Visibility.Visible : Visibility.Collapsed;
        SettingsBackBottom.VerticalAlignment = narrow ? VerticalAlignment.Bottom : VerticalAlignment.Stretch;
    }

    private void SelectSettingsPage(string section)
    {
        if (settingsLifetime == null) return;
        settingsSection = section;
        settingsPageLifetime?.Cancel();
        settingsPageLifetime?.Dispose();
        settingsPageLifetime = CancellationTokenSource.CreateLinkedTokenSource(settingsLifetime.Token);
        var cancel = settingsPageLifetime.Token;
        SettingsTabs.Children.Clear();
        var title = Text(L("Settings", "设置"), "Ink", 15);
        title.FontWeight = FontWeights.Medium;
        title.Margin = new Thickness(8, 14, 0, 14);
        SettingsTabs.Children.Add(title);
        foreach (var (id, name, glyph) in SettingsSections())
        {
            var row = ButtonFor("", () =>
            {
                settingsDetail = true;
                SelectSettingsPage(id);
            });
            var content = new DockPanel { MinHeight = 40 };
            var icon = Text(glyph, "Secondary", 14);
            icon.Width = 22;
            icon.VerticalAlignment = VerticalAlignment.Center;
            DockPanel.SetDock(icon, Dock.Left);
            content.Children.Add(icon);
            var label = Text(name, id == section ? "Ink" : "Secondary", 14);
            label.VerticalAlignment = VerticalAlignment.Center;
            if (id == section) label.FontWeight = FontWeights.Medium;
            content.Children.Add(label);
            row.Content = content;
            row.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            row.Padding = new Thickness(10, 0, 10, 0);
            if (id == section) row.SetResourceReference(Control.BackgroundProperty, "Selected");
            SettingsTabs.Children.Add(row);
        }
        SettingsBackBottom.Content = $"←  {L("Back", "返回")}";
        SetSettingsLayout();
        DetachOAuthCards();
        SettingsPage.Children.Clear();
        SettingsScroll.ScrollToHome();
        var heading = Text(SettingsSections().First(item => item.Id == section).Name, "Ink", 24);
        heading.Margin = new Thickness(0, 0, 0, 4);
        SettingsPage.Children.Add(heading);
        if (section == "appearance")
        {
            SettingsPage.Children.Add(Text(L("Choose the interface theme. System follows the OS light/dark setting.",
                "选择界面主题。跟随系统会响应操作系统的浅色/深色设置。"), "Secondary", 12));
            RenderAppearance();
            return;
        }

        if (section == "about")
        {
            SettingsPage.Children.Add(Text(L("NanoPi's Visual Studio interface, rewritten in WPF; visuals follow Memoh.",
                "NanoPi 的 Visual Studio 界面，使用 WPF 重写，视觉参考 Memoh。"), "Secondary", 12));
            var card = new StackPanel();
            card.Children.Add(AboutRow(L("Frontend", "前端"), "WPF tool window"));
            card.Children.Add(AboutRow(L("Design", "设计"), "Memoh-inspired clean-room"));
            card.Children.Add(AboutRow(L("Backend", "后端"), "nanopi webui"));
            SettingsPage.Children.Add(Capsule(card, "Muted", false));
            return;
        }

        if (client is not NanopiClient api)
        {
            SettingsPage.Children.Add(Text(L("Connect to NanoPi to load settings.", "请连接 NanoPi 后加载设置。"), "Secondary"));
            return;
        }
        _ = LoadSettingsAsync(api, section, cancel);
    }

    private static DockPanel AboutRow(string label, string value)
    {
        var row = new DockPanel { Margin = new Thickness(0, 3, 0, 3) };
        var right = Text(value, "Ink", 12);
        DockPanel.SetDock(right, Dock.Right);
        row.Children.Add(right);
        row.Children.Add(Text(label, "Secondary", 12));
        return row;
    }

    private void RenderAppearance()
    {
        var cards = new System.Windows.Controls.Primitives.UniformGrid { Columns = narrow ? 1 : 3, Margin = new Thickness(0, 16, 0, 0) };
        foreach (var (choice, label, glyph) in new[]
        {
            ("system", L("System", "跟随系统"), "▣"),
            ("light", L("Light", "浅色"), "☀"),
            ("dark", L("Dark", "深色"), "☾"),
        })
        {
            var body = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            var title = new DockPanel();
            var icon = Text(glyph, choice == themeChoice ? "Ink" : "Secondary", 14);
            DockPanel.SetDock(icon, Dock.Left);
            title.Children.Add(icon);
            var name = Text(label, choice == themeChoice ? "Ink" : "Secondary", 13);
            name.FontWeight = FontWeights.Medium;
            name.Margin = new Thickness(8, 0, 0, 0);
            name.VerticalAlignment = VerticalAlignment.Center;
            title.Children.Add(name);
            body.Children.Add(title);
            var hint = Text(choice == themeChoice ? L("Current selection", "当前选择") : L("Click to switch", "点击切换"),
                "Secondary", 11);
            hint.Opacity = 0.7;
            hint.Margin = new Thickness(0, 4, 0, 0);
            body.Children.Add(hint);
            var card = ButtonFor("", () =>
            {
                themeChoice = choice;
                ApplyThemeChoice();
                WriteUiPreference("Theme", choice);
                RenderConversation();
                if (FileText.Visibility != Visibility.Visible) RenderFile();
                SelectSettingsPage("appearance");
            });
            card.Content = new Border { Child = body, Height = 64 };
            card.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            card.Padding = new Thickness(12, 0, 12, 0);
            card.Margin = new Thickness(0, 0, 8, 8);
            card.SetResourceReference(Control.BackgroundProperty, choice == themeChoice ? "Selected" : "Muted");
            if (choice == themeChoice) card.SetResourceReference(Control.BorderBrushProperty, "Hairline");
            cards.Children.Add(card);
        }
        SettingsPage.Children.Add(cards);

        var languages = new Border { BorderThickness = new Thickness(0, 0, 0, 1), Padding = new Thickness(0, 16, 0, 16) };
        languages.SetResourceReference(Border.BorderBrushProperty, "HairlineSoft");
        var languageRow = new DockPanel();
        var languageButtons = new WrapPanel();
        DockPanel.SetDock(languageButtons, Dock.Right);
        languageRow.Children.Add(languageButtons);
        var languageText = new StackPanel();
        var languageTitle = Text(L("Language", "语言"), "Ink", 13);
        languageTitle.FontWeight = FontWeights.Medium;
        languageText.Children.Add(languageTitle);
        languageText.Children.Add(Text(L("Switch the interface language.", "切换界面语言。"), "Secondary", 11));
        languageRow.Children.Add(languageText);
        languages.Child = languageRow;
        foreach (var (locale, label) in new[] { ("zh", "中文"), ("en", "English") })
        {
            var choice = ButtonFor(label, () =>
            {
                uiLanguage = locale;
                WriteUiPreference("Language", locale);
                ApplyLabels();
                RenderComposer();
                RenderConversation();
                RefreshSidebar();
                SelectSettingsPage("appearance");
            });
            choice.MinHeight = 30;
            choice.SetResourceReference(Control.BackgroundProperty, uiLanguage == locale ? "Ink" : "Transparent");
            choice.SetResourceReference(Control.ForegroundProperty, uiLanguage == locale ? "Canvas" : "Secondary");
            choice.SetResourceReference(Control.BorderBrushProperty, uiLanguage == locale ? "Ink" : "Hairline");
            languageButtons.Children.Add(choice);
        }
        SettingsPage.Children.Add(languages);

        var notifications = new Border { BorderThickness = new Thickness(0, 0, 0, 1), Padding = new Thickness(0, 16, 0, 16) };
        notifications.SetResourceReference(Border.BorderBrushProperty, "HairlineSoft");
        var notificationRow = new DockPanel();
        var toggle = ButtonFor(notificationsEnabled ? L("On", "已开启") : L("Enable", "开启"), () =>
        {
            notificationsEnabled = !notificationsEnabled;
            WriteUiPreference("Notifications", notificationsEnabled ? "1" : "0");
            SelectSettingsPage("appearance");
        });
        toggle.MinHeight = 30;
        toggle.SetResourceReference(Control.BorderBrushProperty, notificationsEnabled ? "Brand" : "Hairline");
        toggle.SetResourceReference(Control.BackgroundProperty, notificationsEnabled ? "BrandSoft" : "Transparent");
        toggle.SetResourceReference(Control.ForegroundProperty, notificationsEnabled ? "Brand" : "Secondary");
        DockPanel.SetDock(toggle, Dock.Right);
        notificationRow.Children.Add(toggle);
        var notificationText = new StackPanel();
        var notificationTitle = Text(L("Completion notification", "完成通知"), "Ink", 13);
        notificationTitle.FontWeight = FontWeights.Medium;
        notificationText.Children.Add(notificationTitle);
        notificationText.Children.Add(Text(L("When the IDE is in the background, a finished turn flashes the taskbar icon.",
            "页面在后台时，回合完成会闪烁任务栏图标。"), "Secondary", 11));
        notificationRow.Children.Add(notificationText);
        notifications.Child = notificationRow;
        SettingsPage.Children.Add(notifications);
    }

    private void ReadUiPreferences()
    {
        try
        {
            using var prefs = Registry.CurrentUser.OpenSubKey(@"Software\NanoPi\VisualStudio");
            if (prefs?.GetValue("Theme") is string theme && theme is "system" or "light" or "dark") themeChoice = theme;
            if (prefs?.GetValue("Language") is string locale && locale is "en" or "zh") uiLanguage = locale;
            notificationsEnabled = prefs?.GetValue("Notifications") as string == "1";
        }
        catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException or IOException) { }
        ApplyThemeChoice();
    }

    private static string? ReadUiPreference(string key)
    {
        try
        {
            using var prefs = Registry.CurrentUser.OpenSubKey(@"Software\NanoPi\VisualStudio");
            return prefs?.GetValue(key) as string;
        }
        catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException or IOException)
        {
            return null;
        }
    }

    private static void WriteUiPreference(string key, string value)
    {
        try
        {
            using var prefs = Registry.CurrentUser.CreateSubKey(@"Software\NanoPi\VisualStudio");
            prefs?.SetValue(key, value);
        }
        catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException or IOException) { }
    }

    private bool UseDarkTheme()
    {
        if (themeChoice == "system")
        {
            try { return Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) is 0; }
            catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException or IOException) { }
        }
        return themeChoice != "light";
    }

    private void ApplyThemeChoice()
    {
        dark = UseDarkTheme();
        SetPalette();
        ForceTranscript();
    }

    private void SystemThemeChanged(object sender, UserPreferenceChangedEventArgs args) =>
        _ = workspace.JoinableTaskFactory.RunAsync(async () =>
        {
            await workspace.JoinableTaskFactory.SwitchToMainThreadAsync(alwaysYield: true);
            if (!workspace.IsClosing && connected != null) RefreshSystemTheme();
        });

    private void RefreshSystemTheme()
    {
        if (themeChoice != "system" || dark == UseDarkTheme()) return;
        ApplyThemeChoice();
        RenderConversation();
        if (FilePane.Visibility == Visibility.Visible && FileText.Visibility != Visibility.Visible) RenderFile();
    }

    private async Task LoadSettingsAsync(NanopiClient api, string section, CancellationToken cancel)
    {
        var loading = Text(L("Loading…", "加载中…"), "Secondary");
        SettingsPage.Children.Add(loading);
        try
        {
            switch (section)
            {
                case "models":
                    var config = (JObject)await api.GetAsync("/config", cancel);
                    cancel.ThrowIfCancellationRequested();
                    RenderProviders(api, config, cancel);
                    break;
                case "skills":
                    SettingsPage.Children.Add(Text(L("Picking a skill inserts it into the composer; the agent runs it once sent.",
                        "选择一个技能会把它插入到输入框，发送后由 agent 执行。"), "Secondary", 12));
                    var skills = await api.GetAsync("/skills", cancel);
                    cancel.ThrowIfCancellationRequested();
                    foreach (var skill in Children(skills))
                    {
                        var name = skill.Value<string>("name") ?? "";
                        var description = skill.Value<string>("description") ?? "";
                        var body = new DockPanel();
                        var glyph = new Border
                        {
                            Width = 28, Height = 28, CornerRadius = new CornerRadius(8), Margin = new Thickness(0, 0, 10, 0),
                            Child = Text("✧", "Secondary", 14), VerticalAlignment = VerticalAlignment.Center,
                        };
                        glyph.SetResourceReference(Border.BackgroundProperty, "Muted");
                        ((TextBlock)glyph.Child).TextAlignment = TextAlignment.Center;
                        DockPanel.SetDock(glyph, Dock.Left);
                        body.Children.Add(glyph);
                        var lines = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
                        var title = Text($"/skill:{name}", "Ink", 12);
                        title.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
                        lines.Children.Add(title);
                        if (description.Length != 0) lines.Children.Add(Text(description, "Secondary", 11));
                        body.Children.Add(lines);
                        var use = ButtonFor("", () =>
                        {
                            Prompt.Text = $"/skill:{name} ";
                            CloseSettings();
                            ShowChatPane();
                            Prompt.Focus();
                        });
                        use.Content = body;
                        use.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                        use.SetResourceReference(Control.BorderBrushProperty, "Hairline");
                        use.Margin = new Thickness(0, 6, 0, 0);
                        SettingsPage.Children.Add(use);
                    }
                    if (!Children(skills).Any())
                    {
                        var empty = new StackPanel { Margin = new Thickness(0, 24, 0, 0) };
                        var text = Text(L("No skills available yet", "还没有可用技能"), "Secondary", 13);
                        text.TextAlignment = TextAlignment.Center;
                        empty.Children.Add(text);
                        var hint = Text(L("Drop skills into the workspace skill directory and refresh.", "把技能放到工作区的 skill 目录后刷新。"), "Secondary", 11);
                        hint.TextAlignment = TextAlignment.Center;
                        hint.Opacity = 0.7;
                        empty.Children.Add(hint);
                        SettingsPage.Children.Add(empty);
                    }
                    break;
                case "mcp":
                    SettingsPage.Children.Add(Text(L("MCP servers configured for this workspace. The agent calls their tools in the conversation.",
                        "当前工作区配置的 MCP 服务器。工具仍由 agent 在会话中调用。"), "Secondary", 12));
                    var query = project.Length == 0 ? "" : $"?project_hash={E(project)}";
                    var status = await api.GetAsync($"/mcp/status{query}", cancel);
                    cancel.ThrowIfCancellationRequested();
                    RenderMcp(status);
                    break;
                case "workspace":
                    SettingsPage.Children.Add(Text(L("The working directory of the current session. New sessions use it after a switch.",
                        "当前会话的工作目录。切换后新会话会使用新的目录。"), "Secondary", 12));
                    var current = await api.GetAsync("/project", cancel);
                    cancel.ThrowIfCancellationRequested();
                    RenderWorkspaceSettings(api, current, cancel);
                    break;
            }
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error) { SettingsPage.Children.Add(Text(error.Message, "Danger", 12)); }
        finally { SettingsPage.Children.Remove(loading); }
    }

    private void RenderMcp(JToken status)
    {
        if (!status.Value<bool>("available"))
        {
            var notLoaded = status.Value<string>("unavailable_reason") == "not_loaded";
            var card = new StackPanel();
            card.Children.Add(Text(notLoaded ? L("MCP is not loaded in this workspace", "当前工作区未加载 MCP")
                : L("This build does not include MCP", "当前构建不含 MCP"), "Warning", 12));
            card.Children.Add(Text(notLoaded
                ? L("Check modules.disabled in settings.json and the --modules launch flag.", "检查 settings.json 中的 modules.disabled 和启动参数 --modules。")
                : L("This build strips mcp-lite, so configured MCP servers never load.", "此构建剔除了 mcp-lite，配置了 MCP 服务器也不会被加载。"), "Secondary", 11));
            SettingsPage.Children.Add(Capsule(card));
            return;
        }

        if (status.Value<bool?>("trusted") == false)
            SettingsPage.Children.Add(Text(L("MCP is not trusted in this project yet; servers may be hidden.",
                "当前项目尚未信任 MCP，服务器可能被隐藏。"), "Warning", 11));
        var servers = Children(status["servers"]).ToArray();
        if (servers.Length == 0)
        {
            var empty = new StackPanel { Margin = new Thickness(0, 24, 0, 0) };
            var text = Text(L("No MCP servers yet", "还没有 MCP 服务器"), "Secondary", 13);
            text.TextAlignment = TextAlignment.Center;
            empty.Children.Add(text);
            var hint = Text(L("Add an MCP server to the configuration file and refresh.", "在配置文件中添加 MCP server 后刷新。"), "Secondary", 11);
            hint.TextAlignment = TextAlignment.Center;
            hint.Opacity = 0.7;
            empty.Children.Add(hint);
            SettingsPage.Children.Add(empty);
        }
        foreach (var server in servers)
        {
            var row = new DockPanel();
            var dot = new System.Windows.Shapes.Ellipse { Width = 8, Height = 8, Margin = new Thickness(0, 0, 10, 0), VerticalAlignment = VerticalAlignment.Center };
            dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty,
                server.Value<string>("error") != null ? "Danger"
                : server.Value<string>("status") is "connected" or "ready" ? "Success" : "Secondary");
            DockPanel.SetDock(dot, Dock.Left);
            row.Children.Add(dot);
            var lines = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            var name = Text(server.Value<string>("name") ?? "", "Ink", 12);
            name.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
            lines.Children.Add(name);
            var details = new List<string> { server.Value<string>("status") ?? L("Configured", "已配置") };
            if (server.Value<string>("transport") is string transport) details.Add(transport);
            if (server.Value<long?>("tool_count") is long tools) details.Add($"{tools} tools");
            lines.Children.Add(Text(string.Join("  ·  ", details), "Secondary", 11));
            if (server.Value<string>("source") is string source) lines.Children.Add(Text(source, "Secondary", 11));
            if (server.Value<string>("error") is string error) lines.Children.Add(Text(error, "Danger", 11));
            row.Children.Add(lines);
            SettingsPage.Children.Add(Capsule(row));
        }
        if (status.Value<bool?>("trusted") == false)
        {
            var blocked = string.Join("\n", status["blocked"]?.Values<string>() ?? Enumerable.Empty<string>());
            if (blocked.Length != 0) SettingsPage.Children.Add(Text(blocked, "Secondary", 11));
        }
    }

    private void RenderWorkspaceSettings(NanopiClient api, JToken current, CancellationToken cancel)
    {
        var form = new StackPanel();
        var field = new TextBox { Text = current.Value<string>("working_dir") ?? directory };
        var error = Text("", "Danger", 12);
        var notice = Text(workspaceNotice ?? "", "Success", 11);
        notice.VerticalAlignment = VerticalAlignment.Center;
        notice.Visibility = workspaceNotice == null ? Visibility.Collapsed : Visibility.Visible;
        AddSettingField(form, L("Current directory", "当前目录"), field);
        var actions = new DockPanel { Margin = new Thickness(0, 8, 0, 0) };
        var submit = AsyncButton(L("Change directory", "切换目录"), async () =>
        {
            var connection = Token;
            var path = field.Text.Trim();
            if (path.Length == 0 || changingDirectory || connection.IsCancellationRequested) return;
            changingDirectory = true;
            workspaceNotice = null;
            notice.Visibility = Visibility.Collapsed;
            error.Text = "";
            RenderSend();
            try
            {
                var change = new DirectoryChange(api, path);
                pendingDirectoryChange = change;
                var switchError = await ConfirmDirectoryChangeAsync(change, connection);
                var result = await api.GetAsync("/project", connection);
                connection.ThrowIfCancellationRequested();
                var nextDirectory = result.Value<string>("working_dir");
                var nextProject = result.Value<string>("project_hash");
                if (nextDirectory == null || nextProject == null)
                    throw new InvalidOperationException(L("NanoPi did not report the current directory.", "NanoPi 没有返回当前目录。"));
                if (nextDirectory != directory || nextProject != project)
                {
                    directory = nextDirectory;
                    project = nextProject;
                    sessions = new JArray();
                    pickingFiles = false;
                    filesPath = null;
                    fileTreeRevision++;
                    ProjectName.Text = Path.GetFileName(directory.TrimEnd('\\', '/'));
                    _ = RefreshProjectSubtitleAsync(api, directory, connection);
                    NewChatClick(this, new RoutedEventArgs());
                    await RefreshSessionsAsync(api, connection);
                }
                if (switchError != null)
                {
                    if (!cancel.IsCancellationRequested) error.Text = switchError;
                    else SetAlert(selected, switchError, true);
                    return;
                }
                workspaceNotice = L("The working directory changed; new sessions use it.", "工作目录已切换；新会话会使用该目录。");
                if (!cancel.IsCancellationRequested) SelectSettingsPage("workspace");
            }
            catch (Exception) when (connection.IsCancellationRequested) { }
            catch (Exception exception)
            {
                client = null;
                connectionError = exception.Message;
                RenderConversation();
            }
            finally
            {
                if (!connection.IsCancellationRequested)
                {
                    changingDirectory = false;
                    RenderSend();
                }
            }
        }, true);
        DockPanel.SetDock(submit, Dock.Right);
        actions.Children.Add(submit);
        actions.Children.Add(notice);
        actions.Children.Add(error);
        form.Children.Add(actions);
        SettingsPage.Children.Add(Capsule(form, "Muted", false));
        var recent = current["recent_dirs"]?.Values<string>().OfType<string>() ?? Enumerable.Empty<string>();
        foreach (var path in recent)
            SettingsPage.Children.Add(ButtonFor(path, () => field.Text = path));
    }

    private async Task<string?> ConfirmDirectoryChangeAsync(DirectoryChange change, CancellationToken cancel)
    {
        async Task<string?> SendAsync()
        {
            try
            {
                var result = await change.Client.PostAsync("/cd", new { path = change.Path, request_id = change.Id }, cancel);
                return result.Value<bool>("success")
                    ? null : result.Value<string>("message") ?? L("Could not change directory.", "无法切换目录。");
            }
            catch (NanopiApiException error) when ((int)error.Status < 500) { return error.Message; }
        }

        string? failure;
        try { failure = await SendAsync(); }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
            // A lost response leaves the mutation in flight. The daemon joins
            // a retry with the same ID to that operation before replying.
            failure = await SendAsync();
        }
        cancel.ThrowIfCancellationRequested();
        if (pendingDirectoryChange == change) pendingDirectoryChange = null;
        return failure;
    }

    private sealed class DirectoryChange
    {
        public DirectoryChange(NanopiClient client, string path) { Client = client; Path = path; }
        public NanopiClient Client { get; }
        public string Path { get; }
        public string Id { get; } = Guid.NewGuid().ToString("N");
    }

    private static void AddSettingField(Panel panel, string label, Control field, string? hint = null)
    {
        var title = new DockPanel { Margin = new Thickness(0, 8, 0, 3) };
        var name = Text(label, "Ink", 12);
        name.FontWeight = FontWeights.Medium;
        DockPanel.SetDock(name, Dock.Left);
        title.Children.Add(name);
        if (hint != null)
        {
            var note = Text(hint, "Secondary", 11);
            note.Margin = new Thickness(6, 0, 0, 0);
            note.TextWrapping = TextWrapping.Wrap;
            title.Children.Add(note);
        }
        panel.Children.Add(title);
        Label(field, label);
        field.MinHeight = 36;
        panel.Children.Add(field);
    }
}
