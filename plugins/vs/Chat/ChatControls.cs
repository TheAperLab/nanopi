using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using Microsoft.VisualStudio.Shell;
using Microsoft.Win32;
using Nanopi.VisualStudio.Editor;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private string? filesPath;
    private JToken? filesListing;
    private string? filesError;
    private readonly Dictionary<string, JToken> openDirs = new(StringComparer.Ordinal);
    private readonly HashSet<(int Revision, string Path)> pendingDirectoryExpansions = new();
    private ListBoxItem? renamingItem;
    private JObject? deletingRow;
    private bool searchOpen;
    private int fileTreeRevision;

    private async Task RefreshProjectSubtitleAsync(NanopiClient api, string cwd, System.Threading.CancellationToken cancel)
    {
        ProjectSubtitle.Text = cwd;
        ProjectSubtitle.ToolTip = cwd;
        try
        {
            var head = await api.GetAsync($"/fs/read?path={E(Path.Combine(cwd, ".git", "HEAD"))}", cancel);
            if (cancel.IsCancellationRequested || cwd != directory) return;
            var value = head.Value<string>("content")?.Trim() ?? "";
            const string branch = "ref: refs/heads/";
            if (value.Length != 0)
                ProjectSubtitle.Text = $"⑂  {(value.StartsWith(branch, StringComparison.Ordinal) ? value.Substring(branch.Length) : value.Substring(0, Math.Min(7, value.Length)))}";
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (NanopiApiException) { } // The workspace can be outside Git.
        catch (HttpRequestException) { } // The activity poll reports disconnects.
        catch (OperationCanceledException) { } // The branch label can fall back to the workspace path on timeout.
    }

    private IEnumerable<JObject> AvailableModels() => Children(models)
        .Where(row => row.Value<string>("provider_type") != "unknown" && row.Value<bool>("available"));

    private JObject? CurrentModel()
    {
        var available = AvailableModels();
        var key = selected?.Model ?? model;
        return available.FirstOrDefault(row => row.Value<string>("provider") == key) ?? available.FirstOrDefault();
    }

    private async Task RefreshModelsAsync(NanopiClient api, System.Threading.CancellationToken cancel)
    {
        var next = (JArray)await api.GetAsync("/models", cancel);
        cancel.ThrowIfCancellationRequested();
        models = next;
        RenderComposer();
        RenderConversation();
    }

    private void FilterSessions(object sender, TextChangedEventArgs args)
    {
        if (History != null && !pickingFiles) RefreshSidebar();
    }

    // Timestamps arrive in seconds or milliseconds depending on the writer.
    private static long AsMs(long timestamp) => timestamp < 1_000_000_000_000L ? timestamp * 1000 : timestamp;

    private static string RelativeTime(long timestamp)
    {
        var diff = Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - AsMs(timestamp));
        const long minute = 60_000;
        const long hour = 3_600_000;
        const long day = 86_400_000;
        if (uiLanguage == "en")
        {
            if (diff < minute) return "just now";
            if (diff < hour) return $"{diff / minute}m ago";
            if (diff < day) return $"{diff / hour}h ago";
            if (diff < 30 * day) return $"{diff / day}d ago";
            if (diff < 365 * day) return $"{diff / (30 * day)}mo ago";
            return $"{diff / (365 * day)}y ago";
        }
        if (diff < minute) return "刚刚";
        if (diff < hour) return $"{diff / minute} 分钟前";
        if (diff < day) return $"{diff / hour} 小时前";
        if (diff < 30 * day) return $"{diff / day} 天前";
        if (diff < 365 * day) return $"{diff / (30 * day)} 个月前";
        return $"{diff / (365 * day)} 年前";
    }

    private void RefreshSidebar(bool beginRename = false)
    {
        var editing = renamingItem;
        var restoreFocus = beginRename || editing?.IsKeyboardFocusWithin == true;
        updatingHistory = true;
        try
        {
            History.Items.Clear();
            if (pickingFiles)
            {
                RenderFileTree();
                return;
            }
            if (TerminalPane.Visibility == Visibility.Visible)
            {
                var note = new StackPanel { Margin = new Thickness(11, 12, 11, 0) };
                note.Children.Add(Text(L("The terminal is open.", "终端已打开。"), "Secondary"));
                note.Children.Add(Text(L("Commands run locally and stay out of the conversation.", "命令只在本机执行，不进入对话上下文。"), "Secondary", 11));
                History.Items.Add(new ListBoxItem { Content = note, Focusable = false });
                return;
            }
            var known = new HashSet<string>();
            var filter = SessionSearch.Text.Trim();
            string? lastDay = null;
            var listed = 0;
            foreach (var row in Children(sessions).OrderByDescending(row => AsMs(row.Value<long>("updated_at"))))
            {
                var id = row.Value<string>("id") ?? "";
                var name = row.Value<string>("name") ?? L("New chat", "新会话");
                if (!known.Add(id) || name.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                var date = DateTimeOffset.FromUnixTimeMilliseconds(AsMs(row.Value<long>("updated_at"))).LocalDateTime.Date;
                var days = (DateTime.Today - date).TotalDays;
                var group = days <= 0 ? L("Today", "今天") : days == 1 ? L("Yesterday", "昨天")
                    : days < 7 ? L("Last 7 days", "最近 7 天") : L("Older", "更早");
                if (group != lastDay)
                {
                    lastDay = group;
                    History.Items.Add(new ListBoxItem { Content = GroupLabel(group), IsEnabled = false, Focusable = false });
                }
                AddSessionRow(row, filter);
                listed++;
            }
            foreach (var chat in conversations.Values)
            {
                if (chat.Project != project || chat.Messages.Count == 0 && chat.RejectedDrafts.Count == 0 || !known.Add(chat.Id)) continue;
                var name = chat.Name;
                if (name.Length == 0)
                    name = chat.Messages.FirstOrDefault(item => item.Role == "user")?.Blocks.FirstOrDefault()?.Text.ToString()
                        ?? chat.RejectedDrafts.FirstOrDefault()?.Text ?? "";
                if (name.Length > 100) name = name.Substring(0, 100);
                if (name.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                AddSessionRow(new JObject
                {
                    ["id"] = chat.Id,
                    ["name"] = name,
                    ["working_dir"] = chat.Directory,
                    ["project_hash"] = chat.Project,
                    ["draft"] = !chat.Persisted,
                }, filter);
                listed++;
            }
            if (listed == 0)
            {
                var empty = Text(L("No sessions yet", "暂无会话"), "Secondary");
                empty.TextAlignment = TextAlignment.Center;
                empty.Margin = new Thickness(8, 24, 8, 0);
                History.Items.Add(new ListBoxItem { Content = empty, IsEnabled = false, Focusable = false });
            }
        }
        finally
        {
            updatingHistory = false;
            if (restoreFocus && editing?.Content is TextBox editor && History.Items.Contains(editing))
            {
                // Wait for the list to place the editor back in its visual tree.
                History.LayoutUpdated += RestoreRenameFocus;
                void RestoreRenameFocus(object? sender, EventArgs args)
                {
                    History.LayoutUpdated -= RestoreRenameFocus;
                    if (renamingItem != editing || !editor.IsVisible) return;
                    editor.Focus();
                    if (beginRename) editor.SelectAll();
                }
            }
        }
    }

    private static TextBlock GroupLabel(string value)
    {
        var heading = Text(value, "Secondary", 11);
        heading.FontWeight = FontWeights.Medium;
        heading.Margin = new Thickness(11, 10, 0, 4);
        return heading;
    }

    private void AddSessionRow(JObject row, string filter)
    {
        var title = row.Value<string>("name");
        if (string.IsNullOrWhiteSpace(title)) title = L("New chat", "新会话");
        if (title!.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) return;
        var id = row.Value<string>("id")!;

        if (renamingItem is { Tag: string editingId } && editingId == id)
        {
            History.Items.Add(renamingItem);
            return;
        }

        var grid = new Grid { MinHeight = 34 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var label = Text(title);
        label.TextWrapping = TextWrapping.NoWrap;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        label.VerticalAlignment = VerticalAlignment.Center;
        label.Margin = new Thickness(11, 0, 0, 0);
        grid.Children.Add(label);

        if (runningIds.Contains(id))
        {
            // The turn outlives the window that started it: the marker says the
            // daemon is still running this session.
            var dot = new System.Windows.Shapes.Ellipse
            {
                Width = 6, Height = 6, Margin = new Thickness(6, 0, 2, 0), VerticalAlignment = VerticalAlignment.Center,
                Fill = new SolidColorBrush(Color.FromRgb(0x10, 0xb9, 0x81)),
            };
            dot.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(1, 0.35, TimeSpan.FromMilliseconds(900))
            {
                AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever,
            });
            dot.ToolTip = L("Running", "运行中");
            Grid.SetColumn(dot, 1);
            grid.Children.Add(dot);
        }

        var time = Text(RelativeTime(row.Value<long>("updated_at")), "Secondary", 11);
        time.VerticalAlignment = VerticalAlignment.Center;
        time.Margin = new Thickness(6, 0, 4, 0);
        time.Visibility = Visibility.Collapsed;
        Grid.SetColumn(time, 2);
        grid.Children.Add(time);

        var menu = ButtonFor("⋯", () => { });
        menu.MinHeight = 0;
        menu.Width = 26;
        menu.Height = 26;
        menu.Padding = new Thickness(0);
        menu.Margin = new Thickness(2, 0, 4, 0);
        menu.VerticalAlignment = VerticalAlignment.Center;
        menu.Visibility = Visibility.Collapsed;
        Label(menu, L("Session actions", "会话操作"));
        Grid.SetColumn(menu, 3);
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(menu);

        var item = new ListBoxItem { Content = grid, Tag = row, ToolTip = title };
        if (!row.Value<bool>("draft"))
        {
            var context = new ContextMenu();
            var rename = new MenuItem { Header = L("Rename", "重命名") };
            var delete = new MenuItem { Header = L("Delete", "删除") };
            rename.Click += (_, _) => BeginSessionRename(row, id, title!);
            delete.Click += (_, _) => AskDeleteSession(row);
            context.Items.Add(rename);
            context.Items.Add(delete);
            item.ContextMenu = context;
            // Opening the row menu must not select (and load) the session.
            menu.PreviewMouseLeftButtonDown += (_, args) =>
            {
                args.Handled = true;
                context.PlacementTarget = menu;
                context.IsOpen = true;
            };
        }
        else menu.IsEnabled = false;

        item.MouseEnter += (_, _) =>
        {
            time.Visibility = Visibility.Visible;
            if (menu.IsEnabled) menu.Visibility = Visibility.Visible;
        };
        item.MouseLeave += (_, _) =>
        {
            time.Visibility = Visibility.Collapsed;
            menu.Visibility = Visibility.Collapsed;
        };
        History.Items.Add(item);
        if (id == selected?.Id) History.SelectedItem = item;
    }

    private void BeginSessionRename(JObject row, string id, string title)
    {
        var editor = new TextBox { Text = title, Margin = new Thickness(4, 2, 4, 2), MinHeight = 30 };
        Label(editor, L("Rename session", "重命名会话"));
        editor.PreviewKeyDown += (_, args) =>
        {
            if (args.Key is not (Key.Enter or Key.Escape)) return;
            args.Handled = true;
            renamingItem = null;
            var name = editor.Text.Trim();
            if (args.Key == Key.Enter && name.Length != 0 && name != title) _ = RenameSessionAsync(row, name);
            else RefreshSidebar();
        };
        renamingItem = new ListBoxItem { Content = editor, Tag = id };
        RefreshSidebar(beginRename: true);
    }

    private Task RenameSessionAsync(JObject row, string name) => WithClientAsync(async (api, cancel) =>
    {
        var id = row.Value<string>("id")!;
        var target = row.Value<string>("project_hash") ?? project;
        await api.RequestAsync(new HttpMethod("PATCH"), $"/projects/{E(target)}/sessions/{E(id)}/rename", new { name }, cancel);
        if (conversations.TryGetValue(id, out var chat)) chat.Name = name;
        await RefreshSessionsAsync(api, cancel);
        RenderConversation();
    });

    private void AskDeleteSession(JObject row)
    {
        deletingRow = row;
        var name = row.Value<string>("name");
        DeleteConfirmTitle.Text = L("Delete this session?", "删除会话？");
        DeleteConfirmText.Text = $"{(string.IsNullOrWhiteSpace(name) ? L("New chat", "新会话") : name)} {L("will be removed from this device. This cannot be undone.", "将从本机移除，无法撤销。")}";
        DeleteConfirm.Visibility = Visibility.Visible;
    }

    private void CancelDeleteClick(object sender, RoutedEventArgs args)
    {
        deletingRow = null;
        DeleteConfirm.Visibility = Visibility.Collapsed;
    }

    private void ConfirmDeleteClick(object sender, RoutedEventArgs args)
    {
        _ = ConfirmDeleteAsync();
        async Task ConfirmDeleteAsync()
        {
            var row = deletingRow;
            if (row == null) return;
            deletingRow = null;
            DeleteConfirm.Visibility = Visibility.Collapsed;
            await WithClientAsync(async (api, cancel) =>
            {
                var id = row.Value<string>("id")!;
                var target = row.Value<string>("project_hash") ?? project;
                await api.RequestAsync(HttpMethod.Delete, $"/projects/{E(target)}/sessions/{E(id)}", null, cancel);
                conversations.Remove(id);
                if (selected?.Id == id) NewChatClick(this, new RoutedEventArgs());
                await RefreshSessionsAsync(api, cancel);
            });
        }
    }

    private void ResetDraft()
    {
        draftRevision++;
        attachmentReads = 0;
        Prompt.Clear();
        attachments.Clear();
        contextItems.Clear();
        RenderAttachments();
        RenderContextItems();
    }

    private void RenderAttachments()
    {
        Attachments.Children.Clear();
        foreach (var file in attachments)
        {
            var tile = new Grid { Width = file.MediaType == null ? 155 : 64, Height = 64, Margin = new Thickness(0, 0, 8, 6) };
            var bitmap = file.MediaType == null ? null : DecodeImage(file.Content, 144);
            if (bitmap != null)
            {
                var image = new Border { CornerRadius = new CornerRadius(12) };
                image.Background = new ImageBrush(bitmap) { Stretch = Stretch.UniformToFill };
                tile.Children.Add(image);
            }
            else
            {
                var labels = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
                var title = Text(file.Name, "Ink", 11);
                title.TextWrapping = TextWrapping.NoWrap;
                title.TextTrimming = TextTrimming.CharacterEllipsis;
                labels.Children.Add(title);
                var extension = Path.GetExtension(file.Name).TrimStart('.');
                labels.Children.Add(Text($"{extension.ToUpperInvariant()} · {L("attachment", "个附件")}", "Secondary", 11));
                var card = Capsule(labels, "Muted", false, 12);
                card.Margin = new Thickness(0);
                card.Padding = new Thickness(10, 5, 22, 5);
                tile.Children.Add(card);
            }
            var chip = ButtonFor("×", () =>
            {
                attachments.Remove(file);
                draftEdits++;
                RenderAttachments();
            });
            Label(chip, $"{L("Remove", "移除")} {file.Name}");
            chip.Margin = new Thickness(0, 0, 2, 0);
            chip.MinHeight = 0;
            chip.Width = chip.Height = 20;
            chip.Padding = new Thickness(0);
            chip.HorizontalAlignment = HorizontalAlignment.Right;
            chip.VerticalAlignment = VerticalAlignment.Top;
            chip.SetResourceReference(Control.BackgroundProperty, bitmap == null ? "Muted" : "Canvas");
            tile.Children.Add(chip);
            Attachments.Children.Add(tile);
        }
        RenderSend();
    }

    private void AttachClick(object sender, RoutedEventArgs args)
    {
        var dialog = new OpenFileDialog { Multiselect = true };
        if (dialog.ShowDialog() == true) _ = AddAttachmentsAsync(dialog.FileNames);
    }

    private void PromptDragOver(object sender, DragEventArgs args)
    {
        if (!args.Data.GetDataPresent(DataFormats.FileDrop)) return;
        args.Effects = DragDropEffects.Copy;
        args.Handled = true;
    }

    private void PromptDrop(object sender, DragEventArgs args)
    {
        if (args.Data.GetData(DataFormats.FileDrop) is not string[] files) return;
        args.Handled = true;
        _ = AddAttachmentsAsync(files);
    }

    private void PasteImage(object sender, DataObjectPastingEventArgs args)
    {
        if (args.SourceDataObject.GetDataPresent(DataFormats.UnicodeText)
            || args.SourceDataObject.GetData(DataFormats.Bitmap) is not BitmapSource image) return;
        args.CancelCommand();
        try
        {
            if (attachments.Count(file => file.MediaType != null) >= 8 || (long)image.PixelWidth * image.PixelHeight > 32_000_000)
                throw new InvalidOperationException(L("The image exceeds the attachment limit.", "图片超过附件限制。"));
            var png = new PngBitmapEncoder();
            png.Frames.Add(BitmapFrame.Create(image));
            using var bytes = new MemoryStream();
            png.Save(bytes);
            if (bytes.Length > 8 * 1024 * 1024)
                throw new InvalidOperationException(L("The image exceeds the attachment limit.", "图片超过附件限制。"));
            attachments.Add(new Attachment("clipboard.png", "image/png", Convert.ToBase64String(bytes.ToArray())));
            draftEdits++;
            RenderAttachments();
        }
        catch (Exception error) { SetAlert(selected, error.Message, false); }
    }

    private async Task AddAttachmentsAsync(string[] paths)
    {
        var revision = draftRevision;
        var problems = new List<string>();
        attachmentReads++;
        RenderSend();
        try
        {
            foreach (var path in paths)
            {
                try
                {
                    var data = await Task.Run(() => AttachmentReader.Read(path));
                    if (draftRevision != revision) return;
                    if (data.MediaType != null && attachments.Count(item => item.MediaType != null) >= 8)
                        throw new InvalidOperationException(L("Up to eight images are allowed.", "最多 8 张图片。"));
                    attachments.Add(data);
                    draftEdits++;
                }
                catch (Exception error) { problems.Add($"{Path.GetFileName(path)}: {error.Message}"); }
            }
        }
        finally
        {
            if (draftRevision == revision)
            {
                attachmentReads--;
                RenderAttachments();
                if (problems.Count != 0) SetAlert(selected, string.Join("\n", problems), false);
            }
        }
    }

    private void FilesClick(object sender, RoutedEventArgs args)
    {
        pickingFiles = true;
        UpdateSidebarTabs();
        _ = ListFilesAsync(filesPath ?? directory);
    }

    private void SessionsClick(object sender, RoutedEventArgs args)
    {
        pickingFiles = false;
        fileTreeRevision++;
        ShowChatPane();
        UpdateSidebarTabs();
    }

    private void CloseNavigationClick(object sender, RoutedEventArgs args)
    {
        drawer = false;
        ApplyNavigation();
    }

    private void SearchSessionsClick(object sender, RoutedEventArgs args)
    {
        if (pickingFiles) SessionsClick(sender, args);
        searchOpen = !searchOpen;
        if (!searchOpen) SessionSearch.Clear();
        UpdateSidebarTabs();
        if (searchOpen) SessionSearch.Focus();
    }

    private void UpdateSidebarTabs()
    {
        if (PanelLabel == null) return;
        var terminal = !pickingFiles && TerminalPane.Visibility == Visibility.Visible;
        var sessions = !terminal && !pickingFiles;
        SessionsButton.SetResourceReference(Control.BackgroundProperty, sessions ? "Selected" : "Sidebar");
        FilesButton.SetResourceReference(Control.BackgroundProperty, pickingFiles ? "Selected" : "Sidebar");
        TerminalButton.SetResourceReference(Control.BackgroundProperty, terminal ? "Selected" : "Sidebar");
        // The nav tab grows its label only while active, like the web UI pill.
        SessionsLabel.Visibility = sessions ? Visibility.Visible : Visibility.Collapsed;
        FilesLabel.Visibility = pickingFiles ? Visibility.Visible : Visibility.Collapsed;
        TerminalLabel.Visibility = terminal ? Visibility.Visible : Visibility.Collapsed;
        PanelLabel.Text = terminal ? L("Terminal", "终端") : pickingFiles ? L("Files", "文件") : L("Recent", "最近");
        SessionSearch.Visibility = searchOpen && sessions ? Visibility.Visible : Visibility.Collapsed;
        RefreshSidebar();
    }

    private Task ListFilesAsync(string path) => WithClientAsync(async (api, cancel) =>
    {
        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancel);
        var revision = ++fileTreeRevision;
        filesError = null;
        filesListing = null;
        RefreshSidebar();
        try
        {
            var result = await api.GetAsync($"/fs/list?path={E(path)}", cancel);
            if (cancel.IsCancellationRequested || !pickingFiles || revision != fileTreeRevision) return;
            filesPath = result.Value<string>("path") ?? path;
            filesListing = result;
        }
        catch (Exception) when (cancel.IsCancellationRequested) { return; }
        catch (Exception error)
        {
            if (revision != fileTreeRevision) return;
            filesError = error.Message;
        }
        RefreshSidebar();
    });

    private void EnterDirectory(string path)
    {
        openDirs.Clear();
        _ = ListFilesAsync(path);
    }

    private void ToggleDir(string path)
    {
        if (openDirs.Remove(path))
        {
            RefreshSidebar();
            return;
        }
        var request = (Revision: fileTreeRevision, Path: path);
        _ = WithClientAsync(async (api, cancel) =>
        {
            if (!pendingDirectoryExpansions.Add(request)) return;
            try
            {
                var result = await api.GetAsync($"/fs/list?path={E(path)}", cancel);
                if (cancel.IsCancellationRequested || !pickingFiles || request.Revision != fileTreeRevision) return;
                openDirs[path] = result;
                RefreshSidebar();
            }
            finally { pendingDirectoryExpansions.Remove(request); }
        });
    }

    private static readonly HashSet<string> CodeExtensions = new(StringComparer.Ordinal)
    {
        "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "json", "css", "py", "rs", "go", "sh",
    };

    private static FrameworkElement FileIcon(string name)
    {
        var code = CodeExtensions.Contains(Path.GetExtension(name).TrimStart('.').ToLowerInvariant());
        // FileCode / FileText outlines, matching the browser's icon set.
        var geometry = code
            ? "M14,2 H6 A2,2 0 0 0 4,4 V20 A2,2 0 0 0 6,22 H18 A2,2 0 0 0 20,20 V8 Z M14,2 V8 H20 M10,12 L8,14 L10,16 M14,12 L16,14 L14,16"
            : "M14,2 H6 A2,2 0 0 0 4,4 V20 A2,2 0 0 0 6,22 H18 A2,2 0 0 0 20,20 V8 Z M14,2 V8 H20 M16,13 H8 M16,17 H8";
        var icon = new System.Windows.Shapes.Path
        {
            Width = 14, Height = 14, Stretch = Stretch.Uniform, StrokeThickness = 1.4,
            Data = Geometry.Parse(geometry),
        };
        icon.SetResourceReference(System.Windows.Shapes.Shape.StrokeProperty, "Secondary");
        return icon;
    }

    private static FrameworkElement FolderIcon()
    {
        var icon = new System.Windows.Shapes.Path
        {
            Width = 14, Height = 14, Stretch = Stretch.Uniform, StrokeThickness = 1.4,
            Data = Geometry.Parse("M2,6 A2,2 0 0 1 4,4 L9,4 L11,7 L20,7 A2,2 0 0 1 22,9 L22,18 A2,2 0 0 1 20,20 L4,20 A2,2 0 0 1 2,18 Z"),
        };
        icon.SetResourceReference(System.Windows.Shapes.Shape.StrokeProperty, "Secondary");
        return icon;
    }

    private void RenderFileTree()
    {
        var root = new StackPanel();
        var location = Text(filesPath ?? directory, "Secondary", 12);
        location.TextTrimming = TextTrimming.CharacterEllipsis;
        location.TextWrapping = TextWrapping.NoWrap;
        location.VerticalAlignment = VerticalAlignment.Center;
        location.ToolTip = filesPath ?? directory;
        var top = new DockPanel { Margin = new Thickness(0, 0, 0, 4) };
        var workspaceRoot = directory.TrimEnd('/', '\\');
        if (filesListing != null && filesPath != null
            && !string.Equals(workspaceRoot, filesPath.TrimEnd('/', '\\'), StringComparison.OrdinalIgnoreCase)
            && Path.GetDirectoryName(filesPath) is string parent
            && (string.Equals(workspaceRoot, parent.TrimEnd('/', '\\'), StringComparison.OrdinalIgnoreCase)
                || Workspace.RelativePath(directory, parent) != null))
        {
            var up = ButtonFor("←", () => EnterDirectory(parent));
            up.MinHeight = 28;
            up.Padding = new Thickness(4, 0, 4, 0);
            Label(up, L("Parent directory", "上一级"));
            DockPanel.SetDock(up, Dock.Left);
            top.Children.Add(up);
        }
        top.Children.Add(location);
        root.Children.Add(top);

        if (filesError != null) root.Children.Add(Text(filesError, "Danger", 12));
        else if (filesListing == null) root.Children.Add(Text(L("Loading…", "加载中…"), "Secondary", 12));
        else
        {
            var basePath = filesListing.Value<string>("path") ?? filesPath ?? directory;
            foreach (var folder in (filesListing["dirs"] as JArray ?? new JArray()).Values<string>().OfType<string>())
                AddDirectoryRow(root, Path.Combine(basePath, folder), folder);
            foreach (var file in (filesListing["files"] as JArray ?? new JArray()).Values<string>().OfType<string>())
                root.Children.Add(FileRow(Path.Combine(basePath, file), file, 0));
        }
        History.Items.Add(new ListBoxItem { Content = root, Focusable = false });
    }

    private void AddDirectoryRow(Panel parent, string path, string name)
    {
        var open = openDirs.TryGetValue(path, out var content);
        var row = new DockPanel { MinHeight = 34 };
        var icon = FolderIcon();
        DockPanel.SetDock(icon, Dock.Left);
        icon.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(icon);
        var chevron = Text(open ? "⌄" : "›", "Secondary", 12);
        DockPanel.SetDock(chevron, Dock.Right);
        chevron.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(chevron);
        var label = Text(name, "Ink", 13);
        label.Margin = new Thickness(8, 0, 4, 0);
        label.VerticalAlignment = VerticalAlignment.Center;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        label.TextWrapping = TextWrapping.NoWrap;
        row.Children.Add(label);
        var button = ButtonFor("", () => ToggleDir(path));
        button.Content = row;
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Padding = new Thickness(11, 0, 6, 0);
        button.MinHeight = 34;
        button.ToolTip = path;
        parent.Children.Add(button);
        if (!open || content == null) return;

        // Inline expansion: subdirectories are entered, files are opened.
        var nested = new StackPanel();
        var basePath = content.Value<string>("path") ?? path;
        foreach (var child in (content["dirs"] as JArray ?? new JArray()).Values<string>().OfType<string>())
        {
            var childPath = Path.Combine(basePath, child);
            var entry = ButtonFor(child, () => EnterDirectory(childPath));
            entry.HorizontalContentAlignment = HorizontalAlignment.Left;
            entry.MinHeight = 30;
            entry.ToolTip = childPath;
            nested.Children.Add(entry);
        }
        foreach (var file in (content["files"] as JArray ?? new JArray()).Values<string>().OfType<string>())
            nested.Children.Add(FileRow(Path.Combine(basePath, file), file, 0));
        if (nested.Children.Count == 0)
            nested.Children.Add(Text(L("Empty directory", "空目录"), "Secondary", 11));
        var indented = new Border
        {
            Child = nested,
            Margin = new Thickness(18, 0, 0, 0),
            Padding = new Thickness(4, 0, 0, 0),
            BorderThickness = new Thickness(1, 0, 0, 0),
        };
        indented.SetResourceReference(Border.BorderBrushProperty, "HairlineSoft");
        parent.Children.Add(indented);
    }

    private Button FileRow(string path, string name, int indent)
    {
        var row = new DockPanel { MinHeight = 34 };
        var icon = FileIcon(name);
        DockPanel.SetDock(icon, Dock.Left);
        icon.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(icon);
        var label = Text(name, path == selectedFile ? "Ink" : "Secondary", 12);
        label.Margin = new Thickness(8, 0, 0, 0);
        label.VerticalAlignment = VerticalAlignment.Center;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        label.TextWrapping = TextWrapping.NoWrap;
        row.Children.Add(label);
        var button = ButtonFor("", () => _ = ReadFileAsync(path));
        button.Content = row;
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Padding = new Thickness(11 + indent, 0, 6, 0);
        button.MinHeight = 34;
        button.ToolTip = path;
        if (path == selectedFile) button.SetResourceReference(Control.BackgroundProperty, "Selected");
        return button;
    }
}
