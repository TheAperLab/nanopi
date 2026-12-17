using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private static readonly HttpMethod Patch = new("PATCH");
    private int providerFormRevision;

    private void RenderProviders(NanopiClient api, JObject config, CancellationToken cancel)
    {
        var list = providerFormRevision;
        var presets = Children(config["provider_presets"]).Concat(Children(config["provider_protocols"]))
            .GroupBy(item => item.Value<string>("id")).Select(group => group.First()).ToArray();
        var accounts = Children(config["provider_accounts"]).ToArray();
        var oauth = Children(config["oauth_providers"]).ToArray();
        if (oauth.Length != 0)
        {
            AddSettingsHeading(L("Sign in with your account", "使用账号登录"));
            foreach (var row in oauth)
            {
                var id = row.Value<string>("id") ?? "";
                var name = row.Value<string>("name") ?? id;
                var signedIn = row.Value<bool>("logged_in");
                var body = new DockPanel();
                var action = AsyncButton(signedIn ? L("Sign out", "退出登录")
                    : row.Value<string>("login_label") ?? L("Sign in", "登录"), () => RunProviderActionAsync(body, cancel, async () =>
                {
                    if (signedIn) await api.PostAsync("/extra/oauth/logout", new { provider = id }, cancel);
                    else await RunLoginAsync(api, id, name, cancel);
                    await RefreshProviderPageAsync(api, cancel, list);
                }));
                DockPanel.SetDock(action, Dock.Right);
                body.Children.Add(action);
                body.Children.Add(Text(name, "Ink", 13));
                SettingsPage.Children.Add(Capsule(body));
            }
        }

        AddSettingsHeading(L("Provider accounts", "服务商账号"));
        foreach (var account in accounts)
        {
            var id = account.Value<string>("id") ?? "";
            var name = account.Value<string>("label") ?? account.Value<string>("display_name") ?? id;
            var row = new DockPanel();
            var remove = AsyncButton(L("Delete", "删除"), () => RunProviderActionAsync(row, cancel, async () =>
            {
                if (MessageBox.Show($"{L("Delete provider account?", "删除服务商账号？")} {name}",
                    "NanoPi", MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
                await api.RequestAsync(HttpMethod.Delete, $"/provider-accounts/{E(id)}", null, cancel);
                await RefreshProviderPageAsync(api, cancel, list);
            }));
            var edit = ButtonFor(L("Edit", "编辑"), () => ShowProviderForm(api, presets, account, cancel));
            DockPanel.SetDock(remove, Dock.Right);
            DockPanel.SetDock(edit, Dock.Right);
            if (account.Value<bool>("managed")) row.Children.Add(remove);
            row.Children.Add(edit);
            var lines = new StackPanel();
            lines.Children.Add(Text(name));
            var ids = ProviderModelIds(account);
            lines.Children.Add(Text($"{id}  ·  {ids.Length} {L("models", "个模型")}", "Secondary", 11));
            row.Children.Add(lines);
            SettingsPage.Children.Add(Capsule(row));
        }

        if (presets.Length != 0)
            SettingsPage.Children.Add(ButtonFor(L("Add Provider", "添加 Provider"),
                () => ShowProviderForm(api, presets, null, cancel), true));

        var ready = AvailableModels().ToArray();
        if (ready.Length == 0) return;
        AddSettingsHeading(L("Models", "模型"));
        foreach (var entry in ready)
        {
            var key = entry.Value<string>("provider");
            var name = entry.Value<string>("model") ?? key ?? "";
            var row = ButtonFor($"{name}  ·  {key?.Split('/')[0]}", () =>
            {
                if (selected == null) model = key;
                else { selected.Model = key; selected.ThinkingLevel = null; }
                RenderComposer();
                SelectSettingsPage("models");
            }, key == CurrentModel()?.Value<string>("provider"));
            row.HorizontalContentAlignment = HorizontalAlignment.Left;
            SettingsPage.Children.Add(row);
        }

        if (config["enabled_models"] is JArray enabled && enabled.Count > 0)
            SettingsPage.Children.Add(Text($"enabledModels  ·  {string.Join(", ", enabled.Values<string>())}", "Secondary", 11));
    }

    private void AddSettingsHeading(string label)
    {
        var heading = Text(label, "Ink", 15);
        heading.Margin = new Thickness(0, 12, 0, 8);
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

    private void ShowProviderForm(NanopiClient api, JObject[] presets, JObject? account, CancellationToken cancel)
    {
        if (cancel.IsCancellationRequested) return;
        var viewRevision = ++providerFormRevision;
        var editing = account != null;
        var key = account?.Value<string>("id") ?? "";
        var endpoint = $"/provider-accounts/{E(key)}";
        SettingsPage.Children.Clear();
        SettingsScroll.ScrollToHome();
        var back = ButtonFor(L("← Back", "← 返回"), () => SelectSettingsPage("models"));
        back.HorizontalAlignment = HorizontalAlignment.Left;
        SettingsPage.Children.Add(back);
        AddSettingsHeading(editing
            ? account!.Value<string>("label") ?? account.Value<string>("display_name") ?? key
            : L("Add Provider", "添加 Provider"));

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
            AddSettingField(form, L("Account ID", "账号 ID"), accountId, L("Optional. Enter a unique ID for another account with the same provider.", "可选。添加同一服务商的多个账号时，请输入不同的 ID。"));
        }

        AddSettingField(form, L("Name", "名称"), name);
        AddSettingField(form, "Base URL", baseUrl, L("Leave blank to use the default address.", "留空使用服务商默认地址。"));
        AddSettingField(form, "API Key", apiKey, account?.Value<bool>("has_api_key") == true ? L("Saved. Leave blank to keep the key.", "已保存。留空保持不变。") : null);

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
            form.Children.Add(Text(L("Models", "模型"), "Ink", 14));
            form.Children.Add(modelRows);
        }

        var discover = AsyncButton(L("Discover models", "从接口拉取模型"), () => RunProviderActionAsync(form, cancel, async () =>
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
            var known = editing ? new HashSet<string>(ProviderModelIds(account!), StringComparer.Ordinal) : new HashSet<string>(StringComparer.Ordinal);
            var found = Children(result["models"])
                .Where(row => row.Value<string>("id") is string id && known.Add(id)).ToArray();
            if (found.Length == 0)
            {
                discoveries.Children.Add(Text(editing && Children(result["models"]).Any()
                    ? L("All discovered models are already added.", "接口返回的模型都已添加")
                    : L("The provider returned no models.", "接口没有返回模型"), "Secondary", 12));
                return;
            }
            discoveries.Children.Add(Text($"{found.Length} {L("models found", "个模型")}", "Secondary", 11));
            var choicesPanel = new StackPanel();
            foreach (var row in found)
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
                choicesPanel.Children.Add(pick);
                detected.Add(pick);
            }
            discoveries.Children.Add(Capsule(new ScrollViewer
            {
                Content = choicesPanel,
                MaxHeight = 224,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            }, "Muted", false, 8));

            if (editing)
                discoveries.Children.Add(AsyncButton(L("Add selected models", "添加所选模型"), () => RunProviderActionAsync(form, cancel, async () =>
                {
                    var picked = PickedModels();
                    if (picked.Count == 0) return;
                    await AddModelsAsync(picked);
                    discoveries.Children.Clear();
                    detected.Clear();
                }, feedback), true));
        }, feedback), true);
        discover.HorizontalAlignment = HorizontalAlignment.Left;
        discover.Margin = new Thickness(0, 8, 0, 6);
        if (editing ? account?.Value<bool?>("probeable") != false : presets.Length != 0)
            form.Children.Add(discover);
        form.Children.Add(discoveries);
        AddSettingField(form, L("Model ID", "模型 ID"), manualId);
        AddSettingField(form, L("Model display name", "模型显示名"), manualName);
        var submit = AsyncButton(editing ? L("Add model", "添加模型") : L("Add Provider", "添加 Provider"), () =>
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
                    effort.SelectionChanged += async (_, _) =>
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
                    };
                    Label(effort, L("Thinking level", "推理强度"));
                    controls.Children.Add(effort);
                }
                controls.Children.Add(remove);
                row.Children.Add(controls);
                var label = Text(id, catalog?.Value<bool>("available") == true ? "Ink" : "Secondary", 12);
                if (catalog?.Value<bool>("available") != true) label.TextDecorations = TextDecorations.Strikethrough;
                label.VerticalAlignment = VerticalAlignment.Center;
                row.Children.Add(label);
                modelRows.Children.Add(Capsule(row, "Card", true, 8));
            }
            if (modelRows.Children.Count == 0) modelRows.Children.Add(Text(L("No models yet.", "还没有模型"), "Secondary", 12));
        }
    }
}
