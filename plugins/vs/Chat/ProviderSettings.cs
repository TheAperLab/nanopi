using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private static readonly HttpMethod Patch = new("PATCH");
    private int providerFormRevision;
    private readonly Dictionary<string, OAuthFlow> oauthFlows = new(StringComparer.Ordinal);
    private readonly Dictionary<(string Provider, CancellationToken Connection), JoinableTask<OAuthFlow>> oauthStarts = new();

    // Offered when the daemon lists no presets, same fallback as the browser.
    private static readonly JObject[] FallbackPresets =
    {
        new() { ["id"] = "anthropic", ["display_name"] = "Anthropic", ["type"] = "anthropic",
            ["default_base_url"] = "https://api.anthropic.com", ["requires_api_key"] = true },
        new() { ["id"] = "openai", ["display_name"] = "OpenAI", ["type"] = "openai",
            ["default_base_url"] = "https://api.openai.com/v1", ["requires_api_key"] = true },
        new() { ["id"] = "openrouter", ["display_name"] = "OpenRouter", ["type"] = "openai",
            ["default_base_url"] = "https://openrouter.ai/api/v1", ["requires_api_key"] = true },
        new() { ["id"] = "deepseek", ["display_name"] = "DeepSeek", ["type"] = "openai",
            ["default_base_url"] = "https://api.deepseek.com/v1", ["requires_api_key"] = true },
        new() { ["id"] = "openai-compatible", ["display_name"] = "OpenAI-compatible", ["type"] = "openai",
            ["default_base_url"] = "", ["requires_api_key"] = false },
    };

    private sealed class OAuthFlow
    {
        public OAuthFlow(string provider, string flowId, bool owned)
        {
            Provider = provider;
            FlowId = flowId;
            Owned = owned;
        }
        public string Provider { get; }
        public string FlowId { get; }
        public bool Owned { get; }
        public JObject? Latest { get; set; }
        public string? PollError { get; set; }
        public string? CancelError { get; set; }
        public bool Cancelling { get; set; }
        public bool TimedOut { get; set; }
        public bool Answering { get; set; }
        public string? AnsweredPromptId { get; set; }
        public CancellationTokenSource? Poll { get; set; }
        public OAuthFlowView? View { get; set; }
    }

    private sealed class OAuthFlowView
    {
        public OAuthFlowView(ContentControl host, Button login, Button cancel)
        {
            Host = host;
            Login = login;
            Cancel = cancel;
            var box = new StackPanel();
            box.Children.Add(Instructions);
            box.Children.Add(Info);
            box.Children.Add(Prompt);
            box.Children.Add(Cancel);
            box.Children.Add(Error);
            Host.Content = box;
        }
        public ContentControl Host { get; }
        public Button Login { get; }
        public Button Cancel { get; }
        public ContentPresenter Instructions { get; } = new();
        public TextBlock Info { get; } = Text("", "Secondary", 11);
        public ContentPresenter Prompt { get; } = new();
        public TextBlock Error { get; } = Text("", "Danger", 11);
        public JToken? State { get; set; }
        public string? PromptId { get; set; }
    }

    private void RenderProviders(NanopiClient api, JObject config, CancellationToken cancel)
    {
        var list = providerFormRevision;
        var listed = Children(config["provider_presets"]).Concat(Children(config["provider_protocols"]))
            .GroupBy(item => item.Value<string>("id")).Select(group => group.First()).ToArray();
        var presets = listed.Length > 0 ? listed : FallbackPresets;
        var accounts = Children(config["provider_accounts"]).ToArray();
        var oauth = Children(config["oauth_providers"]).ToArray();

        var head = new DockPanel { Margin = new Thickness(0, 4, 0, 0) };
        var add = ButtonFor($"+  {L("Add Provider", "添加 Provider")}", () => ShowProviderForm(api, presets, null, cancel));
        add.SetResourceReference(Control.BackgroundProperty, "Ink");
        add.SetResourceReference(Control.ForegroundProperty, "Canvas");
        DockPanel.SetDock(add, Dock.Right);
        head.Children.Add(add);
        var titles = new StackPanel();
        var heading = Text(L("Models", "模型"), "Ink", 18);
        heading.FontWeight = FontWeights.SemiBold;
        titles.Children.Add(heading);
        titles.Children.Add(Text(L("Manage model providers and API keys. Saved models appear in the composer's model picker right away.",
            "管理模型 provider 和 API key。保存后立即出现在 composer 的模型选择器中。"), "Secondary", 12));
        head.Children.Add(titles);
        SettingsPage.Children.Add(head);

        var ready = AvailableModels().ToArray();
        if (ready.Length != 0)
        {
            AddSettingsHeading(L("In use", "当前使用"));
            if (config["enabled_models"] is JArray enabled && enabled.Count > 0)
                SettingsPage.Children.Add(Text(L("The CLI's enabledModels limits the catalog; the picker lists only matching models.",
                    "CLI 的 enabledModels 已限定模型范围，选择器只列出匹配的模型。"), "Secondary", 11));
            var currentKey = CurrentModel()?.Value<string>("provider");
            var card = new Border { BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(12), Margin = new Thickness(0, 6, 0, 0) };
            card.SetResourceReference(Border.BorderBrushProperty, "Hairline");
            var rows = new StackPanel();
            card.Child = rows;
            foreach (var entry in ready)
            {
                var key = entry.Value<string>("provider") ?? "";
                var name = entry.Value<string>("model") ?? key;
                var content = new DockPanel { MinHeight = 36 };
                var check = Text(key == currentKey ? "✓" : "", "Brand", 13);
                check.Width = 16;
                check.VerticalAlignment = VerticalAlignment.Center;
                DockPanel.SetDock(check, Dock.Left);
                content.Children.Add(check);
                var lines = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
                lines.Children.Add(Text(name, "Ink", 12));
                lines.Children.Add(Text($"{key} · {entry.Value<string>("provider_type")}", "Secondary", 11));
                content.Children.Add(lines);
                var row = ButtonFor("", () =>
                {
                    if (selected == null) model = key;
                    else { selected.Model = key; selected.ThinkingLevel = null; }
                    WriteUiPreference("Provider", key);
                    RenderComposer();
                    SelectSettingsPage("models");
                });
                row.Content = content;
                row.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                if (rows.Children.Count > 0)
                {
                    row.BorderThickness = new Thickness(0, 1, 0, 0);
                    row.SetResourceReference(Control.BorderBrushProperty, "HairlineSoft");
                }
                rows.Children.Add(row);
            }
            SettingsPage.Children.Add(card);
        }

        AddSettingsHeading("Providers");
        foreach (var entry in oauth) SettingsPage.Children.Add(OAuthCard(api, entry, cancel, list));
        if (accounts.Length == 0 && oauth.Length == 0)
        {
            var empty = new StackPanel { Margin = new Thickness(0, 24, 0, 0) };
            var text = Text(L("No providers yet", "还没有 Provider"), "Secondary", 13);
            text.TextAlignment = TextAlignment.Center;
            empty.Children.Add(text);
            var hint = Text(L("Add a provider and a model to start chatting.", "添加一个 provider 和模型后即可开始对话。"), "Secondary", 11);
            hint.TextAlignment = TextAlignment.Center;
            hint.Opacity = 0.7;
            empty.Children.Add(hint);
            SettingsPage.Children.Add(empty);
        }
        foreach (var account in accounts) SettingsPage.Children.Add(AccountCard(api, presets, account, cancel, list));
    }

    private void AddSettingsHeading(string label)
    {
        var heading = Text(label, "Secondary", 12);
        heading.Margin = new Thickness(0, 16, 0, 6);
        heading.FontWeight = FontWeights.Medium;
        SettingsPage.Children.Add(heading);
    }

    private async Task RefreshProviderPageAsync(NanopiClient api, CancellationToken cancel, int viewRevision)
    {
        await RefreshModelsAsync(api, cancel);
        cancel.ThrowIfCancellationRequested();
        if (viewRevision == providerFormRevision) SelectSettingsPage("models");
    }

    private async Task RunProviderActionAsync(FrameworkElement controls, CancellationToken cancel, Func<Task> action, TextBlock? feedback = null)
    {
        controls.IsEnabled = false;
        if (feedback != null) feedback.Text = "";
        try { await action(); }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (feedback == null) SettingsPage.Children.Add(Text(error.Message, "Danger", 12));
            else feedback.Text = error.Message;
        }
        finally { controls.IsEnabled = true; }
    }

    private static string[] ProviderModelIds(JObject account) =>
        (account["model_ids"] as JArray ?? new JArray()).Values<string>().OfType<string>().ToArray();

    private static void SetIfEntered(JObject body, string field, string value)
    {
        if (!string.IsNullOrWhiteSpace(value)) body[field] = value.Trim();
    }

    private static JObject ModelDraft(string id, string? name)
    {
        var draft = new JObject { ["model"] = id.Trim() };
        SetIfEntered(draft, "display_name", name ?? "");
        return draft;
    }

    private static string? HostOf(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) ? uri.Host : null;

    private static Border IconTile(string glyph)
    {
        var tile = new Border
        {
            Width = 32, Height = 32, CornerRadius = new CornerRadius(8), Margin = new Thickness(0, 0, 10, 0),
            VerticalAlignment = VerticalAlignment.Top,
            Child = new TextBlock { Text = glyph, FontSize = 14, TextAlignment = TextAlignment.Center, VerticalAlignment = VerticalAlignment.Center },
        };
        tile.SetResourceReference(Border.BackgroundProperty, "Muted");
        ((TextBlock)tile.Child).SetResourceReference(TextBlock.ForegroundProperty, "Secondary");
        return tile;
    }

    private static Border Badge(string text)
    {
        var badge = new Border
        {
            CornerRadius = new CornerRadius(9), Padding = new Thickness(6, 1, 6, 1), Margin = new Thickness(6, 0, 0, 0),
            Child = Text(text, "Secondary", 10),
        };
        badge.SetResourceReference(Border.BackgroundProperty, "Muted");
        return badge;
    }

    private FrameworkElement OAuthCard(NanopiClient api, JObject entry, CancellationToken cancel, int viewRevision)
    {
        var id = entry.Value<string>("id") ?? "";
        var name = entry.Value<string>("name") ?? id;
        var signedIn = entry.Value<bool>("logged_in");
        var usable = AvailableModels().Where(row => row.Value<string>("provider_type") == id).ToArray();
        var panel = new StackPanel();
        var main = new DockPanel();
        var icon = IconTile("↪");
        DockPanel.SetDock(icon, Dock.Left);
        main.Children.Add(icon);

        var actions = new WrapPanel { VerticalAlignment = VerticalAlignment.Center };
        DockPanel.SetDock(actions, Dock.Right);
        main.Children.Add(actions);

        var lines = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        var title = new WrapPanel();
        var label = Text(name, "Ink", 13);
        label.FontWeight = FontWeights.Medium;
        title.Children.Add(label);
        title.Children.Add(Badge("OAuth"));
        title.Children.Add(signedIn
            ? Text($"  ✓ {L("Signed in", "已登录")}", "Success", 10)
            : Text($"  {L("Not signed in", "未登录")}", "Secondary", 10));
        lines.Children.Add(title);
        lines.Children.Add(Text(L("Sign in in the browser; the token stays on this machine.", "在浏览器完成登录，token 存在本机。"), "Secondary", 11));
        if (usable.Length > 0) lines.Children.Add(Text($"{usable.Length} {L("models", "个模型")}", "Secondary", 11));
        main.Children.Add(lines);
        panel.Children.Add(main);

        var confirm = new Border { Visibility = Visibility.Collapsed, Margin = new Thickness(0, 8, 0, 0) };
        panel.Children.Add(confirm);

        var flowHost = new ContentControl { Margin = new Thickness(0, 8, 0, 0) };
        var connection = Token;
        var startKey = (id, connection);
        Button? login = null;
        login = ButtonFor(entry.Value<string>("login_label") ?? L("Sign in", "登录"), () => _ = StartAsync());
        login.SetResourceReference(Control.BackgroundProperty, "Ink");
        login.SetResourceReference(Control.ForegroundProperty, "Canvas");
        actions.Children.Add(login);

        if (signedIn)
        {
            var logout = ButtonFor("✕", () =>
            {
                var box = new DockPanel();
                var buttons = new WrapPanel();
                DockPanel.SetDock(buttons, Dock.Right);
                box.Children.Add(buttons);
                buttons.Children.Add(ButtonFor(L("Cancel", "取消"), () => confirm.Visibility = Visibility.Collapsed));
                buttons.Children.Add(AsyncButton(L("Sign out", "退出登录"), () => RunProviderActionAsync(main, cancel, async () =>
                {
                    await api.PostAsync("/extra/oauth/logout", new { provider = id }, cancel);
                    await RefreshProviderPageAsync(api, cancel, viewRevision);
                })));
                box.Children.Add(Text($"{L("Sign out of", "退出")} {name} {L("login?", "登录？")}", "Danger", 11));
                confirm.Child = box;
                confirm.Visibility = Visibility.Visible;
            });
            logout.ToolTip = L("Sign out", "退出登录");
            actions.Children.Add(logout);
        }
        panel.Children.Add(flowHost);
        if (oauthFlows.TryGetValue(id, out var flow))
            BindOAuthFlow(api, flow, flowHost, login);
        if (oauthStarts.TryGetValue(startKey, out var pending)) _ = AttachStartedFlowAsync(pending);
        return Capsule(panel);

        async Task StartAsync()
        {
            if (!IsCurrentCard() || oauthStarts.ContainsKey(startKey)) return;
            oauthFlows.TryGetValue(id, out var previous);
            if (previous != null && (!previous.TimedOut || previous.Cancelling)) return;
            var start = ThreadHelper.JoinableTaskFactory.RunAsync(() => StartOAuthFlowAsync(api, id, previous, connection));
            oauthStarts.Add(startKey, start);
            try { await AttachStartedFlowAsync(start); }
            finally { oauthStarts.Remove(startKey); }
        }

        async Task AttachStartedFlowAsync(JoinableTask<OAuthFlow> start)
        {
            panel.IsEnabled = false;
            try
            {
                var started = await start.JoinAsync();
                if (!IsCurrentOAuthFlow(started)) return;
                if (!IsCurrentCard()) ObserveOAuthFlow(api, started);
                else if (started.View?.Host != flowHost) BindOAuthFlow(api, started, flowHost, login!);
                else
                {
                    PaintOAuthFlow(api, started);
                    ObserveOAuthFlow(api, started);
                }
            }
            catch (Exception error)
            {
                if (IsCurrentCard()) SettingsPage.Children.Add(Text(error.Message, "Danger", 12));
            }
            finally { panel.IsEnabled = true; }
        }

        bool IsCurrentCard() => !cancel.IsCancellationRequested && !connection.IsCancellationRequested
            && viewRevision == providerFormRevision;
    }

    private async Task<OAuthFlow> StartOAuthFlowAsync(NanopiClient api, string id, OAuthFlow? previous, CancellationToken connection)
    {
        // The daemon may start the flow while the user switches settings pages.
        var result = await api.PostAsync("/extra/oauth/login", new { provider = id }, connection);
        connection.ThrowIfCancellationRequested();
        var flowId = result.Value<string>("flow_id") ?? throw new InvalidOperationException("Missing OAuth flow ID.");
        var started = previous != null && previous.FlowId == flowId
            ? previous : new OAuthFlow(id, flowId, !result.Value<bool>("reused"));
        started.TimedOut = false;
        started.CancelError = null;
        started.PollError = null;
        oauthFlows[id] = started;
        return started;
    }

    private bool IsCurrentOAuthFlow(OAuthFlow flow) =>
        oauthFlows.TryGetValue(flow.Provider, out var current) && current == flow;

    private void DetachOAuthCards()
    {
        foreach (var flow in oauthFlows.Values) flow.View = null;
    }

    private void BindOAuthFlow(NanopiClient api, OAuthFlow flow, ContentControl host, Button login)
    {
        var cancel = ButtonFor(L("Cancel", "取消"), () => _ = CancelOAuthFlowAsync(api, flow, timedOut: false));
        flow.View = new OAuthFlowView(host, login, cancel);
        PaintOAuthFlow(api, flow);
        ObserveOAuthFlow(api, flow);
    }

    private void PaintOAuthFlow(NanopiClient api, OAuthFlow flow)
    {
        if (!IsCurrentOAuthFlow(flow) || flow.View is not { } view) return;
        var state = flow.Latest;
        if (!JToken.DeepEquals(view.State?["device_code"], state?["device_code"])
            || !JToken.DeepEquals(view.State?["url"], state?["url"]))
            view.Instructions.Content = OAuthInstructions(state);
        var prompt = state?["prompt"] as JObject;
        var promptId = prompt?.Value<string>("id");
        var missingPromptId = prompt != null && promptId == null;
        if (promptId == flow.AnsweredPromptId) promptId = null;
        if (view.Prompt.Content == null || view.PromptId != promptId)
        {
            view.PromptId = promptId;
            view.Prompt.Content = promptId != null && prompt != null
                ? OAuthPrompt(api, flow, prompt, promptId)
                : Text(L("Waiting for the browser…", "等待浏览器完成…"), "Secondary", 11);
        }
        view.State = state;
        view.Info.Text = state?.Value<string>("info") ?? "";
        view.Info.Visibility = view.Info.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        view.Error.Text = flow.CancelError ?? flow.PollError
            ?? (missingPromptId ? L("Update NanoPi to answer sign-in prompts.", "请更新 NanoPi 后再提交登录回答。") : "");
        view.Error.Visibility = view.Error.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        view.Prompt.IsEnabled = !flow.Cancelling && !flow.Answering;
        view.Cancel.IsEnabled = !flow.Cancelling;
        view.Login.IsEnabled = flow.TimedOut && !flow.Cancelling;
    }

    private static StackPanel? OAuthInstructions(JToken? state)
    {
        var box = new StackPanel();
        if (state?["device_code"] is JObject device)
        {
            box.Children.Add(Text(L("Open the address below and enter the code:", "打开下面的地址并输入代码："), "Ink", 11));
            var address = device.Value<string>("verificationUri") ?? "";
            var link = ButtonFor(address, () => MarkdownView.OpenWebLink(address));
            link.HorizontalContentAlignment = HorizontalAlignment.Left;
            var linkText = Text(address, "Brand", 11);
            linkText.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
            link.Content = linkText;
            box.Children.Add(link);
            var codeRow = new DockPanel();
            var copy = ButtonFor(L("Copy", "复制"), () => MarkdownView.TryCopyText(device.Value<string>("userCode") ?? ""));
            DockPanel.SetDock(copy, Dock.Right);
            codeRow.Children.Add(copy);
            var code = Text(device.Value<string>("userCode") ?? "", "Ink", 12);
            code.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
            codeRow.Children.Add(code);
            box.Children.Add(codeRow);
        }
        else if (MarkdownView.IsWebLink(state?.Value<string>("url")))
        {
            var url = state!.Value<string>("url")!;
            box.Children.Add(ButtonFor(L("Open the authorization page", "打开授权页面"),
                () => MarkdownView.OpenWebLink(url), true));
        }
        return box.Children.Count == 0 ? null : box;
    }

    private StackPanel OAuthPrompt(NanopiClient api, OAuthFlow flow, JObject prompt, string promptId)
    {
        var box = new StackPanel();
        box.Children.Add(Text(prompt.Value<string>("message") ?? "", "Ink", 11));
        var feedback = Text("", "Danger", 11);
        async Task AnswerAsync(string value)
        {
            if (!IsCurrentOAuthFlow(flow) || flow.Cancelling || flow.Answering || flow.AnsweredPromptId == promptId
                || flow.View?.PromptId != promptId) return;
            var cancel = Token;
            flow.Answering = true;
            feedback.Text = "";
            PaintOAuthFlow(api, flow);
            try
            {
                var answer = await api.PostAsync("/extra/oauth/prompt", new { flow = flow.FlowId, prompt_id = promptId, value }, cancel);
                if (answer.Value<bool>("accepted")) flow.AnsweredPromptId = promptId;
                else feedback.Text = answer.Value<string>("error") ?? L("The answer was refused.", "回答未被接受。");
            }
            catch (Exception) when (cancel.IsCancellationRequested) { }
            catch (Exception error) { feedback.Text = error.Message; }
            finally
            {
                flow.Answering = false;
                PaintOAuthFlow(api, flow);
            }
        }
        if (prompt.Value<string>("type") == "select")
        {
            var options = new WrapPanel();
            foreach (var option in Children(prompt["options"]))
            {
                var optionId = option.Value<string>("id") ?? "";
                options.Children.Add(AsyncButton(option.Value<string>("label") ?? optionId,
                    () => AnswerAsync(optionId), true));
            }
            box.Children.Add(options);
        }
        else
        {
            var row = new DockPanel();
            var text = new TextBox();
            var secret = new PasswordBox();
            var isSecret = prompt.Value<string>("type") == "secret";
            Control input = isSecret ? secret : text;
            if (prompt.Value<string>("placeholder") is string placeholder) Label(input, placeholder);
            var submit = AsyncButton(L("Submit", "提交"), () => AnswerAsync(isSecret ? secret.Password : text.Text));
            submit.SetResourceReference(Control.BackgroundProperty, "Ink");
            submit.SetResourceReference(Control.ForegroundProperty, "Canvas");
            DockPanel.SetDock(submit, Dock.Right);
            row.Children.Add(submit);
            input.Margin = new Thickness(0, 0, 6, 0);
            row.Children.Add(input);
            box.Children.Add(row);
        }
        box.Children.Add(feedback);
        return box;
    }

    private void ObserveOAuthFlow(NanopiClient api, OAuthFlow flow)
    {
        if (settingsLifetime == null || flow.Cancelling || flow.TimedOut
            || flow.Poll?.IsCancellationRequested == false) return;
        _ = PollOAuthAsync(api, flow, settingsLifetime.Token);
    }

    private async Task PollOAuthAsync(NanopiClient api, OAuthFlow flow, CancellationToken settings)
    {
        var connection = Token;
        using var poll = CancellationTokenSource.CreateLinkedTokenSource(settings, connection);
        flow.Poll = poll;
        poll.CancelAfter(TimeSpan.FromMinutes(15));
        var cancel = poll.Token;
        try
        {
            while (IsCurrentOAuthFlow(flow))
            {
                cancel.ThrowIfCancellationRequested();
                JObject state;
                try
                {
                    // The server long-polls; 20s matches the browser page.
                    state = (JObject)await api.GetAsync($"/extra/oauth/status?flow={E(flow.FlowId)}&wait_s=20", cancel);
                }
                catch (NanopiApiException error) when (error.Status == HttpStatusCode.NotFound && !cancel.IsCancellationRequested)
                {
                    await CompleteOAuthFlowAsync(api, flow);
                    return;
                }
                catch (Exception error) when (!cancel.IsCancellationRequested)
                {
                    flow.PollError = error.Message;
                    PaintOAuthFlow(api, flow);
                    await Task.Delay(2000, cancel);
                    continue;
                }
                cancel.ThrowIfCancellationRequested();
                if (!IsCurrentOAuthFlow(flow)) return;
                var status = state.Value<string>("status");
                if (status is "done" or "error")
                {
                    if (status == "error")
                        SetAlert(selected, state.Value<string>("error") ?? L("Sign-in failed.", "登录失败。"), true);
                    await CompleteOAuthFlowAsync(api, flow);
                    return;
                }
                flow.Latest = state;
                flow.PollError = null;
                PaintOAuthFlow(api, flow);
            }
        }
        catch (Exception) when (cancel.IsCancellationRequested)
        {
            if (!settings.IsCancellationRequested && !connection.IsCancellationRequested && flow.Poll == poll)
                await CancelOAuthFlowAsync(api, flow, timedOut: true);
        }
        finally
        {
            if (flow.Poll == poll) flow.Poll = null;
        }
    }

    private async Task CancelOAuthFlowAsync(NanopiClient api, OAuthFlow flow, bool timedOut)
    {
        if (!IsCurrentOAuthFlow(flow) || flow.Cancelling) return;
        flow.Cancelling = true;
        flow.TimedOut |= timedOut;
        flow.CancelError = null;
        flow.Poll?.Cancel();
        PaintOAuthFlow(api, flow);
        var connection = Token;
        try
        {
            if (flow.Owned)
            {
                using var cleanup = CancellationTokenSource.CreateLinkedTokenSource(connection);
                cleanup.CancelAfter(TimeSpan.FromSeconds(5));
                await api.PostAsync("/extra/oauth/cancel", new { flow = flow.FlowId }, cleanup.Token);
                // The cancel response acknowledges the request. The provider can still finish first.
                while (true)
                {
                    var state = await api.GetAsync($"/extra/oauth/status?flow={E(flow.FlowId)}&wait_s=1", cleanup.Token);
                    if (state.Value<string>("status") is "done" or "error") break;
                    cleanup.Token.ThrowIfCancellationRequested();
                }
            }
            await CompleteOAuthFlowAsync(api, flow);
        }
        catch (NanopiApiException error) when (error.Status == HttpStatusCode.NotFound)
        {
            await CompleteOAuthFlowAsync(api, flow);
        }
        catch (Exception) when (connection.IsCancellationRequested) { }
        catch (Exception error)
        {
            flow.CancelError = L("Could not confirm cancellation.", "无法确认登录已取消。") + $" {error.Message}";
        }
        finally
        {
            flow.Cancelling = false;
            if (IsCurrentOAuthFlow(flow) && !connection.IsCancellationRequested)
            {
                PaintOAuthFlow(api, flow);
                ObserveOAuthFlow(api, flow);
            }
        }
    }

    private async Task CompleteOAuthFlowAsync(NanopiClient api, OAuthFlow flow)
    {
        if (!IsCurrentOAuthFlow(flow)) return;
        oauthFlows.Remove(flow.Provider);
        var view = flow.View;
        flow.View = null;
        if (view != null)
        {
            view.Host.Content = null;
            view.Login.IsEnabled = true;
        }
        var connection = Token;
        var page = settingsPageLifetime?.Token;
        var revision = providerFormRevision;
        try
        {
            await RefreshModelsAsync(api, connection);
        }
        catch (Exception) when (connection.IsCancellationRequested) { return; }
        catch (Exception error)
        {
            SetAlert(selected, error.Message, true);
            return;
        }
        if (view?.Login.IsEnabled == true && page is { IsCancellationRequested: false } && revision == providerFormRevision
            && !oauthFlows.ContainsKey(flow.Provider)) SelectSettingsPage("models");
    }

    private FrameworkElement AccountCard(NanopiClient api, JObject[] presets, JObject account, CancellationToken cancel, int viewRevision)
    {
        var id = account.Value<string>("id") ?? "";
        var name = account.Value<string>("label") ?? account.Value<string>("display_name") ?? id;
        var usable = new HashSet<string>(AvailableModels()
            .Where(row => row.Value<string>("provider_type") == id)
            .Select(row => row.Value<string>("model") ?? ""), StringComparer.Ordinal);
        var models = ProviderModelIds(account);
        var panel = new StackPanel();
        var main = new DockPanel();
        main.Children.Add(IconTile("⚷"));
        var actions = new WrapPanel { VerticalAlignment = VerticalAlignment.Center };
        DockPanel.SetDock(actions, Dock.Right);
        main.Children.Add(actions);
        actions.Children.Add(ButtonFor("✎", () => ShowProviderForm(api, presets, account, cancel)));
        var confirm = new Border { Visibility = Visibility.Collapsed, Margin = new Thickness(0, 8, 0, 0) };
        var remove = ButtonFor("✕", () =>
        {
            var box = new DockPanel();
            var buttons = new WrapPanel();
            DockPanel.SetDock(buttons, Dock.Right);
            box.Children.Add(buttons);
            buttons.Children.Add(ButtonFor(L("Cancel", "取消"), () => confirm.Visibility = Visibility.Collapsed));
            buttons.Children.Add(AsyncButton(L("Delete", "删除"), () => RunProviderActionAsync(main, cancel, async () =>
            {
                await api.RequestAsync(HttpMethod.Delete, $"/provider-accounts/{E(id)}", null, cancel);
                await RefreshProviderPageAsync(api, cancel, viewRevision);
            })));
            box.Children.Add(Text($"{L("Delete", "删除")} {name} {L("and all its models?", "及其全部模型？")}", "Danger", 11));
            confirm.Child = box;
            confirm.Visibility = Visibility.Visible;
        });
        remove.ToolTip = L("Delete", "删除");
        if (account.Value<bool>("managed")) remove.IsEnabled = false;
        actions.Children.Add(remove);

        var lines = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        var title = new WrapPanel();
        var label = Text(name, "Ink", 13);
        label.FontWeight = FontWeights.Medium;
        title.Children.Add(label);
        title.Children.Add(Badge(account.Value<string>("provider") ?? ""));
        title.Children.Add(account.Value<bool>("has_api_key")
            ? Text($"  ✓ {L("Key saved", "已保存密钥")}", "Success", 10)
            : Text($"  {L("No key", "无密钥")}", "Secondary", 10));
        if (account.Value<bool>("managed")) title.Children.Add(Text($"  {L("Managed", "受管理")}", "Secondary", 10));
        if (models.Any(model => !usable.Contains(model)))
            title.Children.Add(Text($"  {L("No credentials", "未配置凭证")}", "Secondary", 10));
        lines.Children.Add(title);
        if (account.Value<string>("base_url") is string baseUrl && baseUrl.Length != 0)
        {
            var site = account["site_endpoints"]?.Value<string>("site");
            var domestic = site != null && HostOf(baseUrl) == HostOf(site);
            var address = Text(baseUrl + (domestic ? $" {L("(China site)", "（中国站点）")}" : ""), "Secondary", 11);
            address.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
            lines.Children.Add(address);
        }
        var chips = new WrapPanel { Margin = new Thickness(0, 4, 0, 0) };
        if (models.Length == 0) chips.Children.Add(Text(L("No models yet", "暂无模型"), "Secondary", 11));
        foreach (var model in models)
        {
            var text = Text(model, usable.Contains(model) ? "Ink" : "Secondary", 11);
            text.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
            if (!usable.Contains(model)) text.TextDecorations = TextDecorations.Strikethrough;
            var chip = new Border
            {
                CornerRadius = new CornerRadius(10), Padding = new Thickness(8, 1, 8, 1),
                Margin = new Thickness(0, 0, 4, 4), BorderThickness = new Thickness(1),
                Child = text,
            };
            chip.SetResourceReference(Border.BackgroundProperty, "Muted");
            chip.SetResourceReference(Border.BorderBrushProperty, "HairlineSoft");
            chips.Children.Add(chip);
        }
        lines.Children.Add(chips);
        main.Children.Add(lines);
        panel.Children.Add(main);
        panel.Children.Add(confirm);
        return Capsule(panel);
    }

    private void ShowProviderForm(NanopiClient api, JObject[] presets, JObject? account, CancellationToken cancel)
    {
        if (cancel.IsCancellationRequested) return;
        var viewRevision = ++providerFormRevision;
        var editing = account != null;
        var key = account?.Value<string>("id") ?? "";
        var endpoint = $"/provider-accounts/{E(key)}";
        DetachOAuthCards();
        SettingsPage.Children.Clear();
        SettingsScroll.ScrollToHome();
        var back = ButtonFor(L("← Back", "← 返回"), () => SelectSettingsPage("models"));
        back.HorizontalAlignment = HorizontalAlignment.Left;
        SettingsPage.Children.Add(back);
        var title = Text(editing
            ? account!.Value<string>("label") ?? account.Value<string>("display_name") ?? key
            : L("Add Provider", "添加 Provider"), "Ink", 18);
        title.FontWeight = FontWeights.SemiBold;
        title.Margin = new Thickness(0, 4, 0, 8);
        SettingsPage.Children.Add(title);

        var form = new StackPanel();
        var feedback = Text("", "Danger", 12);
        var choices = new ComboBox { DisplayMemberPath = "Content" };
        var accountId = new TextBox();
        var name = new TextBox { Text = account?.Value<string>("display_name") ?? "" };
        var baseUrl = new TextBox { Text = account?.Value<string>("base_url") ?? "" };
        var apiKey = new PasswordBox();
        var manualId = new TextBox();
        var manualName = new TextBox();
        var discoveries = new StackPanel();
        var modelRows = new StackPanel { Margin = new Thickness(0, 8, 0, 0) };
        var detected = new List<CheckBox>();
        JObject[] discovered = Array.Empty<JObject>();

        if (!editing)
        {
            foreach (var preset in presets)
                choices.Items.Add(new ComboBoxItem
                {
                    Content = $"{preset.Value<string>("display_name")} ({preset.Value<string>("type")})",
                    Tag = preset,
                });
            choices.SelectionChanged += (_, _) =>
            {
                var selectedPreset = (choices.SelectedItem as ComboBoxItem)?.Tag as JObject;
                baseUrl.Text = selectedPreset?["site_endpoints"] is JObject ? "" : selectedPreset?.Value<string>("default_base_url") ?? "";
                discoveries.Children.Clear();
                detected.Clear();
            };
            choices.SelectedIndex = 0;
            AddSettingField(form, L("Provider", "服务商"), choices);
            AddSettingField(form, L("Account ID", "账号 ID"), accountId,
                L("Optional; blank uses the provider id, required for a second account of the same protocol.",
                    "可选；留空用服务商 id，再加同协议的账号时必填"));
        }

        AddSettingField(form, L("Name", "名称"), name, L("Optional, e.g. \"Company gateway\"", "可选，例如“公司网关”"));
        AddSettingField(form, "Base URL", baseUrl, L("Leave blank to use the default address.", "留空使用服务商默认地址。"));
        AddSettingField(form, "API Key", apiKey, editing
            ? account?.Value<bool>("has_api_key") == true ? L("Saved; leave blank to keep it.", "已保存；留空保持不变") : L("Not set yet.", "尚未设置")
            : ((choices.SelectedItem as ComboBoxItem)?.Tag as JObject)?.Value<bool>("requires_api_key") == true
                ? L("Required", "必填") : L("Optional", "可选"));

        if (editing)
        {
            var save = AsyncButton(L("Save changes", "保存修改"), () => RunProviderActionAsync(form, cancel, async () =>
            {
                var body = new JObject();
                if (name.Text.Trim() != (account?.Value<string>("display_name") ?? ""))
                    body["display_name"] = name.Text.Trim();
                if (baseUrl.Text.Trim() != (account?.Value<string>("base_url") ?? ""))
                    body["base_url"] = baseUrl.Text.Trim();
                SetIfEntered(body, "api_key", apiKey.Password);
                var result = await api.RequestAsync(Patch, endpoint, body, cancel);
                cancel.ThrowIfCancellationRequested();
                UpdateAccount(result);
                apiKey.Clear();
                await RefreshModelsAsync(api, cancel);
            }, feedback), true);
            save.HorizontalAlignment = HorizontalAlignment.Right;
            form.Children.Add(save);
            var unusable = ProviderModelIds(account!).Where(model => !AvailableModels()
                .Any(row => row.Value<string>("provider_type") == key && row.Value<string>("model") == model)).ToArray();
            form.Children.Add(Text(L("Models", "模型"), "Ink", 14));
            if (unusable.Length > 0)
                form.Children.Add(Text(L("Struck-through models have no credential and stay out of the picker.",
                    "划掉的模型未配置凭证，不会出现在模型选择器里。"), "Secondary", 11));
            form.Children.Add(modelRows);
        }

        Button? discover = null;
        discover = AsyncButton(L("Discover models", "从接口拉取模型"), () => RunProviderActionAsync(form, cancel, async () =>
        {
            discover!.Content = L("Discovering…", "拉取中…");
            try
            {
                var preset = editing ? account : (choices.SelectedItem as ComboBoxItem)?.Tag as JObject;
                var probeSites = preset?["site_endpoints"] is JObject && string.IsNullOrWhiteSpace(baseUrl.Text);
                var body = new JObject { ["type"] = preset?.Value<string>("type") ?? "openai" };
                if (probeSites) SetIfEntered(body, "preset", preset?.Value<string>(editing ? "provider" : "id") ?? "");
                if (!probeSites)
                    SetIfEntered(body, "base_url", !editing && string.IsNullOrWhiteSpace(baseUrl.Text)
                        ? preset?.Value<string>("default_base_url") ?? "" : baseUrl.Text);
                if (editing) body["provider_id"] = key;
                SetIfEntered(body, "api_key", apiKey.Password);
                var result = await api.PostAsync("/providers/discover-models", body, cancel);
                cancel.ThrowIfCancellationRequested();
                if (result.Value<string>("base_url") is string actual) baseUrl.Text = actual;

                discoveries.Children.Clear();
                detected.Clear();
                discovered = Children(result["models"]).ToArray();
                if (discovered.Length == 0)
                {
                    discoveries.Children.Add(Text(L("The provider returned no models.", "接口没有返回模型"), "Secondary", 12));
                    return;
                }
                if (editing)
                {
                    // The edit page adds every model the account does not have.
                    var missing = discovered.Where(row => !ProviderModelIds(account!)
                        .Contains(row.Value<string>("id") ?? "")).ToArray();
                    discoveries.Children.Add(Text($"{discovered.Length} {L("models found", "个模型")}", "Secondary", 11));
                    var list = new StackPanel();
                    foreach (var row in discovered)
                        list.Children.Add(Text(row.Value<string>("id") ?? "", "Secondary", 11));
                    discoveries.Children.Add(Capsule(new ScrollViewer
                    {
                        Content = list, MaxHeight = 224, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                    }, "Muted", false, 8));
                    if (missing.Length > 0)
                        discoveries.Children.Add(AsyncButton($"{L("Add", "添加")} {missing.Length} {L("new models", "个新模型")}",
                            () => RunProviderActionAsync(form, cancel, async () =>
                            {
                                var picked = new JArray(missing.Select(row => ModelDraft(row.Value<string>("id")!, row.Value<string>("name"))));
                                await AddModelsAsync(picked);
                                discoveries.Children.Clear();
                                detected.Clear();
                            }, feedback), true));
                    else discoveries.Children.Add(Text(L("All discovered models are already added.", "接口返回的模型都已添加"), "Secondary", 11));
                    return;
                }
                discoveries.Children.Add(Text($"{L("The endpoint returned", "接口返回")} {discovered.Length} {L("models, selected", "个模型，已选")} {detected.Count} {L("of them", "个")}", "Secondary", 11));
                var choicesPanel = new StackPanel();
                foreach (var row in discovered)
                {
                    var id = row.Value<string>("id")!;
                    var label = row.Value<string>("name");
                    var pick = new CheckBox
                    {
                        Content = Text(label == null || label == id ? id : $"{id}  ·  {label}", "Ink", 12),
                        Tag = ModelDraft(id, label),
                        IsChecked = true,
                        Margin = new Thickness(4, 3, 4, 3),
                    };
                    pick.SetResourceReference(Control.ForegroundProperty, "Ink");
                    pick.Checked += (_, _) => RefreshPickedLabel();
                    pick.Unchecked += (_, _) => RefreshPickedLabel();
                    choicesPanel.Children.Add(pick);
                    detected.Add(pick);
                }
                RefreshPickedLabel();
                discoveries.Children.Add(Capsule(new ScrollViewer
                {
                    Content = choicesPanel,
                    MaxHeight = 224,
                    VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                }, "Muted", false, 8));
            }
            finally { discover.Content = L("Discover models", "从接口拉取模型"); }
        }, feedback), true);
        discover.HorizontalAlignment = HorizontalAlignment.Left;
        discover.Margin = new Thickness(0, 8, 0, 6);
        if (editing ? account?.Value<bool?>("probeable") != false : presets.Length != 0)
            form.Children.Add(discover);
        form.Children.Add(discoveries);

        void RefreshPickedLabel()
        {
            if (discoveries.Children.Count > 0 && discoveries.Children[0] is TextBlock summary)
                summary.Text = $"{L("The endpoint returned", "接口返回")} {discovered.Length} {L("models, selected", "个模型，已选")} {detected.Count(row => row.IsChecked == true)} {L("of them", "个")}";
        }

        AddSettingField(form, L("Model ID", "模型 ID"), manualId, L("For example claude-sonnet-4", "例如 claude-sonnet-4"));
        AddSettingField(form, L("Model display name", "模型显示名"), manualName, L("Optional", "可选"));
        var submit = AsyncButton(editing ? L("Add model", "添加") : L("Save", "保存"), () =>
            RunProviderActionAsync(form, cancel, async () =>
            {
                var chosen = editing ? new JArray() : PickedModels();
                if (!string.IsNullOrWhiteSpace(manualId.Text))
                {
                    var id = manualId.Text.Trim();
                    if (!Children(chosen).Any(row => row.Value<string>("model") == id)) chosen.Add(ModelDraft(id, manualName.Text));
                }
                if (chosen.Count == 0)
                {
                    feedback.Text = L("Enter a model ID or select a discovered model.", "请输入模型 ID，或选择从接口拉取的模型。");
                    return;
                }
                if (editing)
                {
                    await AddModelsAsync(chosen);
                    manualId.Clear();
                    manualName.Clear();
                    return;
                }
                var preset = (choices.SelectedItem as ComboBoxItem)?.Tag as JObject;
                if (preset?.Value<string>("id") is not string provider) return;
                var body = new JObject { ["provider"] = provider, ["models"] = chosen };
                SetIfEntered(body, "id", accountId.Text);
                SetIfEntered(body, "display_name", name.Text);
                SetIfEntered(body, "base_url", baseUrl.Text);
                SetIfEntered(body, "api_key", apiKey.Password);
                await api.PostAsync("/provider-accounts", body, cancel);
                await RefreshProviderPageAsync(api, cancel, viewRevision);
            }, feedback), true);
        submit.HorizontalAlignment = HorizontalAlignment.Right;
        submit.Margin = new Thickness(0, 8, 0, 0);
        submit.SetResourceReference(Control.BackgroundProperty, "Ink");
        submit.SetResourceReference(Control.ForegroundProperty, "Canvas");
        form.Children.Add(submit);
        form.Children.Add(feedback);
        SettingsPage.Children.Add(form);

        if (editing) UpdateAccount(null);

        JArray PickedModels()
        {
            var picked = new JArray();
            foreach (var choice in detected)
                if (choice.IsChecked == true && choice.Tag is JObject row) picked.Add(row.DeepClone());
            return picked;
        }

        async Task AddModelsAsync(JArray picked)
        {
            var result = await api.PostAsync($"{endpoint}/models", new JObject { ["models"] = picked }, cancel);
            cancel.ThrowIfCancellationRequested();
            await RefreshModelsAsync(api, cancel);
            UpdateAccount(result);
        }

        void UpdateAccount(JToken? response)
        {
            account = Children(response?["config"]?["provider_accounts"]).FirstOrDefault(row => row.Value<string>("id") == key) ?? account;
            modelRows.Children.Clear();
            foreach (var id in ProviderModelIds(account!))
            {
                var row = new DockPanel();
                var controls = new WrapPanel();
                DockPanel.SetDock(controls, Dock.Right);
                var remove = AsyncButton("×", () => RunProviderActionAsync(form, cancel, async () =>
                {
                    var result = await api.RequestAsync(HttpMethod.Delete, $"{endpoint}/models/{E(id)}", null, cancel);
                    cancel.ThrowIfCancellationRequested();
                    await RefreshModelsAsync(api, cancel);
                    UpdateAccount(result);
                }, feedback));
                Label(remove, $"{L("Delete model", "删除模型")} {id}");

                var catalog = Children(models).FirstOrDefault(model => model.Value<string>("provider") == $"{key}/{id}");
                if (catalog?.Value<bool>("effort_applicable") == true)
                {
                    var effort = new ComboBox { MinWidth = 80, Margin = new Thickness(2) };
                    effort.Items.Add(L("Default", "默认"));
                    if (catalog.Value<bool>("effort_allows_off")) effort.Items.Add("off");
                    foreach (var value in catalog["effort_levels"]?.Values<string>().OfType<string>() ?? Enumerable.Empty<string>())
                        if (!effort.Items.Contains(value)) effort.Items.Add(value);
                    var current = catalog.Value<string>("reasoning_effort_override");
                    effort.SelectedIndex = current != null && effort.Items.Contains(current) ? effort.Items.IndexOf(current) : 0;
                    var applying = false;
                    effort.SelectionChanged += (_, _) =>
                    {
                        _ = ApplyEffortAsync();
                        async Task ApplyEffortAsync()
                        {
                            if (applying) return;
                            applying = true;
                            try
                            {
                                await RunProviderActionAsync(form, cancel, async () =>
                                {
                                    var provider = $"{key}/{id}";
                                    var body = new JObject { ["provider"] = provider };
                                    var clearing = effort.SelectedIndex == 0;
                                    if (clearing) body["clear_reasoning_effort"] = true;
                                    else body["reasoning_effort"] = (string)effort.SelectedItem;
                                    var chat = selected;
                                    var result = await api.PostAsync("/models/reasoning-effort", body, cancel);
                                    cancel.ThrowIfCancellationRequested();
                                    var applied = result.Value<string>("reasoning_effort");
                                    current = clearing ? null : applied;
                                    if (chat?.Model == provider) chat.ThinkingLevel = applied;
                                    await RefreshModelsAsync(api, cancel);
                                }, feedback);
                            }
                            finally
                            {
                                effort.SelectedIndex = current != null && effort.Items.Contains(current) ? effort.Items.IndexOf(current) : 0;
                                applying = false;
                            }
                        }
                    };
                    Label(effort, L("Thinking level", "推理强度"));
                    controls.Children.Add(effort);
                }
                controls.Children.Add(remove);
                row.Children.Add(controls);
                var label = Text(id, catalog?.Value<bool>("available") == true ? "Ink" : "Secondary", 12);
                label.FontFamily = new System.Windows.Media.FontFamily("Cascadia Mono, Consolas");
                if (catalog?.Value<bool>("available") != true) label.TextDecorations = TextDecorations.Strikethrough;
                label.VerticalAlignment = VerticalAlignment.Center;
                row.Children.Add(label);
                modelRows.Children.Add(Capsule(row, "Card", true, 8));
            }
            if (modelRows.Children.Count == 0) modelRows.Children.Add(Text(L("No models yet.", "还没有模型"), "Secondary", 12));
        }
    }
}
