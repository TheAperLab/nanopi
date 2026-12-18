using System;
using System.Collections.Generic;
using System.Globalization;
using MemoryStream = System.IO.MemoryStream;
using IOException = System.IO.IOException;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private static readonly Regex ChineseRuns = new(
        @"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]+|[^\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]+",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex ChineseCharacters = new(@"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]", RegexOptions.Compiled);

    private static TextBlock Shimmer(TextBlock text)
    {
        // The browser's shimmer sweep, approximated with an opacity pulse.
        text.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(0.45, 1, TimeSpan.FromMilliseconds(1100))
        {
            AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever,
        });
        return text;
    }

    private void FillMessage(Panel content, ChatMessage message, bool streaming)
    {
        content.Children.Clear();
        switch (message.Role)
        {
            case "user":
                RenderUserMessage(content, message);
                return;
            case "system":
                var value = string.Concat(message.Blocks.Where(block => block.Type == "text").Select(block => block.Text.ToString()));
                if (value.Length != 0)
                {
                    var text = Text(value, "Secondary", 13);
                    text.TextAlignment = TextAlignment.Center;
                    var pill = Capsule(text, "Muted", false, 12);
                    pill.HorizontalAlignment = HorizontalAlignment.Center;
                    pill.Padding = new Thickness(12, 6, 12, 6);
                    content.Children.Add(pill);
                }
                return;
        }

        if (message.Blocks.Count == 0 && streaming)
        {
            var working = new StackPanel { Orientation = Orientation.Horizontal, Height = 28 };
            working.Children.Add(Spinner());
            var label = Shimmer(Text(L("Thinking", "正在思考"), "Secondary"));
            label.Margin = new Thickness(8, 0, 0, 0);
            working.Children.Add(label);
            content.Children.Add(working);
        }

        if (!string.IsNullOrEmpty(message.Model))
        {
            var caption = Text(message.Model!, "Secondary", 11);
            caption.Opacity = 0.7;
            caption.Margin = new Thickness(0, 0, 0, 12);
            content.Children.Add(caption);
        }

        var group = new List<MessageBlock>();
        var index = 0;
        foreach (var block in message.Blocks)
        {
            if (block.Type is "text" or "subagent") Flush();
            if (block.Type == "text")
            {
                var markdown = MarkdownView.Create(block.Text.ToString(), true, dark);
                markdown.Margin = new Thickness(0, 0, 0, 14);
                content.Children.Add(markdown);
            }
            else if (block.Type == "subagent")
            {
                group.Add(block);
                Flush();
            }
            else if (block.Type != "artifact") group.Add(block);
        }
        Flush();

        if (message.Usage is JObject usage)
        {
            var context = usage.Value<long>("context");
            var output = usage.Value<long>("output");
            var cost = usage.Value<double>("cost");
            var cache = context > 0 ? $" · {L("cache", "缓存")} {100d * Math.Min(1, (double)usage.Value<long>("cache_read") / context):0}%" : "";
            var price = cost > 0 ? $" · {FormatCost(cost)}" : "";
            var row = Text($"{FormatTokens(context)} {L("context", "上下文")} · {FormatTokens(output)} {L("output", "输出")}{cache}{price}", "Secondary", 11);
            row.Opacity = 0.7;
            row.ToolTip = $"{usage.Value<long>("input")} {L("input", "输入")} · {output} {L("output", "输出")}";
            content.Children.Add(row);
        }

        var copyMenu = new ContextMenu();
        var copy = new MenuItem { Header = L("Copy reply", "复制回复") };
        copy.Click += (_, _) =>
        {
            var text = string.Join("\n\n", message.Blocks.Where(block => block.Type == "text").Select(block => block.Text.ToString()));
            MarkdownView.TryCopyText(text);
        };
        copyMenu.Items.Add(copy);
        content.ContextMenu = copyMenu;

        void Flush()
        {
            if (group.Count == 0) return;
            content.Children.Add(ProcessGroup(message, group, index++, streaming));
            group.Clear();
        }
    }

    private static void RenderUserMessage(Panel content, ChatMessage message)
    {
        if (message.Images?.Count > 0)
        {
            var images = new System.Windows.Controls.Primitives.UniformGrid
            {
                Columns = 2, HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 0, 0, 8),
            };
            foreach (var item in Children(message.Images))
            {
                var bitmap = DecodeImage(item.Value<string>("data") ?? "", 512);
                if (bitmap == null) continue;
                images.Children.Add(new Image
                {
                    Source = bitmap, MaxHeight = 256, Stretch = Stretch.Uniform,
                    Margin = new Thickness(4, 0, 0, 4),
                });
            }
            if (images.Children.Count != 0) content.Children.Add(images);
        }

        var text = string.Concat(message.Blocks.Where(block => block.Type == "text").Select(block => block.Text.ToString())).Trim();
        if (text.Length == 0) return;
        var body = new TextBlock { TextWrapping = TextWrapping.Wrap, FontSize = 16, LineHeight = uiLanguage == "zh" ? 25.9 : 23.7 };
        body.SetResourceReference(TextBlock.ForegroundProperty, "BubbleInk");
        foreach (Match run in ChineseRuns.Matches(text))
            body.Inlines.Add(new System.Windows.Documents.Run(run.Value)
            {
                FontSize = ChineseCharacters.IsMatch(run.Value) ? 16 : 15,
                FontWeight = ChineseCharacters.IsMatch(run.Value) ? FontWeights.Normal : FontWeight.FromOpenTypeWeight(420),
            });
        var bubble = Capsule(body, "Bubble", false);
        bubble.Padding = new Thickness(16, 12, 16, 12);
        bubble.Margin = new Thickness(0);
        bubble.HorizontalAlignment = HorizontalAlignment.Right;
        content.Children.Add(bubble);
    }

    private static BitmapImage? DecodeImage(string data, int width)
    {
        try
        {
            using var bytes = new MemoryStream(Convert.FromBase64String(data));
            var bitmap = new BitmapImage();
            bitmap.BeginInit();
            bitmap.CacheOption = BitmapCacheOption.OnLoad;
            bitmap.DecodePixelWidth = width;
            bitmap.StreamSource = bytes;
            bitmap.EndInit();
            bitmap.Freeze();
            return bitmap;
        }
        catch (Exception error) when (error is FormatException or NotSupportedException or IOException or ArgumentException)
        {
            return null;
        }
    }

    private Expander ProcessGroup(ChatMessage message, IReadOnlyList<MessageBlock> group, int index, bool streaming)
    {
        var tools = group.Count(block => block.Type == "tool");
        var agents = group.Count(block => block.Type == "subagent");
        var thinking = group.Count - tools - agents;
        var active = streaming && group.Any(block => block.Running || AgentPending(block.Job));
        var label = agents > 0 ? $"{L("Agents", "子代理")} {agents}"
            : tools > 0 ? $"{L("Ran", "已运行")} {tools} {L("commands", "条命令")}"
            : L("Thought", "已思考") + (thinking > 1 ? $" {thinking} {L("times", "次")}" : "");

        var processes = new StackPanel();
        for (var row = 0; row < group.Count; row++)
        {
            var block = group[row];
            string summary;
            string output;
            string status;
            if (block.Type == "subagent")
            {
                var job = block.Job!;
                summary = job.Value<string>("scope") ?? job.Value<string>("id") ?? L("Subagent", "子代理");
                var facts = new List<string>();
                if (job.Value<string>("status") is string state) facts.Add(state);
                if (job.Value<string>("elapsed") is string elapsed && elapsed.Length != 0) facts.Add(elapsed);
                if (job.Value<long?>("toolUses") is long toolUses) facts.Add($"{toolUses} tools");
                if (job.Value<long?>("tokens") is long tokens) facts.Add($"{tokens} tokens");
                var details = new[]
                {
                    string.Join(" · ", facts),
                    job["recentActivities"]?.Last?.Value<string>(),
                    job.Value<string>("prompt"),
                    job.Value<string>("report"),
                };
                output = string.Join("\n\n", details.Where(detail => !string.IsNullOrEmpty(detail)));
                status = AgentPending(job) ? "running" : job.Value<string>("status") == "completed" ? "done" : "error";
            }
            else if (block.Type == "reasoning")
            {
                summary = L("Thought", "已思考");
                output = block.Text.ToString();
                status = "";
            }
            else
            {
                summary = ToolSummary(block);
                output = block.Text.Length > 0 ? block.Text.ToString() : block.Progress ?? "";
                status = streaming && block.Running ? "running" : block.Failed ? "error" : "done";
            }

            var heading = new DockPanel { MinHeight = 36 };
            if (status.Length != 0)
            {
                FrameworkElement icon = status == "running" ? Spinner() : Text(status == "error" ? "△" : "✓", status == "error" ? "Danger" : "Success", 14);
                icon.Margin = new Thickness(0, 0, 8, 0);
                icon.VerticalAlignment = VerticalAlignment.Center;
                DockPanel.SetDock(icon, Dock.Left);
                heading.Children.Add(icon);
            }
            var name = Text(summary, block.Type == "reasoning" ? "Secondary" : "Ink", 14);
            name.VerticalAlignment = VerticalAlignment.Center;
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            name.TextWrapping = TextWrapping.NoWrap;
            heading.Children.Add(name);
            var body = Text(output, "Secondary", block.Type == "reasoning" ? 14 : 11);
            if (block.Type != "reasoning") body.FontFamily = new FontFamily("Cascadia Mono, Consolas");
            body.Margin = new Thickness(10, 5, 10, 8);
            var detail = new ScrollViewer { Content = body, MaxHeight = 320, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
            processes.Children.Add(Disclosure(message, $"process:{index}:{row}", heading, detail, false));
        }

        var wrapper = Capsule(processes, "Muted", false, 12);
        wrapper.Padding = new Thickness(6);
        wrapper.Margin = new Thickness(0, 4, 0, 0);
        var title = Text(label, "Secondary", 14);
        if (active) Shimmer(title);
        var disclosure = Disclosure(message, $"process:{index}", title, wrapper, active);
        disclosure.Margin = new Thickness(0, 0, 0, 14);
        return disclosure;
    }

    private static bool AgentPending(JObject? job) => job?.Value<string>("status") is "queued" or "running";

    private Expander Disclosure(ChatMessage message, string key, UIElement header, UIElement content, bool open)
    {
        var view = new Expander
        {
            Header = header,
            Content = content,
            IsExpanded = message.Disclosure.TryGetValue(key, out var previous) ? previous : open,
        };
        view.SetResourceReference(StyleProperty, "TranscriptExpander");
        view.Expanded += (_, args) => { if (args.OriginalSource == view) message.Disclosure[key] = true; };
        view.Collapsed += (_, args) => { if (args.OriginalSource == view) message.Disclosure[key] = false; };
        return view;
    }

    private static string ToolSummary(MessageBlock block)
    {
        var summary = block.Details?.Trim();
        if (string.IsNullOrEmpty(summary) && !string.IsNullOrEmpty(block.Arguments))
        {
            summary = block.Arguments;
            try
            {
                var args = JObject.Parse(block.Arguments!);
                foreach (var key in new[] { "command", "path", "pattern", "url", "query" })
                {
                    if (args.Value<string>(key) is not string label || string.IsNullOrWhiteSpace(label)) continue;
                    summary = label;
                    break;
                }
            }
            catch (JsonException) { }
            catch (InvalidCastException) { }
        }
        var compact = Regex.Replace(summary ?? block.Name ?? "", @"\s+", " ").Trim();
        return compact.Length > 120 ? compact.Substring(0, 120) : compact;
    }

    private static Path Spinner(string color = "Secondary")
    {
        var rotation = new RotateTransform(0, 7, 7);
        rotation.BeginAnimation(RotateTransform.AngleProperty,
            new DoubleAnimation(0, 360, TimeSpan.FromMilliseconds(850)) { RepeatBehavior = RepeatBehavior.Forever });
        var path = new Path
        {
            Width = 14, Height = 14, Data = Geometry.Parse("M7,1 A6,6 0 1 1 1,7"), StrokeThickness = 1.5,
            StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
            RenderTransform = rotation,
        };
        path.SetResourceReference(Shape.StrokeProperty, color);
        return path;
    }

    private static string FormatCost(double usd) =>
        usd <= 0 ? "$0" : usd.ToString(usd < 0.01 ? "$0.0000" : usd < 1 ? "$0.000" : "$0.00", CultureInfo.InvariantCulture);
}
