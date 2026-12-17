using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio;

internal sealed class NanopiClient : IDisposable
{
    private readonly HttpClient http;

    public NanopiClient(Uri launch)
    {
        var handler = new HttpClientHandler
        {
            AllowAutoRedirect = false,
            UseProxy = false,
            UseCookies = false,
            MaxConnectionsPerServer = 32,
        };
        http = new HttpClient(handler) { BaseAddress = new Uri(launch.GetLeftPart(UriPartial.Authority)) };
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", launch.Query.Substring(7));
    }

    public async Task<JToken> RequestAsync(HttpMethod method, string path, object? body, CancellationToken cancel,
        bool requireSnapshotApproval = false)
    {
        using var request = MakeRequest(method, path, body);
        using var response = await http.SendAsync(request, cancel).ConfigureAwait(false);
        var text = response.Content == null ? "" : await response.Content.ReadAsStringAsync().ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) throw new NanopiApiException(response.StatusCode, ErrorMessage(text));
        if (requireSnapshotApproval && (!response.Headers.TryGetValues("X-NanoPi-Snapshot-Approval", out var values)
            || !values.Contains("1")))
            throw new InvalidOperationException(Chat.ChatView.L("Update NanoPi to approve file changes.", "请更新 NanoPi 后再批准文件更改。"));
        return string.IsNullOrWhiteSpace(text) ? new JObject() : JToken.Parse(text);
    }

    public Task<JToken> GetAsync(string path, CancellationToken cancel) =>
        RequestAsync(HttpMethod.Get, path, null, cancel);

    public Task<JToken> PostAsync(string path, object? body, CancellationToken cancel) =>
        RequestAsync(HttpMethod.Post, path, body, cancel);

    public async Task<ClientWebSocket> OpenTerminalAsync(CancellationToken cancel)
    {
        var address = new UriBuilder(http.BaseAddress) { Scheme = "ws", Path = "/terminal" };
        var socket = new ClientWebSocket();
        try
        {
            socket.Options.Proxy = new WebProxy();
            socket.Options.SetRequestHeader("Authorization", http.DefaultRequestHeaders.Authorization!.ToString());
            await socket.ConnectAsync(address.Uri, cancel).ConfigureAwait(false);
            return socket;
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    public async Task<bool> StreamAsync(HttpMethod method, string path, object? body,
        Func<JObject, Task> receive, CancellationToken cancel, bool allowMissing = false)
    {
        using var request = MakeRequest(method, path, body);
        request.Headers.Accept.ParseAdd("text/event-stream");
        using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel).ConfigureAwait(false);
        if (allowMissing && response.StatusCode == HttpStatusCode.NotFound) return false;
        // The Framework reader has no cancellable overload. Closing the response
        // releases an idle SSE read and an incomplete error response body.
        using var registration = cancel.Register(response.Dispose);
        if (!response.IsSuccessStatusCode)
        {
            var status = response.StatusCode;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var deadline = timeout.Token.Register(response.Dispose);
            string? message;
            try
            {
                message = response.Content == null ? null : await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            }
            catch (Exception) when (timeout.IsCancellationRequested && !cancel.IsCancellationRequested)
            {
                message = null;
            }
            throw new NanopiApiException(status, message == null ? null : ErrorMessage(message));
        }

        using var reader = new StreamReader(await response.Content.ReadAsStreamAsync().ConfigureAwait(false), Encoding.UTF8);
        var data = new StringBuilder();
        while (true)
        {
            var line = await reader.ReadLineAsync().ConfigureAwait(false);
            cancel.ThrowIfCancellationRequested();
            if (line == null || line.Length == 0)
            {
                if (data.Length != 0)
                {
                    JObject? evt = null;
                    try { evt = JObject.Parse(data.ToString()); }
                    catch (JsonReaderException) { }
                    data.Clear();
                    if (evt != null) await receive(evt).ConfigureAwait(false);
                }
                if (line == null) return true;
            }
            else if (line.StartsWith("data:", StringComparison.Ordinal))
            {
                if (data.Length != 0) data.Append('\n');
                data.Append(line.Substring(5).TrimStart(' '));
            }
        }
    }

    private static string? ErrorMessage(string body)
    {
        if (string.IsNullOrWhiteSpace(body)) return null;
        try
        {
            var result = JObject.Parse(body);
            if (result["error"] is JValue { Type: JTokenType.String } error) return (string?)error.Value;
            if (result["message"] is JValue { Type: JTokenType.String } message) return (string?)message.Value;
            return body;
        }
        catch (JsonReaderException) { return body; }
    }

    private static HttpRequestMessage MakeRequest(HttpMethod method, string path, object? body)
    {
        if (!path.StartsWith("/", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal) || path.Contains("\\"))
            throw new ArgumentException("Expected a relative API route.", nameof(path));
        return new HttpRequestMessage(method, new Uri(path, UriKind.Relative))
        {
            Content = body == null ? null : new StringContent(JsonConvert.SerializeObject(body), Encoding.UTF8, "application/json"),
        };
    }

    public void Dispose() => http.Dispose();
}

internal sealed class NanopiApiException : Exception
{
    public HttpStatusCode Status { get; }

    public NanopiApiException(HttpStatusCode status, string? message)
        : base(string.IsNullOrWhiteSpace(message) ? $"NanoPi returned HTTP {(int)status}." : message) => Status = status;
}
