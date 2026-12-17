using System;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Threading;
using Markdig;
using Markdig.Extensions.EmphasisExtras;
using Markdig.Extensions.TaskLists;
using Markdig.Syntax;
using Markdig.Syntax.Inlines;
using Block = System.Windows.Documents.Block;
using Inline = System.Windows.Documents.Inline;
using List = System.Windows.Documents.List;
using ListItem = System.Windows.Documents.ListItem;
using Table = System.Windows.Documents.Table;
using TableRow = System.Windows.Documents.TableRow;
using TableCell = System.Windows.Documents.TableCell;

namespace Nanopi.VisualStudio.Chat;

internal static class MarkdownView
{
    private static readonly MarkdownPipeline Pipeline = new MarkdownPipelineBuilder()
        .UsePipeTables()
        .UseTaskLists()
        .UseAutoLinks()
        .UseEmphasisExtras(EmphasisExtraOptions.Strikethrough)
        .DisableHtml()
        .Build();

    public static RichTextBox Create(string text, bool markdown, bool dark)
    {
        var document = new FlowDocument
        {
            PagePadding = new Thickness(0),
            LineHeight = ChatView.L("en", "zh") == "zh" ? 25.92 : 23.68,
            FontSize = 16,
        };
        if (markdown)
            foreach (var block in Markdown.Parse(text, Pipeline)) document.Blocks.Add(BlockOf(block, dark));
        else
            document.Blocks.Add(new Paragraph(new Run(text)) { Margin = new Thickness(0) });

        return new RichTextBox(document)
        {
            BorderThickness = new Thickness(0),
            Padding = new Thickness(0),
            Background = Brushes.Transparent,
            IsReadOnly = true,
            IsDocumentEnabled = true,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
        };
    }

    private static Block BlockOf(Markdig.Syntax.Block block, bool dark)
    {
        switch (block)
        {
            case HeadingBlock heading:
                var title = ParagraphOf(heading);
                title.FontSize = heading.Level switch { 1 => 21.6, 2 => 19.2, 3 => 17.28, _ => 16 };
                title.FontWeight = FontWeights.SemiBold;
                title.Margin = new Thickness(0, 8, 0, 6);
                return title;
            case CodeBlock code:
                var language = (code as FencedCodeBlock)?.Info?.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
                return new BlockUIContainer(CodeBlockOf(code.Lines.ToString(), language, dark))
                {
                    Margin = new Thickness(0, 6, 0, 9),
                };
            case QuoteBlock quote:
                var quotation = new Section { Padding = new Thickness(10, 0, 0, 0), BorderThickness = new Thickness(2, 0, 0, 0) };
                quotation.SetResourceReference(Section.BorderBrushProperty, "Hairline");
                foreach (var child in quote) quotation.Blocks.Add(BlockOf(child, dark));
                return quotation;
            case ListBlock items:
                var list = new List
                {
                    MarkerStyle = items.IsOrdered ? TextMarkerStyle.Decimal : TextMarkerStyle.Disc,
                    Margin = new Thickness(0, 2, 0, 7),
                    Padding = new Thickness(24, 0, 0, 0),
                };
                if (items.IsOrdered && int.TryParse(items.OrderedStart, out var start) && start > 0) list.StartIndex = start;
                foreach (var item in items)
                {
                    var row = new ListItem();
                    if (item is ContainerBlock group)
                        foreach (var child in group) row.Blocks.Add(BlockOf(child, dark));
                    list.ListItems.Add(row);
                }
                return list;
            case Markdig.Extensions.Tables.Table source:
                var table = new Table { CellSpacing = 0, Margin = new Thickness(0, 3, 0, 7) };
                var rows = new TableRowGroup();
                foreach (var child in source)
                {
                    if (child is not Markdig.Extensions.Tables.TableRow line) continue;
                    var row = new TableRow();
                    foreach (var element in line)
                    {
                        if (element is not Markdig.Extensions.Tables.TableCell value) continue;
                        var cell = new TableCell { BorderThickness = new Thickness(0, 0, 1, 1), Padding = new Thickness(6, 3, 6, 3) };
                        cell.SetResourceReference(TableCell.BorderBrushProperty, "Hairline");
                        foreach (var entry in value) cell.Blocks.Add(BlockOf(entry, dark));
                        row.Cells.Add(cell);
                    }
                    if (line.IsHeader) row.FontWeight = FontWeights.SemiBold;
                    rows.Rows.Add(row);
                }
                table.RowGroups.Add(rows);
                return table;
            case ThematicBreakBlock:
                var separator = new Paragraph { BorderThickness = new Thickness(0, 0, 0, 1), Margin = new Thickness(0, 4, 0, 8) };
                separator.SetResourceReference(Paragraph.BorderBrushProperty, "Hairline");
                return separator;
            case LeafBlock leaf:
                return ParagraphOf(leaf);
            default:
                return new Paragraph { Margin = new Thickness(0) };
        }
    }

