using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Microsoft.VisualStudio.Shell;

namespace Nanopi.VisualStudio.Chat;

internal enum ContextKind
{
    Selection,
    Terminal,
    Comment,
}

internal sealed class ContextItem
{
    public const int MaxTerminalOutputChars = 8_000;
    public const int MaxSelectionChars = 60_000;

    private ContextItem(ContextKind kind)
    {
        Kind = kind;
    }

    public string Id { get; } = Guid.NewGuid().ToString("N");
    public ContextKind Kind { get; }
    public string Path { get; private set; } = "";
    public int StartLine { get; private set; }
    public int EndLine { get; private set; }
    public string Text { get; private set; } = "";
    public bool Truncated { get; private set; }
    public string Comment { get; set; } = "";
    public string TerminalName { get; private set; } = "";
    public string? Cwd { get; private set; }
    public string? Command { get; private set; }
    public int? ExitCode { get; private set; }
    public string Output { get; private set; } = "";
    public bool Running { get; private set; }
    public bool TerminalSelection { get; private set; }

    public static ContextItem CreateSelection(string path, int startLine, int endLine, string text, bool truncated = false)
    {
        var clipped = text.Length > MaxSelectionChars;
        return new ContextItem(ContextKind.Selection)
        {
            Path = path,
            StartLine = startLine,
            EndLine = endLine,
            Text = clipped ? text.Substring(0, MaxSelectionChars) : text,
            Truncated = truncated || clipped,
        };
    }

    public static ContextItem CreateComment(string path, int startLine, int endLine, string text, bool truncated = false)
    {
        var clipped = text.Length > MaxSelectionChars;
        return new ContextItem(ContextKind.Comment)
        {
            Path = path,
            StartLine = startLine,
            EndLine = endLine,
            Text = clipped ? text.Substring(0, MaxSelectionChars) : text,
            Truncated = truncated || clipped,
        };
    }

    public static ContextItem CreateTerminal(
        string name,
        string? cwd,
        string? command,
        int? exitCode,
        string output,
        bool running,
        bool selection,
        bool truncated = false)
    {
        var clipped = output.Length > MaxTerminalOutputChars;
        return new ContextItem(ContextKind.Terminal)
        {
            TerminalName = name,
            Cwd = cwd,
            Command = command,
            ExitCode = exitCode,
            Output = clipped ? output.Substring(output.Length - MaxTerminalOutputChars) : output,
            Running = running,
            TerminalSelection = selection,
            Truncated = truncated || clipped,
        };
    }

    internal ContextItem Snapshot() => (ContextItem)MemberwiseClone();

    public string Title => Kind switch
    {
        ContextKind.Selection => ChatView.L("Selected code", "选中的代码"),
        ContextKind.Comment => ChatView.L("Code comment", "代码批注"),
        _ => TerminalSelection
            ? ChatView.L("Terminal selection", "终端选中内容")
            : ChatView.L("Terminal output", "终端输出"),
    };

    public string Detail => Kind switch
    {
        ContextKind.Terminal => TerminalName + (string.IsNullOrEmpty(Command) ? "" : $" · {Command}"),
        _ => $"{Path}:{LineRange(StartLine, EndLine)}",
    };

    public string Preview
    {
        get
        {
            var source = Kind == ContextKind.Terminal ? Output : Text;
            var compact = source.Replace("\r", "").Replace("\n", " ");
            return compact.Length > 240 ? compact.Substring(0, 240) : compact;
        }
    }

    public string FormatForPrompt()
    {
        if (Kind == ContextKind.Selection)
        {
            var fence = FenceFor(Text);
            var note = Truncated ? $" ({ChatView.L("truncated", "内容过长，已截断")})" : "";
            return $"{ChatView.L("Selected code", "选中的代码")} ({Path}:{LineRange(StartLine, EndLine)}){note}:\n{fence}\n{Text}\n{fence}";
        }
        if (Kind == ContextKind.Comment)
        {
            var fence = FenceFor(Text);
            var note = Truncated ? $" ({ChatView.L("truncated", "内容过长，已截断")})" : "";
            var lines = new List<string> { $"{ChatView.L("Code comment", "代码批注")} ({Path}:{LineRange(StartLine, EndLine)}){note}:" };
            var instruction = Comment.Trim();
            if (instruction.Length != 0) lines.Add($"{ChatView.L("Instruction", "说明")}: {instruction}");
            lines.Add($"{fence}\n{Text}\n{fence}");
            return string.Join("\n", lines);
        }
        var bodyFence = FenceFor(Output);
        var title = TerminalSelection
            ? ChatView.L("Terminal selection", "终端选中内容")
            : ChatView.L("Terminal output", "终端输出");
        var heading = $"{title} ({TerminalName}){(Truncated ? $" ({ChatView.L("truncated", "内容过长，已截断")})" : "")}:";
        var outputLines = new List<string> { heading };
        if (!string.IsNullOrEmpty(Cwd)) outputLines.Add($"{ChatView.L("Working directory", "工作目录")}: {Cwd}");
        if (!string.IsNullOrEmpty(Command)) outputLines.Add($"{ChatView.L("Last command", "最后命令")}: {Command}");
        if (ExitCode != null) outputLines.Add($"{ChatView.L("Exit code", "退出码")}: {ExitCode}");
        else if (Running) outputLines.Add($"{ChatView.L("Exit code", "退出码")}: {ChatView.L("running…", "运行中…")}");
        outputLines.Add($"{bodyFence}text\n{Output}\n{bodyFence}");
        return string.Join("\n", outputLines);
    }

