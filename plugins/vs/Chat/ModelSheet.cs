using System;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private bool? subscriptionModelsOpen;
    private bool customModelsOpen = true;

    private void RenderComposer()
    {
        var item = CurrentModel();
        // Only a model that can think earns a level on the readout.
        var level = item?.Value<bool>("effort_applicable") == true ? DisplayedThinkingLevel(item) : null;
        var name = item?.Value<string>("model") ?? L("Select model", "选择模型");
        ModelLabel.Text = $"{name}{(string.IsNullOrEmpty(level) || level == "off" ? "" : $"  ·  {EffortLabel(level)}")}  ⌄";
        ModelButton.ToolTip = ModelLabel.Text;
        RenderModelPicker();
        RenderSend();
        RenderUsage();
    }

    private string? DisplayedThinkingLevel(JObject? item) =>
        item?.Value<string>("reasoning_effort_override")
        ?? (selected is Conversation chat && chat.Model == item?.Value<string>("provider")
            ? chat.ThinkingLevel : null)
        ?? item?.Value<string>("reasoning_effort");

    private static string EffortLabel(string? level) => level switch
    {
        "off" => L("Off", "关闭"),
        "minimal" => L("Minimal", "极低"),
        "low" => L("Low", "低"),
        "medium" => L("Medium", "中"),
        "high" => L("High", "高"),
        "xhigh" => L("Very high", "极高"),
        "max" => L("Highest", "最高"),
        null => L("Default", "默认"),
        _ => level,
    };

    private void ToggleModelPicker(object sender, RoutedEventArgs args)
    {
        if (ModelPicker.Visibility == Visibility.Visible) { CloseModelPicker(); return; }
        ModelPicker.Visibility = Visibility.Visible;
        ModelPickerTitle.Text = L("Models", "模型");
        Label(ModelPickerClose, L("Close", "关闭"));
        SetModelPickerSize();
        ModelPickerScroll.ScrollToHome();
        RenderModelPicker();
        ModelPickerClose.Focus();
        _ = WithClientAsync(RefreshModelsAsync);
    }

    private void SetModelPickerSize()
    {
        if (ModelPickerFrame == null) return;
        ModelPickerFrame.Width = narrow ? ActualWidth : 416;
        ModelPickerFrame.MaxHeight = Math.Max(44, Math.Min(ActualHeight * 0.80, ActualHeight - 32));
        ModelPickerFrame.VerticalAlignment = narrow ? VerticalAlignment.Bottom : VerticalAlignment.Center;
        ModelPickerFrame.CornerRadius = narrow ? new CornerRadius(16, 16, 0, 0) : new CornerRadius(16);
    }

    private void CloseModelPicker()
    {
        ModelPicker.Visibility = Visibility.Collapsed;
        ModelSearch.Clear();
        ModelSearch.Visibility = Visibility.Collapsed;
        Prompt.Focus();
    }

    private void CloseModelPickerClick(object sender, RoutedEventArgs args) => CloseModelPicker();
    private void DismissModelPicker(object sender, MouseButtonEventArgs args) => CloseModelPicker();

    private void ModelPickerKeyDown(object sender, KeyEventArgs args)
    {
        if (args.Key == Key.Escape)
        {
            CloseModelPicker();
            args.Handled = true;
        }
        else if (args.Key == Key.F && Keyboard.Modifiers == ModifierKeys.Control)
        {
            ModelSearch.Visibility = Visibility.Visible;
            ModelSearch.Focus();
            args.Handled = true;
        }
    }

    private void FilterModels(object sender, TextChangedEventArgs args)
    {
        if (ModelRows != null) RenderModelPicker();
    }

    private void RenderModelPicker()
    {
        if (ModelPicker.Visibility != Visibility.Visible) return;
        ModelRows.Children.Clear();
        var current = CurrentModel();
        var currentId = current?.Value<string>("provider");
        var filter = ModelSearch.Text.Trim();
        var catalog = Children(models).Where(row => row.Value<string>("provider_type") != "unknown").ToArray();
        if (catalog.Length == 0)
        {
            var empty = Text(L("No model configured", "还没有配置模型"), "Secondary");
            empty.TextAlignment = TextAlignment.Center;
            empty.Margin = new Thickness(0, 12, 0, 8);
            ModelRows.Children.Add(empty);
            var configure = ButtonFor(L("Open settings", "去设置"), () =>
            {
                CloseModelPicker();
                SettingsClick(this, new RoutedEventArgs());
                settingsDetail = true;
                SelectSettingsPage("models");
            }, true);
            configure.HorizontalAlignment = HorizontalAlignment.Center;
            ModelRows.Children.Add(configure);
        }
        else
        {
            foreach (var custom in new[] { false, true })
            {
                var group = new StackPanel();
                var options = catalog.Where(row => row.Value<bool>("is_custom") == custom).Where(row =>
                    (row.Value<string>("provider") ?? "").IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0
                    || (row.Value<string>("model") ?? "").IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0).ToArray();
                foreach (var row in options)
                {
                    var key = row.Value<string>("provider") ?? "";
                    var name = row.Value<string>("model") ?? key;
                    var available = row.Value<bool>("available");
                    var button = SheetRow(name, key == currentId,
                        available ? key : $"{key} · {L("No credentials", "未配置凭证")}", () =>
                    {
                        if (selected == null) model = key;
                        else
                        {
                            selected.Model = key;
                            selected.ThinkingLevel = null;
                        }
                        WriteUiPreference("Provider", key);
                        CloseModelPicker();
                        RenderComposer();
                    });
                    button.IsEnabled = available;
                    if (!available)
                        button.ToolTip = L("No credential configured; add an API Key to use it.", "未配置凭证，补上 API Key 后可用");
                    group.Children.Add(button);
                }
                if (options.Length == 0)
                {
                    var empty = filter.Length > 0 ? L("No matching models", "没有匹配的模型")
                        : custom ? L("Add a custom model in settings", "没有自定义模型，在设置里添加一个")
                        : L("Sign in to a provider first", "没有订阅模型，先登录一个服务商");
                    group.Children.Add(Text(empty, "Secondary", 11));
                }

                var title = custom ? L("Custom models", "自定义模型") : L("Subscription models", "订阅模型");
                var disclosure = new Expander
                {
                    Header = Text(title, "Secondary", 12),
                    Content = group,
                    IsExpanded = filter.Length > 0 || (custom ? customModelsOpen : subscriptionModelsOpen ?? current?.Value<bool>("is_custom") != true),
                };
                disclosure.SetResourceReference(StyleProperty, "TranscriptExpander");
                void Store(bool expanded)
                {
                    if (filter.Length > 0) return;
                    if (custom) customModelsOpen = expanded;
                    else subscriptionModelsOpen = expanded;
                }
                disclosure.Expanded += (_, args) => { if (args.OriginalSource == disclosure) Store(true); };
                disclosure.Collapsed += (_, args) => { if (args.OriginalSource == disclosure) Store(false); };
                ModelRows.Children.Add(disclosure);
            }
        }

        if (current?.Value<bool>("supports_image") != true)
        {
            var hint = Text(L("The selected model cannot accept images. Choose a vision model.", "当前模型不支持图片，请换一个视觉模型"), "Secondary", 11);
            hint.Margin = new Thickness(10, 5, 10, 2);
            ModelRows.Children.Add(hint);
        }

        var level = DisplayedThinkingLevel(current);
        var levels = (current?["effort_levels"] as JArray ?? new JArray()).Values<string>().OfType<string>().Where(value => value != "off").ToArray();
        if (current?.Value<bool>("effort_applicable") == true && levels.Length != 0)
        {
            AddSheetLabel(L("Thinking level", "思考强度"));
            foreach (var value in levels)
            {
                ModelRows.Children.Add(SheetRow(EffortLabel(value), value == level, null, () =>
                {
                    _ = ApplyEffortAsync();
                    async Task ApplyEffortAsync()
                    {
                        CloseModelPicker();
                        await WithClientAsync(async (api, cancel) =>
                        {
                            var chat = selected;
                            var result = await api.PostAsync("/models/reasoning-effort", new { provider = currentId, reasoning_effort = value }, cancel);
                            cancel.ThrowIfCancellationRequested();
                            var applied = result.Value<string>("reasoning_effort") ?? value;
                            current["reasoning_effort_override"] = applied;
                            current["reasoning_effort"] = applied;
                            if (chat != null && chat.Model == currentId) chat.ThinkingLevel = applied;
                            RenderComposer();
                        });
                    }
                }));
            }
        }

        if (mode == null) return;
        AddSheetLabel(L("Run mode", "运行模式"));
        foreach (var (value, label, hint) in new[]
        {
            ("standard", L("Standard", "标准"), L("Standard allows every tool", "标准模式允许全部工具")),
            ("plan", L("Plan", "计划"), L("Plan mode plans first and asks before executing", "计划模式会先规划再问你要不要执行")),
            ("minimal", L("Minimal", "最小"), L("Minimal exposes only shell tools", "最小模式只有 shell 工具")),
        })
        {
            ModelRows.Children.Add(SheetRow(label, value == mode, hint, () =>
            {
                _ = ApplyModeAsync();
                async Task ApplyModeAsync()
                {
                    if (changingMode) return;
                    CloseModelPicker();
                    await WithClientAsync(async (api, cancel) =>
                    {
                        changingMode = true;
                        RenderSend();
                        try
                        {
                            var result = await api.PostAsync("/approval_mode", new { mode = value }, cancel);
                            cancel.ThrowIfCancellationRequested();
                            ApplyMode(result);
                        }
                        finally
                        {
                            if (!cancel.IsCancellationRequested)
                            {
                                changingMode = false;
                                RenderComposer();
                            }
                        }
                    });
                }
            }));
        }
    }

    private void AddSheetLabel(string value)
    {
        var heading = Text(value, "Secondary", 11);
        heading.Margin = new Thickness(10, 12, 0, 4);
        ModelRows.Children.Add(heading);
    }

    private Button SheetRow(string label, bool chosen, string? subtitle, Action action)
    {
        var button = ButtonFor(label, action);
        var row = new DockPanel { MinHeight = narrow ? 34 : 24, Margin = new Thickness(0, 2, 0, 2) };
        var check = Text(chosen ? "✓" : "", "Brand", 14);
        check.Width = 14;
        check.Margin = new Thickness(0, 0, 8, 0);
        DockPanel.SetDock(check, Dock.Left);
        row.Children.Add(check);
        var labels = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        labels.Children.Add(Text(label, "Ink", 14));
        if (!string.IsNullOrEmpty(subtitle)) labels.Children.Add(Text(subtitle!, "Secondary", 11));
        row.Children.Add(labels);
        button.Content = row;
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        return button;
    }
}