    private static Border CodeBlockOf(string code, string language, bool dark)
    {
        var box = new Border { CornerRadius = new CornerRadius(10), BorderThickness = new Thickness(1) };
        box.SetResourceReference(Border.BorderBrushProperty, "Hairline");
        box.SetResourceReference(Border.BackgroundProperty, "Code");
        var stack = new DockPanel();
        box.Child = stack;
        var header = new Border { Height = 30, CornerRadius = new CornerRadius(10, 10, 0, 0), BorderThickness = new Thickness(0, 0, 0, 1) };
        header.SetResourceReference(Border.BorderBrushProperty, "HairlineSoft");
        DockPanel.SetDock(header, Dock.Top);
        stack.Children.Add(header);
        var actions = new DockPanel { Margin = new Thickness(10, 3, 6, 3) };
        header.Child = actions;
        var copy = new Button { Content = ChatView.L("Copy", "复制"), FontSize = 10.5, Padding = new Thickness(4, 2, 4, 2) };
        copy.Click += (_, _) =>
        {
            if (!TryCopyText(code)) return;
            copy.Content = ChatView.L("Copied", "已复制");
            var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1200) };
            timer.Tick += (_, _) =>
            {
                timer.Stop();
                copy.Content = ChatView.L("Copy", "复制");
            };
            timer.Start();
        };
        DockPanel.SetDock(copy, Dock.Right);
        actions.Children.Add(copy);
        var label = new TextBlock
        {
            Text = language.Length == 0 ? "code" : language.ToLowerInvariant(),
            FontSize = 10.5,
            FontFamily = new FontFamily("Cascadia Mono, Consolas"),
            VerticalAlignment = VerticalAlignment.Center,
        };
        label.SetResourceReference(TextBlock.ForegroundProperty, "Secondary");
        actions.Children.Add(label);
        var block = new TextBlock
        {
            FontFamily = new FontFamily("Cascadia Mono, Consolas"),
            FontSize = 12,
            LineHeight = 18.6,
            Margin = new Thickness(12),
        };
        block.SetResourceReference(TextBlock.ForegroundProperty, "CodeInk");
        block.Inlines.Add(SyntaxHighlighting.Code(code, language, dark));
        stack.Children.Add(new ScrollViewer
        {
            Content = block,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
        });
        return box;
    }

    private static Paragraph ParagraphOf(LeafBlock leaf)
    {
        var paragraph = new Paragraph { Margin = new Thickness(0, 0, 0, 5) };
        if (leaf.Inline != null) AddInlines(leaf.Inline, paragraph.Inlines);
        return paragraph;
    }

    private static void AddInlines(ContainerInline source, InlineCollection target)
    {
        for (var child = source.FirstChild; child != null; child = child.NextSibling)
        {
            Inline inline;
            switch (child)
            {
                case LiteralInline text:
                    inline = new Run(text.Content.ToString());
                    break;
                case HtmlEntityInline entity:
                    inline = new Run(entity.Transcoded.ToString());
                    break;
                case LineBreakInline line:
                    inline = line.IsHard ? new LineBreak() : new Run(" ");
                    break;
                case CodeInline code:
                    var run = new Run(code.Content) { FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 12 };
                    run.SetResourceReference(TextElement.BackgroundProperty, "Muted");
                    inline = run;
                    break;
                case EmphasisInline emphasis:
                    Span span = emphasis.DelimiterChar == '~'
                        ? new Span { TextDecorations = TextDecorations.Strikethrough }
                        : emphasis.DelimiterCount == 2 ? new Bold() : new Italic();
                    AddInlines(emphasis, span.Inlines);
                    inline = span;
                    break;
                case TaskList task:
                    inline = new Run(task.Checked ? "☑ " : "☐ ");
                    break;
                case AutolinkInline autolink:
                    if (IsWebLink(autolink.Url))
                    {
                        var autoLink = new Hyperlink(new Run(autolink.Url));
                        autoLink.SetResourceReference(TextElement.ForegroundProperty, "Brand");
                        autoLink.Click += (_, _) => OpenWebLink(autolink.Url);
                        inline = autoLink;
                    }
                    else inline = new Run(autolink.Url);
                    break;
                case LinkInline { IsImage: false, Url: string url } link when IsWebLink(url):
                    var hyperlink = new Hyperlink();
                    hyperlink.SetResourceReference(TextElement.ForegroundProperty, "Brand");
                    hyperlink.Click += (_, _) => OpenWebLink(url);
                    AddInlines(link, hyperlink.Inlines);
                    inline = hyperlink;
                    break;
                case ContainerInline container:
                    var remaining = new Span();
                    AddInlines(container, remaining.Inlines);
                    inline = remaining;
                    break;
                default:
                    continue;
            }
            target.Add(inline);
        }
    }

    internal static bool IsWebLink(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp);

    internal static bool TryCopyText(string text)
    {
        if (text.Length == 0) return false;
        try
        {
            Clipboard.SetText(text);
            return true;
        }
        catch (ExternalException error)
        {
            Trace.TraceWarning("NanoPi clipboard: {0}", error.Message);
            return false;
        }
    }

    internal static void OpenWebLink(string url)
    {
        if (!IsWebLink(url)) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose(); }
        catch (System.ComponentModel.Win32Exception error)
        {
            MessageBox.Show(error.Message, "NanoPi", MessageBoxButton.OK, MessageBoxImage.Error);
        }
    }
}
