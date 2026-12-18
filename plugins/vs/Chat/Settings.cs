using System;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

public partial class ChatView
{
    private async Task RunLoginAsync(NanopiClient api, string id, string name, CancellationToken cancel)
    {
        var result = await api.PostAsync("/extra/oauth/login", new { provider = id }, cancel);
        var flow = result.Value<string>("flow_id") ?? throw new InvalidOperationException("Missing OAuth flow ID.");
        var ownsFlow = !result.Value<bool>("reused");
        var window = CreateWindow(name, 480, 290);
        var body = new StackPanel { Margin = new Thickness(18) };
        var instructions = Text("", "Ink");
        var code = new TextBox { IsReadOnly = true, Visibility = Visibility.Collapsed };
        string? url = null;
        var browser = ButtonFor(L("Open in browser", "在浏览器中打开"), () => { if (url != null) MarkdownView.OpenWebLink(url); }, true);
        browser.Visibility = Visibility.Collapsed;
        body.Children.Add(instructions);
        body.Children.Add(code);
        body.Children.Add(browser);
        var ask = new ContentControl();
        body.Children.Add(ask);
        body.Children.Add(ButtonFor(L("Cancel", "取消"), window.Close));
        window.Content = body;
        using var stopped = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        window.Closed += (_, _) => stopped.Cancel();
        window.Show();
        var finished = false;
        try
        {
            while (!stopped.IsCancellationRequested)
            {
                var state = await api.GetAsync($"/extra/oauth/status?flow={E(flow)}&wait_s=2", stopped.Token);
                stopped.Token.ThrowIfCancellationRequested();
                var status = state.Value<string>("status");
                if (status == "done")
                {
                    finished = true;
                    return;
                }
                if (status == "error") throw new InvalidOperationException(state.Value<string>("error") ?? "Sign-in failed.");
                instructions.Text = state.Value<string>("info") ?? L("Waiting for sign-in…", "等待登录…");
                url = state.Value<string>("url") ?? state["device_code"]?.Value<string>("verificationUri");
                browser.Visibility = MarkdownView.IsWebLink(url) ? Visibility.Visible : Visibility.Collapsed;
                var userCode = state["device_code"]?.Value<string>("userCode");
                code.Visibility = userCode == null ? Visibility.Collapsed : Visibility.Visible;
                if (userCode != null && userCode != code.Text) code.Text = userCode;
                if (state["prompt"] is not JObject prompt || prompt.Value<string>("id") is not string promptId)
                {
                    ask.Content = null;
                    continue;
                }
                if (ask.Tag as string == promptId) continue;
                ask.Tag = promptId;
                var fields = new StackPanel { Margin = new Thickness(0, 8, 0, 8) };
                fields.Children.Add(Text(prompt.Value<string>("message") ?? ""));
                var feedback = Text("", "Danger", 12);
                var text = new TextBox();
                var password = new PasswordBox();
                var options = new ComboBox { DisplayMemberPath = "Content" };
                foreach (var option in Children(prompt["options"]))
                    options.Items.Add(new ComboBoxItem { Content = option.Value<string>("label"), Tag = option.Value<string>("id") });
                var type = prompt.Value<string>("type");
                fields.Children.Add(type == "select" ? options : type == "secret" ? password : text);
                fields.Children.Add(AsyncButton(L("Continue", "继续"), async () =>
                {
                    try
                    {
                        var value = type switch { "secret" => password.Password, "select" => (options.SelectedItem as ComboBoxItem)?.Tag as string, _ => text.Text };
                        if (string.IsNullOrWhiteSpace(value)) return;
                        feedback.Text = "";
                        var answer = await api.PostAsync("/extra/oauth/prompt", new { flow, prompt_id = promptId, value }, stopped.Token);
                        if (answer.Value<bool>("accepted"))
                        {
                            if (ReferenceEquals(ask.Content, fields)) ask.Content = null;
                        }
                        else feedback.Text = answer.Value<string>("error") ?? L("The answer was refused.", "回答未被接受。");
                    }
                    catch (Exception) when (stopped.IsCancellationRequested) { }
                    catch (Exception error) { feedback.Text = error.Message; }
                }, true));
                fields.Children.Add(feedback);
                ask.Content = fields;
            }
        }
        catch (Exception) when (stopped.IsCancellationRequested) { }
        finally
        {
            if (window.IsVisible) window.Close();
            if (!finished && ownsFlow)
            {
                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                try { await api.PostAsync("/extra/oauth/cancel", new { flow }, cleanup.Token); }
                catch (Exception error) when (error is OperationCanceledException or System.Net.Http.HttpRequestException
                    or NanopiApiException or ObjectDisposedException)
                {
                    System.Diagnostics.Trace.TraceInformation("NanoPi OAuth cleanup: {0}", error.Message);
                }
            }
        }
    }

    private string? AskText(string title, string value)
    {
        var window = CreateWindow(title, 460, 260);
        var body = new StackPanel { Margin = new Thickness(18) };
        var input = new TextBox { Text = value };
        var save = ButtonFor(L("Save", "保存"), () => window.DialogResult = true, true);
        save.IsDefault = true;
        body.Children.Add(input);
        body.Children.Add(save);
        window.Content = body;
        input.SelectAll();
        window.Loaded += (_, _) => input.Focus();
        return window.ShowDialog() == true ? input.Text : null;
    }

}