    private static string LineRange(int startLine, int endLine) =>
        startLine == endLine ? $"{startLine}" : $"{startLine}-{endLine}";

    private static string FenceFor(string text)
    {
        var longest = 0;
        var run = 0;
        foreach (var character in text)
        {
            if (character == '`')
            {
                run++;
                if (run > longest) longest = run;
            }
            else run = 0;
        }
        return new string('`', Math.Max(4, longest + 1));
    }
}

public partial class ChatView
{
    private readonly List<ContextItem> contextItems = new();
    private TextBox? lastCommentEditor;
    private static readonly Regex TerminalMention = new(@"(^|\s)@terminal(?=\s|$)", RegexOptions.IgnoreCase);

    internal void AddContext(ContextItem item)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (disposed) return;
        contextItems.Add(item);
        draftEdits++;
        ShowChatPane();
        RenderContextItems();
        RenderSend();
        if (item.Kind == ContextKind.Comment && lastCommentEditor != null)
        {
            lastCommentEditor.Focus();
            lastCommentEditor.CaretIndex = lastCommentEditor.Text.Length;
        }
        else Prompt.Focus();
    }

    private void RenderContextItems()
    {
        if (ContextCards == null) return;
        ContextCards.Children.Clear();
        lastCommentEditor = null;
        foreach (var item in contextItems.ToArray())
        {
            var card = new Border
            {
                CornerRadius = new CornerRadius(12),
                Padding = new Thickness(10, 6, 24, 6),
                Margin = new Thickness(0, 0, 8, 6),
                MaxWidth = 320,
            };
            card.SetResourceReference(Border.BackgroundProperty, "Muted");
            var stack = new StackPanel();
            var title = Text(item.Title, "Ink", 11);
            title.FontWeight = FontWeights.Medium;
            stack.Children.Add(title);
            var detail = Text(item.Detail, "Secondary", 11);
            detail.TextTrimming = TextTrimming.CharacterEllipsis;
            detail.TextWrapping = TextWrapping.NoWrap;
            stack.Children.Add(detail);
            if (item.Kind == ContextKind.Comment)
            {
                var host = new Grid { Margin = new Thickness(0, 4, 0, 2) };
                var editor = new TextBox
                {
                    Text = item.Comment,
                    MinHeight = 28,
                    FontSize = 12,
                    TextWrapping = TextWrapping.Wrap,
                    AcceptsReturn = false,
                };
                Label(editor, L("Add a comment for NanoPi", "为 NanoPi 添加批注"));
                var placeholder = Text(L("Add a comment…", "输入代码批注…"), "Secondary", 11);
                placeholder.IsHitTestVisible = false;
                placeholder.Margin = new Thickness(8, 7, 0, 0);
                placeholder.Visibility = item.Comment.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
                editor.TextChanged += (_, _) =>
                {
                    if (item.Comment == editor.Text) return;
                    item.Comment = editor.Text;
                    draftEdits++;
                    placeholder.Visibility = editor.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
                };
                host.Children.Add(editor);
                host.Children.Add(placeholder);
                stack.Children.Add(host);
                lastCommentEditor = editor;
            }
            else
            {
                var preview = Text(item.Preview, "Secondary", 11);
                preview.FontFamily = new FontFamily("Consolas");
                preview.MaxHeight = 34;
                preview.TextTrimming = TextTrimming.CharacterEllipsis;
                stack.Children.Add(preview);
                preview.ToolTip = item.Kind == ContextKind.Terminal ? item.Output : item.Text;
            }
            card.Child = stack;
            var chip = ButtonFor("×", () =>
            {
                contextItems.Remove(item);
                draftEdits++;
                RenderContextItems();
                RenderSend();
            });
            Label(chip, L("Remove context", "移除上下文"));
            chip.MinHeight = 0;
            chip.Width = chip.Height = 20;
            chip.Padding = new Thickness(0);
            chip.HorizontalAlignment = HorizontalAlignment.Right;
            chip.VerticalAlignment = VerticalAlignment.Top;
            chip.Margin = new Thickness(0, 4, 4, 0);
            var tile = new Grid();
            tile.Children.Add(card);
            tile.Children.Add(chip);
            ContextCards.Children.Add(tile);
        }
        RenderSend();
    }

    private string ContextPrompt(string message, IReadOnlyList<ContextItem> items)
    {
        if (items.Count == 0) return message;
        var body = string.Join("\n\n", items.Select(item => item.FormatForPrompt()));
        var block = $"{L("Context", "附加上下文")}:\n{body}";
        var head = message.Trim();
        return head.Length == 0 ? block : $"{head}\n\n{block}";
    }

    private static bool HasTerminalMention(string text) => TerminalMention.IsMatch(text);

    private static string StripTerminalMention(string text) =>
        TerminalMention.Replace(text, "$1").Trim();
}
