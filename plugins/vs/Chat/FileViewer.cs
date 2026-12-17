using System;
using System.IO;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private string? selectedFile;
    private JObject? openedFile;
    private string? savedFileText;
    private int fileSelection;
    private bool savingFile;

    private Task ReadFileAsync(string path) => WithClientAsync(async (api, cancel) =>
    {
        var revision = ++fileSelection;
        selectedFile = path;
        openedFile = null;
        savedFileText = null;
        savingFile = false;
        FileText.IsReadOnly = false;
        CloseTerminal();
        UpdateSidebarTabs();
        FileTitle.Text = path;
        FileTitle.ToolTip = path;
        FileDetails.Text = "";
        FilePreview.Content = Text(L("Loading…", "加载中…"), "Secondary");
        FileText.Visibility = Visibility.Collapsed;
        FilePreviewScroll.Visibility = Visibility.Visible;
        FilePane.Visibility = Visibility.Visible;
        ComposerDock.Visibility = Visibility.Collapsed;
        drawer = false;
        ApplyNavigation();
        UpdateHeader();
        UpdateFileToolbar();
        try
        {
            var file = (JObject)await api.GetAsync($"/fs/read?path={E(path)}", cancel);
            if (cancel.IsCancellationRequested || revision != fileSelection) return;
            openedFile = file;
            RenderFile();
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (revision == fileSelection) FilePreview.Content = Capsule(Text(error.Message, "Danger"), "Muted");
        }
    });

    private void RenderFile()
    {
        if (openedFile == null || selectedFile == null) return;
        var size = openedFile.Value<long>("size");
        var ext = Path.GetExtension(selectedFile).ToLowerInvariant();
        var markdown = ext is ".md" or ".markdown";
        var tooLarge = openedFile.Value<bool>("truncated");
        if (tooLarge || openedFile.Value<bool>("binary"))
        {
            var message = tooLarge ? L("File too large to preview", "文件过大，无法预览") : L("Cannot preview a binary file", "二进制文件，无法预览");
            FilePreview.Content = Capsule(Text($"{message} ({size} B)", "Secondary"));
            FilePreviewScroll.Visibility = Visibility.Visible;
            FileText.Visibility = Visibility.Collapsed;
            FileDetails.Text = "";
        }
        else
        {
            savedFileText = openedFile.Value<string>("content") ?? "";
            FileDetails.Text = $"{size} B  ·  {(markdown ? "markdown" : ext.TrimStart('.').Length > 0 ? ext.TrimStart('.') : "text")}";
            if (markdown)
            {
                var body = new StackPanel { MaxWidth = 900 };
                body.Children.Add(MarkdownView.Create(savedFileText, true, dark));
                body.Children.Add(ButtonFor(L("Edit", "编辑"), EditCurrentFile, true));
                FilePreview.Content = body;
                FilePreviewScroll.Visibility = Visibility.Visible;
                FileText.Visibility = Visibility.Collapsed;
            }
            else EditCurrentFile();
        }
        UpdateFileToolbar();
    }

    private void EditCurrentFile()
    {
        if (savedFileText == null) return;
        FileText.Text = savedFileText;
        FileText.ScrollToHome();
        FilePreviewScroll.Visibility = Visibility.Collapsed;
        FileText.Visibility = Visibility.Visible;
        UpdateFileToolbar();
    }

    private void FileDraftChanged(object sender, TextChangedEventArgs args) => UpdateFileToolbar();

    private void UpdateFileToolbar()
    {
        if (SaveFile == null || FileText == null) return;
        var changed = savedFileText != null && FileText.Visibility == Visibility.Visible && FileText.Text != savedFileText;
        SaveFile.IsEnabled = changed && !savingFile;
        SaveFile.Visibility = changed ? Visibility.Visible : Visibility.Collapsed;
        SaveFile.Content = savingFile ? L("Saving…", "保存中…") : L("Save", "保存");
        BackToChat.Visibility = narrow ? Visibility.Collapsed : Visibility.Visible;
        FileTitle.Visibility = narrow ? Visibility.Collapsed : Visibility.Visible;
        FileToolbar.Visibility = narrow && !changed ? Visibility.Collapsed : Visibility.Visible;
    }

    private async void SaveFileClick(object sender, RoutedEventArgs args) => await WithClientAsync(async (api, cancel) =>
    {
        if (savingFile || selectedFile == null || openedFile == null || savedFileText == null || FileText.Text == savedFileText) return;
        var revision = fileSelection;
        var draft = FileText.Text;
        savingFile = true;
        FileText.IsReadOnly = true;
        UpdateFileToolbar();
        try
        {
            var result = await api.PostAsync("/fs/write", new { path = selectedFile, content = draft }, cancel);
            cancel.ThrowIfCancellationRequested();
            if (revision != fileSelection) return;
            openedFile["content"] = draft;
            openedFile["size"] = result.Value<long>("size");
            RenderFile();
        }
        catch (Exception error) when (!cancel.IsCancellationRequested)
        {
            if (revision == fileSelection) FileDetails.Text = error.Message;
        }
        finally
        {
            if (revision == fileSelection)
            {
                savingFile = false;
                FileText.IsReadOnly = false;
                UpdateFileToolbar();
            }
        }
    });

    private void ShowChatPane()
    {
        fileSelection++;
        selectedFile = null;
        openedFile = null;
        savedFileText = null;
        FileText.IsReadOnly = false;
        FilePreview.Content = null;
        FilePane.Visibility = Visibility.Collapsed;
        CloseTerminal();
        UpdateSidebarTabs();
        ComposerDock.Visibility = Visibility.Visible;
        UpdateHeader();
    }

    private void BackToChatClick(object sender, RoutedEventArgs args) => ShowChatPane();

    private bool HasAuxiliaryPane => FilePane.Visibility == Visibility.Visible || TerminalPane.Visibility == Visibility.Visible;

    private void QuickHeaderClick(object sender, RoutedEventArgs args)
    {
        if (HasAuxiliaryPane)
        {
            drawer = true;
            ApplyNavigation();
        }
        else NewChatClick(sender, args);
    }

    private void UpdateHeader()
    {
        var auxiliary = HasAuxiliaryPane;
        Header.Text = TerminalPane.Visibility == Visibility.Visible ? L("Terminal", "终端")
            : FilePane.Visibility == Visibility.Visible ? Path.GetFileName(selectedFile ?? "")
            : string.IsNullOrWhiteSpace(selected?.Name) ? L("New chat", "新建会话") : selected!.Name;
        MenuButton.Content = auxiliary ? "←" : "☰";
        QuickChat.Content = auxiliary ? "☰" : "+";
        Label(MenuButton, auxiliary ? L("Back to chat", "返回对话") : L("Open navigation", "打开导航"));
        Label(QuickChat, auxiliary ? L("Open navigation", "打开导航") : L("New chat", "新建会话"));
    }
}
