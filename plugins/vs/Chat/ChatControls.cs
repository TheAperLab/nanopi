using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media.Imaging;
using Microsoft.VisualStudio.Shell;
using Microsoft.Win32;
using Nanopi.VisualStudio.Editor;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private string? filesPath;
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

    private void RefreshSidebar()
    {
        if (pickingFiles) return;
        updatingHistory = true;
        try
        {
            History.Items.Clear();
            var known = new HashSet<string>();
            var filter = SessionSearch.Text.Trim();
            string? lastDay = null;
            foreach (var row in Children(sessions).OrderByDescending(row => row.Value<long>("updated_at")))
            {
                var id = row.Value<string>("id") ?? "";
                var name = row.Value<string>("name") ?? L("New chat", "新建会话");
                if (!known.Add(id) || name.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                var date = DateTimeOffset.FromUnixTimeMilliseconds(row.Value<long>("updated_at")).LocalDateTime.Date;
                var days = (DateTime.Today - date).TotalDays;
                var group = days <= 0 ? L("Today", "今天") : days == 1 ? L("Yesterday", "昨天")
                    : days < 7 ? L("Last 7 days", "最近 7 天") : L("Older", "更早");
                if (group != lastDay)
                {
                    lastDay = group;
                    var heading = Text(group, "Secondary", 11);
                    heading.Margin = new Thickness(10, 10, 0, 4);
                    History.Items.Add(new ListBoxItem { Content = heading, IsEnabled = false, Padding = new Thickness(0) });
                }
                AddSessionRow(row, filter);
            }
            foreach (var chat in conversations.Values)
            {
                if (chat.Project != project || chat.Messages.Count == 0 && chat.RejectedDrafts.Count == 0 || !known.Add(chat.Id)) continue;
                var name = chat.Name;
                if (name.Length == 0)
                    name = chat.Messages.FirstOrDefault(item => item.Role == "user")?.Blocks.FirstOrDefault()?.Text.ToString()
                        ?? chat.RejectedDrafts.FirstOrDefault()?.Text ?? "";
                if (name.Length > 100) name = name.Substring(0, 100);
                AddSessionRow(new JObject
                {
                    ["id"] = chat.Id,
                    ["name"] = name,
                    ["working_dir"] = chat.Directory,
                    ["project_hash"] = chat.Project,
                    ["draft"] = !chat.Persisted,
                }, filter);
            }
        }
        finally { updatingHistory = false; }
    }

    private void AddSessionRow(JObject row, string filter)
    {
        var title = row.Value<string>("name");
        if (string.IsNullOrWhiteSpace(title)) title = L("New chat", "新建会话");
        if (title!.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) return;
        var id = row.Value<string>("id")!;
        var label = Text((runningIds.Contains(id) ? "●  " : "") + title);
        label.TextWrapping = TextWrapping.NoWrap;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        var item = new ListBoxItem { Content = label, Tag = row, ToolTip = title };
        if (!row.Value<bool>("draft"))
        {
            var context = new ContextMenu();
            var rename = new MenuItem { Header = L("Rename", "重命名") };
            var delete = new MenuItem { Header = L("Delete", "删除") };
            rename.Click += (_, _) => _ = WithClientAsync(async (api, cancel) =>
            {
                var name = AskText(L("Rename session", "重命名会话"), title);
                if (string.IsNullOrWhiteSpace(name)) return;
                var target = row.Value<string>("project_hash") ?? project;
                await api.RequestAsync(new HttpMethod("PATCH"), $"/projects/{E(target)}/sessions/{E(id)}/rename", new { name }, cancel);
                if (conversations.TryGetValue(id, out var chat)) chat.Name = name!;
                await RefreshSessionsAsync(api, cancel);
                RenderConversation();
            });
            delete.Click += (_, _) => _ = WithClientAsync(async (api, cancel) =>
            {
                if (MessageBox.Show(L("Delete this session?", "删除此会话？"), "NanoPi", MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
                var target = row.Value<string>("project_hash") ?? project;
                await api.RequestAsync(HttpMethod.Delete, $"/projects/{E(target)}/sessions/{E(id)}", null, cancel);
                conversations.Remove(id);
                if (selected?.Id == id) NewChatClick(delete, new RoutedEventArgs());
                await RefreshSessionsAsync(api, cancel);
            });
            context.Items.Add(rename);
            context.Items.Add(delete);
            item.ContextMenu = context;
        }
        History.Items.Add(item);
        if (id == selected?.Id) History.SelectedItem = item;
    }

    private void ResetDraft()
    {
        draftRevision++;
        attachmentReads = 0;
        Prompt.Clear();
        attachments.Clear();
        RenderAttachments();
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
                image.Background = new System.Windows.Media.ImageBrush(bitmap) { Stretch = System.Windows.Media.Stretch.UniformToFill };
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
        if (pickingFiles && History.Items.OfType<ListBoxItem>().Any(item => item.Content is TreeView)) return;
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
        RefreshSidebar();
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
        var terminal = TerminalPane.Visibility == Visibility.Visible;
        SessionsButton.SetResourceReference(Control.BackgroundProperty, !terminal && !pickingFiles ? "Selected" : "Sidebar");
        FilesButton.SetResourceReference(Control.BackgroundProperty, !terminal && pickingFiles ? "Selected" : "Sidebar");
        TerminalButton.SetResourceReference(Control.BackgroundProperty, terminal ? "Selected" : "Sidebar");
        SessionSearch.Visibility = searchOpen && !pickingFiles ? Visibility.Visible : Visibility.Collapsed;
    }

    private Task ListFilesAsync(string path) => WithClientAsync(async (api, cancel) =>
    {
        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancel);
        var revision = ++fileTreeRevision;
        var result = await api.GetAsync($"/fs/list?path={E(path)}", cancel);
        if (cancel.IsCancellationRequested || !pickingFiles || revision != fileTreeRevision) return;
        filesPath = result.Value<string>("path") ?? path;
        History.Items.Clear();
        if (Path.GetDirectoryName(filesPath) is string parent && workspace.Root is string root
            && (root.Equals(parent, StringComparison.OrdinalIgnoreCase) || Workspace.RelativePath(root, parent) != null))
            History.Items.Add(new ListBoxItem { Content = AsyncButton("←  ..", () => ListFilesAsync(parent)) });
        var tree = new TreeView { Background = System.Windows.Media.Brushes.Transparent, BorderThickness = new Thickness(0) };
        AddTreeChildren(tree, result, path, api, cancel);
        History.Items.Add(new ListBoxItem { Content = tree, Padding = new Thickness(0), Focusable = false });
    });

    private void AddTreeChildren(ItemsControl parent, JToken result, string root, NanopiClient api, System.Threading.CancellationToken cancel)
    {
        foreach (var folder in (result["dirs"] as JArray ?? new JArray()).Values<string>().OfType<string>())
        {
            var path = Path.Combine(root, folder);
            var node = new TreeViewItem { Header = Text(folder, "Ink", 12), ToolTip = path };
            var loading = Text(L("Loading…", "加载中…"), "Secondary", 11);
            node.Items.Add(loading);
            var busy = false;
            async Task ExpandAsync(RoutedEventArgs args)
            {
                if (args.OriginalSource != node || busy || !node.Items.Contains(loading)) return;
                busy = true;
                try
                {
                    var children = await api.GetAsync($"/fs/list?path={E(path)}", cancel);
                    if (cancel.IsCancellationRequested || !pickingFiles) return;
                    node.Items.Clear();
                    AddTreeChildren(node, children, path, api, cancel);
                }
                catch (Exception) when (cancel.IsCancellationRequested) { }
                catch (Exception error) { loading.Text = error.Message; }
                finally { busy = false; }
            }
            node.Expanded += (sender, args) => _ = ExpandAsync(args);
            parent.Items.Add(node);
        }

        foreach (var file in (result["files"] as JArray ?? new JArray()).Values<string>().OfType<string>())
        {
            var path = Path.Combine(root, file);
            var entry = new TreeViewItem { Header = Text(file, "Ink", 12), ToolTip = path, Cursor = Cursors.Hand };
            entry.PreviewMouseLeftButtonUp += (sender, args) => { args.Handled = true; _ = ReadFileAsync(path); };
            entry.PreviewKeyDown += (sender, args) => { if (args.Key == Key.Enter) { args.Handled = true; _ = ReadFileAsync(path); } };
            parent.Items.Add(entry);
        }
    }
}
