using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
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
    private string? fileVersion;
    private readonly Dictionary<string, (string Text, string? Version)> fileDrafts = new(StringComparer.OrdinalIgnoreCase);
    private int fileSelection;
    private bool savingFile;

    private Task ReadFileAsync(string path) => WithClientAsync(async (api, cancel) =>
    {
        RememberFileDraft();
        var revision = ++fileSelection;
        selectedFile = path;
        openedFile = null;
        savedFileText = null;
        fileVersion = null;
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
            fileVersion = file.Value<string>("version");
            RenderFile();
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (revision == fileSelection) FilePreview.Content = Capsule(Text(error.Message, "Danger"), "Muted");
        }
    });

    private static string LanguageOf(string path)
    {
        var ext = Path.GetExtension(path).TrimStart('.').ToLowerInvariant();
        return ext switch
        {
            "ts" => "typescript",
            "js" or "jsx" or "mjs" or "cjs" => "javascript",
            "md" or "markdown" => "markdown",
            "py" => "python",
            "rs" => "rust",
            "go" => "go",
            "sh" => "bash",
            "yml" => "yaml",
            "json" or "css" or "html" or "tsx" or "yaml" or "sql" => ext,
            _ => "text",
        };
    }

    private void RenderFile()
    {
        if (openedFile == null || selectedFile == null) return;
        var size = openedFile.Value<long>("size");
        var ext = Path.GetExtension(selectedFile).ToLowerInvariant();
        var markdown = ext is ".md" or ".markdown";
        var tooLarge = openedFile.Value<bool>("truncated");
        if (tooLarge || openedFile.Value<bool>("binary"))
        {
            var message = tooLarge ? L("File too large to preview", "文件过大，无法预览")
                : openedFile.Value<bool>("unsupported_encoding") ? L("Only UTF-8 files can be edited here.", "此处仅支持编辑 UTF-8 文件。")
                : L("Cannot preview a binary file", "二进制文件，无法预览");
            var details = new StackPanel();
            details.Children.Add(Text($"{message} ({size} B)", "Secondary"));
            if (fileDrafts.TryGetValue(selectedFile, out var draft))
            {
                details.Children.Add(ButtonFor(L("Open draft", "打开草稿"), () => OpenDraft(draft.Text,
                    L("Saved draft", "已保留的草稿")), true));
            }
            FilePreview.Content = Capsule(details);
            FilePreviewScroll.Visibility = Visibility.Visible;
            FileText.Visibility = Visibility.Collapsed;
            FileDetails.Text = "";
        }
        else
        {
            savedFileText = openedFile.Value<string>("content") ?? "";
            FileDetails.Text = $"{size} B  ·  {LanguageOf(selectedFile)}";
            if (fileDrafts.TryGetValue(selectedFile, out var draft) && draft.Text != savedFileText)
            {
                fileVersion = draft.Version;
                EditCurrentFile(draft.Text);
            }
            else if (markdown)
            {
                var body = new StackPanel { MaxWidth = 900 };
                body.Children.Add(MarkdownView.Create(savedFileText, true, dark));
                body.Children.Add(ButtonFor(L("Edit", "编辑"), () => EditCurrentFile(savedFileText ?? ""), true));
                FilePreview.Content = body;
                FilePreviewScroll.Visibility = Visibility.Visible;
                FileText.Visibility = Visibility.Collapsed;
            }
            else EditCurrentFile(savedFileText);
        }
        UpdateFileToolbar();
    }

    private void EditCurrentFile(string text)
    {
        FileText.Text = text;
        FileText.ScrollToHome();
        FilePreviewScroll.Visibility = Visibility.Collapsed;
        FileText.Visibility = Visibility.Visible;
        UpdateFileToolbar();
    }

    private void RememberFileDraft()
    {
        if (selectedFile == null || savedFileText == null || FileText.Visibility != Visibility.Visible) return;
        if (FileText.Text == savedFileText) fileDrafts.Remove(selectedFile);
        else fileDrafts[selectedFile] = (FileText.Text, fileVersion);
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

    private void SaveFileClick(object sender, RoutedEventArgs args) => _ = WithClientAsync(async (api, cancel) =>
    {
        if (savingFile || selectedFile == null || openedFile == null || savedFileText == null || FileText.Text == savedFileText) return;
        var path = selectedFile;
        var revision = fileSelection;
        var draft = FileText.Text;
        var version = fileVersion;
        if (version == null)
        {
            FileDetails.Text = L("Update NanoPi to save this file safely.", "请更新 NanoPi 后再保存此文件。");
            return;
        }
        fileDrafts[path] = (draft, version);
        savingFile = true;
        FileText.IsReadOnly = true;
        UpdateFileToolbar();
        try
        {
            var result = await api.PostAsync("/fs/write", new { path, content = draft, expected_version = version }, cancel);
            cancel.ThrowIfCancellationRequested();
            if (fileDrafts.TryGetValue(path, out var stored) && stored == (draft, version)) fileDrafts.Remove(path);
            if (revision != fileSelection) return;
            fileVersion = result.Value<string>("version");
            openedFile["content"] = draft;
            openedFile["size"] = result.Value<long>("size");
            openedFile["truncated"] = result.Value<bool>("truncated");
            RenderFile();
        }
        catch (NanopiApiException error) when (error.Status == HttpStatusCode.Conflict && !cancel.IsCancellationRequested)
        {
            if (revision == fileSelection)
            {
                OpenDraft(draft, L("Draft for changed file", "文件已更改，保留草稿"));
                FileText.Text = savedFileText ?? "";
                await ReadFileAsync(path);
                if (selectedFile == path) FileDetails.Text = error.Message;
            }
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
        RememberFileDraft();
        fileSelection++;
        selectedFile = null;
        openedFile = null;
        savedFileText = null;
        FileText.IsReadOnly = false;
        FilePreview.Content = null;
        FilePane.Visibility = Visibility.Collapsed;
        TerminalPane.Visibility = Visibility.Collapsed;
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
