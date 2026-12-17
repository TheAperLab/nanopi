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
    private DirectoryChange? pendingDirectoryChange;

    private IEnumerable<(string Id, string Name)> SettingsSections()
    {
        yield return ("appearance", L("Appearance", "外观"));
        yield return ("models", L("Models", "模型"));
        yield return ("skills", L("Skills", "技能"));
        yield return ("mcp", "MCP");
        yield return ("workspace", L("Workspace", "工作区"));
        yield return ("about", L("About", "关于"));
    }

    private void SettingsClick(object sender, RoutedEventArgs args)
    {
        if (settingsLifetime == null) settingsLifetime = new CancellationTokenSource();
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
        SettingsFrame.Margin = new Thickness(narrow ? 0 : 20);
        SettingsFrame.CornerRadius = new CornerRadius(narrow ? 0 : 16);
        SettingsFrame.MaxHeight = narrow ? double.PositiveInfinity : 720;
        SettingsNavigationWidth.Width = new GridLength(narrow ? tabs ? ActualWidth : 0 : 208);
        SettingsNavigation.Visibility = tabs ? Visibility.Visible : Visibility.Collapsed;
        SettingsContent.Visibility = !narrow || settingsDetail ? Visibility.Visible : Visibility.Collapsed;
        SettingsBack.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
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
        var titleBar = new DockPanel();
        var close = ButtonFor("×", CloseSettings);
        Label(close, L("Close settings", "关闭设置"));
        DockPanel.SetDock(close, Dock.Right);
        titleBar.Children.Add(close);
        var title = Text(L("Settings", "设置"), "Ink", 14);
        title.VerticalAlignment = VerticalAlignment.Center;
        titleBar.Children.Add(title);
        SettingsTabs.Children.Add(titleBar);
        foreach (var (id, name) in SettingsSections())
        {
            var row = ButtonFor(name, () =>
            {
                settingsDetail = true;
                SelectSettingsPage(id);
            });
            row.HorizontalContentAlignment = HorizontalAlignment.Left;
            if (id == section) row.SetResourceReference(Control.BackgroundProperty, "Selected");
            SettingsTabs.Children.Add(row);
        }
        SetSettingsLayout();
        SettingsPage.Children.Clear();
        SettingsScroll.ScrollToHome();
        var heading = Text(SettingsSections().First(item => item.Id == section).Name, "Ink", 24);
        heading.Margin = new Thickness(0, 0, 0, 16);
        SettingsPage.Children.Add(heading);
        if (section == "appearance")
        {
            RenderAppearance();
            return;
        }

        if (section == "about")
        {
            SettingsPage.Children.Add(Capsule(Text(L("NanoPi · nanopi webui", "NanoPi · nanopi webui"), "Secondary")));
            return;
        }

        if (client is not NanopiClient api)
        {
            SettingsPage.Children.Add(Text(L("Connect to NanoPi to load settings.", "请连接 NanoPi 后加载设置。"), "Secondary"));
            return;
        }
        _ = LoadSettingsAsync(api, section, cancel);
    }

    private void RenderAppearance()
    {
        var theme = new StackPanel();
        theme.Children.Add(Text(L("Theme", "主题")));
        var buttons = new WrapPanel { Margin = new Thickness(0, 7, 0, 0) };
        foreach (var (choice, label) in new[]
        {
            ("system", L("System", "跟随系统")),
            ("light", L("Light", "浅色")),
            ("dark", L("Dark", "深色")),
        })
        {
            var button = ButtonFor(label, () =>
            {
                themeChoice = choice;
                ApplyThemeChoice();
                WriteUiPreference("Theme", choice);
                RenderConversation();
                if (FileText.Visibility != Visibility.Visible) RenderFile();
                SelectSettingsPage("appearance");
            }, outlined: choice == themeChoice);
            if (choice == themeChoice) button.SetResourceReference(Control.BackgroundProperty, "Selected");
            buttons.Children.Add(button);
        }
        theme.Children.Add(buttons);
        SettingsPage.Children.Add(Capsule(theme));

        var languages = new StackPanel();
        languages.Children.Add(Text(L("Language", "语言")));
        var list = new WrapPanel { Margin = new Thickness(0, 7, 0, 0) };
        foreach (var (locale, label) in new[] { ("zh", "简体中文"), ("en", "English") })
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
            }, outlined: uiLanguage == locale);
            list.Children.Add(choice);
        }
        languages.Children.Add(list);
        SettingsPage.Children.Add(Capsule(languages));
    }

    private void ReadUiPreferences()
    {
        try
        {
            using var prefs = Registry.CurrentUser.OpenSubKey(@"Software\NanoPi\VisualStudio");
            if (prefs?.GetValue("Theme") is string theme && theme is "system" or "light" or "dark") themeChoice = theme;
            if (prefs?.GetValue("Language") is string locale && locale is "en" or "zh") uiLanguage = locale;
        }
        catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException or IOException) { }
        ApplyThemeChoice();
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
        _ = Dispatcher.InvokeAsync(() =>
        {
            if (connected != null) RefreshSystemTheme();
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
                    var skills = await api.GetAsync("/skills", cancel);
                    cancel.ThrowIfCancellationRequested();
                    foreach (var skill in Children(skills))
                    {
                        var name = skill.Value<string>("name") ?? "";
                        var description = skill.Value<string>("description") ?? "";
                        var use = ButtonFor($"/skill:{name}", () =>
                        {
                            Prompt.Text = $"/skill:{name} ";
                            CloseSettings();
                            ShowChatPane();
                            Prompt.Focus();
                        }, true);
                        var list = new StackPanel();
                        list.Children.Add(use);
                        list.Children.Add(Text(description, "Secondary", 12));
                        SettingsPage.Children.Add(Capsule(list));
                    }
                    if (!Children(skills).Any()) SettingsPage.Children.Add(Text(L("No skills loaded.", "没有已加载的技能。"), "Secondary"));
                    break;
                case "mcp":
                    var query = project.Length == 0 ? "" : $"?project_hash={E(project)}";
                    var status = await api.GetAsync($"/mcp/status{query}", cancel);
                    cancel.ThrowIfCancellationRequested();
                    RenderMcp(status);
                    break;
                case "workspace":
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
            var unavailable = status.Value<string>("unavailable_reason") == "not_built"
                ? L("MCP is unavailable in this build.", "当前构建未包含 MCP。")
                : L("MCP is unloaded in this workspace.", "当前工作区未加载 MCP。");
            SettingsPage.Children.Add(Text(unavailable, "Secondary"));
            return;
        }

        var servers = Children(status["servers"]).ToArray();
        if (servers.Length == 0) SettingsPage.Children.Add(Text(L("No MCP servers configured.", "未配置 MCP 服务器。"), "Secondary"));
        foreach (var server in servers)
        {
            var content = new StackPanel();
            content.Children.Add(Text(server.Value<string>("name") ?? ""));
            var source = server.Value<string>("source");
            var transport = server.Value<string>("transport");
            var state = server.Value<string>("status") ?? L("Configured", "已配置");
            content.Children.Add(Text(string.Join("  ·  ", new[] { transport, source, state }.Where(value => !string.IsNullOrEmpty(value))), "Secondary", 11));
            if (server.Value<string>("error") is string error) content.Children.Add(Text(error, "Danger", 11));
            SettingsPage.Children.Add(Capsule(content));
        }
        if (status.Value<bool?>("trusted") == false)
        {
            var blocked = string.Join("\n", status["blocked"]?.Values<string>() ?? Enumerable.Empty<string>());
            SettingsPage.Children.Add(Text($"{L("Workspace MCP configuration requires trust.", "工作区 MCP 配置需要信任。")}\n{blocked}", "Secondary", 11));
        }
    }

    private void RenderWorkspaceSettings(NanopiClient api, JToken current, CancellationToken cancel)
    {
        var form = new StackPanel();
        var field = new TextBox { Text = current.Value<string>("working_dir") ?? directory };
        var error = Text("", "Danger", 12);
        AddSettingField(form, L("Current directory", "当前目录"), field);
        form.Children.Add(AsyncButton(L("Change directory", "切换目录"), async () =>
        {
            var connection = Token;
            var path = field.Text.Trim();
            if (path.Length == 0 || changingDirectory || connection.IsCancellationRequested) return;
            changingDirectory = true;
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
        }, true));
        form.Children.Add(error);
        SettingsPage.Children.Add(Capsule(form));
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
        var title = Text(label, "Ink", 12);
        title.Margin = new Thickness(0, 8, 0, 3);
        panel.Children.Add(title);
        Label(field, label);
        field.MinHeight = 36;
        if (hint != null) field.ToolTip = hint;
        panel.Children.Add(field);
    }
}
