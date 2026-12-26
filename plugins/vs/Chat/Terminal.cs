using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Shapes;
using Microsoft.VisualStudio.Shell;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private const int TerminalLimit = 40;
    private const int TerminalOutputLimit = 200_000;
    private ClientWebSocket? terminalSocket;
    private CancellationTokenSource? terminalLifetime;
    private TerminalEntry? terminalRunning;
    private TerminalEntry? lastTerminalEntry;
    private readonly List<string> terminalHistory = new();
    private int terminalCursor;
    private string terminalDraft = "";
    private string terminalWorkspace = "";
    private string terminalDirectory = "";

    private void TerminalClick(object sender, RoutedEventArgs args)
    {
        pickingFiles = false;
        fileTreeRevision++;
        if (TerminalPane.Visibility != Visibility.Visible)
        {
            var cwd = selected?.Directory ?? directory;
            if (terminalWorkspace != cwd)
            {
                CloseTerminal();
                lastTerminalEntry = null;
                terminalWorkspace = cwd;
                terminalDirectory = cwd;
            }
            RememberFileDraft();
            FilePane.Visibility = Visibility.Collapsed;
            TerminalPane.Visibility = Visibility.Visible;
            ComposerDock.Visibility = Visibility.Collapsed;
            TerminalDirectory.Text = terminalDirectory;
            TerminalEmpty.Text = L("Commands run locally and stay out of the conversation.", "命令只在本机执行，不进入对话上下文。");
            SetTerminalStatus(terminalSocket?.State == WebSocketState.Open,
                TerminalError.Visibility == Visibility.Visible ? TerminalError.Text : null);
        }

        drawer = false;
        ApplyNavigation();
        UpdateHeader();
        UpdateSidebarTabs();
        TerminalCommand.Focus();
    }

    private void CloseTerminal()
    {
        terminalLifetime?.Cancel();
        terminalLifetime?.Dispose();
        terminalLifetime = null;
        terminalSocket?.Dispose();
        terminalSocket = null;
        terminalRunning = null;
        terminalHistory.Clear();
        terminalCursor = 0;
        terminalDraft = "";
        TerminalEntries.Children.Clear();
        TerminalError.Visibility = Visibility.Collapsed;
        TerminalCommand.Clear();
        TerminalEmpty.Visibility = Visibility.Visible;
        TerminalPane.Visibility = Visibility.Collapsed;
    }

    private void ClearTerminalClick(object sender, RoutedEventArgs args)
    {
        TerminalEntries.Children.Clear();
        TerminalEmpty.Visibility = Visibility.Visible;
    }

    private void TerminalCommandChanged(object sender, TextChangedEventArgs args)
    {
        if (TerminalPlaceholder != null)
            TerminalPlaceholder.Visibility = TerminalCommand.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void TerminalCommandKeyDown(object sender, KeyEventArgs args) => _ = TerminalCommandKeyDownAsync(args);

    private async Task TerminalCommandKeyDownAsync(KeyEventArgs args)
    {
        switch (args.Key)
        {
            case Key.Up when terminalHistory.Count > 0:
            case Key.Down when terminalHistory.Count > 0:
                args.Handled = true;
                if (terminalCursor == terminalHistory.Count) terminalDraft = TerminalCommand.Text;
                terminalCursor = Math.Max(0, Math.Min(terminalHistory.Count, terminalCursor + (args.Key == Key.Up ? -1 : 1)));
                TerminalCommand.Text = terminalCursor == terminalHistory.Count ? terminalDraft : terminalHistory[terminalCursor];
                TerminalCommand.CaretIndex = TerminalCommand.Text.Length;
                break;
            case Key.Enter:
                args.Handled = true;
                var command = TerminalCommand.Text.Trim();
                if (command.Length > 0 && terminalRunning == null) await RunTerminalAsync(command);
                break;
            case Key.Escape when terminalRunning is TerminalEntry entry:
                args.Handled = true;
                if (!entry.CancelRequested)
                {
                    entry.CancelRequested = true;
                    if (entry.Sent && terminalSocket?.State == WebSocketState.Open && terminalLifetime != null)
                    {
                        try { await SendTerminalAsync(terminalSocket, new { type = "cancel" }, terminalLifetime.Token); }
                        catch (Exception error) { if (terminalLifetime != null) SetTerminalStatus(false, error.Message); }
                    }
                }
                break;
        }
    }

    private async Task RunTerminalAsync(string command)
    {
        if (client is not NanopiClient api)
        {
            SetTerminalStatus(false, L("Connect to NanoPi first.", "请先连接 NanoPi。"));
            return;
        }

        terminalHistory.Add(command);
        if (terminalHistory.Count > 50) terminalHistory.RemoveAt(0);
        terminalCursor = terminalHistory.Count;
        terminalDraft = "";
        TerminalCommand.Clear();
        TerminalEmpty.Visibility = Visibility.Collapsed;
        var entry = new TerminalEntry(command, L("Running…", "运行中…")) { Cwd = terminalDirectory };
        terminalRunning = entry;
        lastTerminalEntry = entry;
        TerminalEntries.Children.Add(entry.View);
        if (TerminalEntries.Children.Count > TerminalLimit) TerminalEntries.Children.RemoveAt(0);
        TerminalScroll.ScrollToEnd();

        terminalLifetime ??= CancellationTokenSource.CreateLinkedTokenSource(Token);
        var cancel = terminalLifetime.Token;
        try
        {
            if (terminalSocket?.State != WebSocketState.Open)
            {
                terminalSocket?.Dispose();
                var socket = await api.OpenTerminalAsync(cancel);
                if (cancel.IsCancellationRequested)
                {
                    socket.Dispose();
                    return;
                }

                terminalSocket = socket;
                var requestedDirectory = terminalDirectory;
                await SendTerminalAsync(socket, new { session = selected?.Id ?? "", cwd = requestedDirectory }, cancel);
                using var handshake = CancellationTokenSource.CreateLinkedTokenSource(cancel);
                handshake.CancelAfter(TimeSpan.FromSeconds(15));
                string? confirmation;
                try
                {
                    confirmation = await ReceiveTerminalMessageAsync(socket, new byte[8192], handshake.Token);
                }
                catch (OperationCanceledException) when (!cancel.IsCancellationRequested && handshake.IsCancellationRequested)
                {
                    throw new IOException(L("Terminal connection timed out.", "终端连接超时。"));
                }
                var reply = confirmation == null ? null : JObject.Parse(confirmation);
                if (reply?.Value<string>("type") == "error")
                    throw new IOException(reply.Value<string>("error") ?? L("Terminal connection failed.", "终端连接失败。"));
                if (reply == null || reply.Value<string>("type") != "start" || string.IsNullOrWhiteSpace(reply.Value<string>("cwd")) ||
                    (requestedDirectory.Length > 0 && reply.Value<string>("requested_cwd") != requestedDirectory))
                    throw new IOException(L("The terminal did not confirm the selected working directory.", "终端未确认所选工作目录。"));
                ReadTerminalFrame(reply);
                _ = ReadTerminalAsync(socket, cancel);
            }

            if (terminalRunning != entry) return;
            if (entry.CancelRequested)
            {
                terminalRunning = null;
                entry.SetStatus(L("Cancelled", "已取消"), failed: false);
                return;
            }
            var activeSocket = terminalSocket ?? throw new IOException("The NanoPi terminal disconnected before the command was sent.");
            await SendTerminalAsync(activeSocket, new { type = "exec", command, id = entry.Id }, cancel);
            entry.Sent = true;
            if (entry.CancelRequested && terminalRunning == entry)
                await SendTerminalAsync(activeSocket, new { type = "cancel" }, cancel);
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (terminalRunning == entry) terminalRunning = null;
            entry.SetStatus(error.Message, failed: true);
            terminalSocket?.Dispose();
            terminalSocket = null;
            SetTerminalStatus(false, error.Message);
        }
    }

    private static Task SendTerminalAsync(ClientWebSocket socket, object frame, CancellationToken cancel)
    {
        var bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(frame));
        return socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, endOfMessage: true, cancel);
    }

    private static async Task<string?> ReceiveTerminalMessageAsync(ClientWebSocket socket, byte[] buffer, CancellationToken cancel)
    {
        using var message = new MemoryStream();
        while (socket.State == WebSocketState.Open)
        {
            var result = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), cancel);
            cancel.ThrowIfCancellationRequested();
            if (result.MessageType == WebSocketMessageType.Close) return null;
            if (result.MessageType != WebSocketMessageType.Text)
                throw new IOException("NanoPi sent a non-text terminal frame.");
            await message.WriteAsync(buffer, 0, result.Count, cancel);
            // A 200,000-character result can expand in UTF-8 and JSON.
            if (message.Length > 1_250_000) throw new IOException("NanoPi sent an oversized terminal frame.");
            if (result.EndOfMessage) return Encoding.UTF8.GetString(message.GetBuffer(), 0, (int)message.Length);
        }
        return null;
    }

    private async Task ReadTerminalAsync(ClientWebSocket socket, CancellationToken cancel)
    {
        string? fault = null;
        try
        {
            var buffer = new byte[8192];
            while (socket.State == WebSocketState.Open)
            {
                var text = await ReceiveTerminalMessageAsync(socket, buffer, cancel);
                if (text == null) break;
                foreach (var line in text.Split('\n'))
                {
                    if (!string.IsNullOrWhiteSpace(line)) ReadTerminalFrame(JObject.Parse(line));
                }
            }
        }
        catch (Exception) when (cancel.IsCancellationRequested) { }
        catch (Exception error) { fault = error.Message; }
        finally
        {
            if (!cancel.IsCancellationRequested && ReferenceEquals(terminalSocket, socket))
            {
                terminalSocket = null;
                if (terminalRunning is TerminalEntry entry)
                {
                    var message = fault ?? L("Terminal disconnected.", "终端连接已断开。");
                    entry.SetStatus(message, failed: true);
                    terminalRunning = null;
                }
                SetTerminalStatus(false, fault ?? (TerminalError.Visibility == Visibility.Visible ? TerminalError.Text : null));
            }
            socket.Dispose();
        }
    }

    private void ReadTerminalFrame(JObject frame)
    {
        switch (frame.Value<string>("type"))
        {
            case "start":
                terminalDirectory = frame.Value<string>("cwd") ?? terminalDirectory;
                TerminalDirectory.Text = terminalDirectory;
                if (terminalRunning != null) terminalRunning.Cwd = terminalDirectory;
                SetTerminalStatus(true);
                break;
            case "error":
                var error = frame.Value<string>("error") ?? L("Terminal connection failed", "终端连接失败");
                terminalRunning?.SetStatus(error, failed: true);
                terminalRunning = null;
                SetTerminalStatus(false, error);
                break;
            case "output" when terminalRunning is TerminalEntry entry:
                entry.AppendOutput(frame.Value<string>("data") ?? "", frame.Value<bool>("truncated"));
                break;
            case "exit" when terminalRunning is TerminalEntry running && running.Id == frame.Value<string>("id"):
                var code = frame.Value<int?>("code");
                running.ExitCode = code;
                running.SetStatus(frame.Value<string>("error") ?? $"{L("Exit code", "退出码")} {code?.ToString() ?? "?"}", failed: code != 0);
                lastTerminalEntry = running;
                terminalRunning = null;
                break;
        }
        TerminalScroll.ScrollToEnd();
    }

    private ContextItem? CurrentTerminalContext()
    {
        if (terminalWorkspace != (selected?.Directory ?? directory)) return null;
        var entry = terminalRunning ?? lastTerminalEntry;
        if (entry == null) return null;
        if (entry.OutputText.Length == 0 && string.IsNullOrEmpty(entry.Command)) return null;
        return ContextItem.CreateTerminal(
            L("NanoPi Terminal", "NanoPi 终端"),
            entry.Cwd.Length != 0 ? entry.Cwd : terminalDirectory,
            entry.Command,
            entry.ExitCode,
            entry.OutputText,
            terminalRunning == entry,
            selection: false,
            truncated: entry.Truncated);
    }

    internal void AddTerminalOutputToChat()
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        var context = CurrentTerminalContext();
        if (context == null)
        {
            SetAlert(selected, L("Run a command in the terminal first.", "请先在终端中运行命令。"), false);
            return;
        }
        AddContext(context);
    }

    private void AddTerminalOutputClick(object sender, RoutedEventArgs args)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        AddTerminalOutputToChat();
    }

    private void SetTerminalStatus(bool connected, string? error = null)
    {
        TerminalStatus.SetResourceReference(Shape.FillProperty, error != null ? "Danger" : connected ? "Success" : "Secondary");
        TerminalStatus.ToolTip = error ?? (connected ? L("Connected", "已连接") : L("Disconnected", "未连接"));
        TerminalError.Text = error ?? "";
        TerminalError.Visibility = error == null ? Visibility.Collapsed : Visibility.Visible;
    }

    private sealed class TerminalEntry
    {
        private readonly TextBlock output = Text("", "Ink", 12);
        private readonly TextBlock status;
        public string Id { get; } = Guid.NewGuid().ToString("N");
        public string Command { get; }
        public string Cwd { get; set; } = "";
        public int? ExitCode { get; set; }
        public string OutputText { get; private set; } = "";
        public bool Truncated { get; private set; }
        public bool CancelRequested { get; set; }
        public bool Sent { get; set; }
        public StackPanel View { get; } = new() { Margin = new Thickness(0, 0, 0, 8) };

        public TerminalEntry(string command, string running)
        {
            Command = command;
            var row = new DockPanel();
            var prefix = Text("$", "Brand", 12);
            prefix.Margin = new Thickness(0, 0, 6, 0);
            DockPanel.SetDock(prefix, Dock.Left);
            row.Children.Add(prefix);
            row.Children.Add(Text(command, "Ink", 12));
            View.Children.Add(row);
            output.Opacity = 0.75;
            output.Visibility = Visibility.Collapsed;
            View.Children.Add(output);
            var line = new DockPanel();
            spinner = Spinner();
            spinner.VerticalAlignment = VerticalAlignment.Center;
            spinner.Margin = new Thickness(0, 0, 6, 0);
            DockPanel.SetDock(spinner, Dock.Left);
            line.Children.Add(spinner);
            status = Text(running, "Secondary", 11);
            line.Children.Add(status);
            View.Children.Add(line);
        }

        private readonly System.Windows.Shapes.Path spinner;

        public void AppendOutput(string content, bool truncated)
        {
            if (content.Length == 0 && !truncated) return;
            var combined = OutputText + content;
            Truncated |= truncated || combined.Length > TerminalOutputLimit;
            OutputText = combined.Length > TerminalOutputLimit ? combined.Substring(combined.Length - TerminalOutputLimit) : combined;
            output.Text = Truncated ? $"{OutputText}\n[{L("Output truncated", "输出已截断")}]\n" : OutputText;
            output.Visibility = Visibility.Visible;
        }

        public void SetStatus(string message, bool failed)
        {
            status.Text = message;
            status.SetResourceReference(TextBlock.ForegroundProperty, failed ? "Danger" : "Secondary");
            spinner.Visibility = Visibility.Collapsed;
        }
    }
}
