using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;

namespace Nanopi.VisualStudio.Editor;

internal sealed class IdeChannel : IDisposable
{
    private const string Empty = "{\"files\":[]}";
    private readonly string token = Guid.NewGuid().ToString();
    private readonly TcpListener listener = new(IPAddress.Loopback, 0);
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim slots = new(32);
    private readonly object gate = new();
    private (string Key, CancellationTokenSource Lifetime)? daemon;
    private string snapshot = Empty;
    private TaskCompletionSource<bool> changed = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public string Endpoint { get; }

    public IdeChannel()
    {
        // HttpListener needs a URL reservation on Windows. Bind the OS-assigned
        // loopback port directly, then serve these two small GET-only routes.
        listener.Start();
        Endpoint = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/?token={token}";
        _ = AcceptAsync(lifetime.Token);
    }

    public string CreateDaemonEndpoint()
    {
        RevokeDaemonEndpoint();
        var grant = (Key: Guid.NewGuid().ToString(), Lifetime: new CancellationTokenSource());
        lock (gate) daemon = grant;
        return $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/?token={grant.Key}";
    }

    public void RevokeDaemonEndpoint()
    {
        CancellationTokenSource? revoked;
        lock (gate)
        {
            revoked = daemon?.Lifetime;
            daemon = null;
        }
        revoked?.Cancel();
        revoked?.Dispose();
    }

    private bool TryAuthorize(string target, out bool events, out CancellationToken revoked)
    {
        revoked = default;
        var parts = target.Split(new[] { '?' }, 2);
        events = parts[0] == "/ide/context/events";
        if (parts.Length != 2 || !events && parts[0] != "/ide/context") return false;
        if (parts[1] == $"token={token}") return true;
        lock (gate)
        {
            if (daemon is not { } grant || parts[1] != $"token={grant.Key}") return false;
            revoked = grant.Lifetime.Token;
            return true;
        }
    }

    public void Publish(object value)
    {
        var next = JsonConvert.SerializeObject(value);
        lock (gate)
        {
            if (snapshot == next) return;
            snapshot = next;
            changed.TrySetResult(true);
            changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }
    }

    private async Task AcceptAsync(CancellationToken cancel)
    {
        try
        {
            while (!cancel.IsCancellationRequested)
            {
                var client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                if (await slots.WaitAsync(0)) _ = ServeAsync(client, cancel);
                else client.Dispose();
            }
        }
        catch (ObjectDisposedException) when (cancel.IsCancellationRequested) { }
        catch (SocketException) when (cancel.IsCancellationRequested) { }
    }

    private async Task ServeAsync(TcpClient client, CancellationToken cancel)
    {
        using (client)
        using (cancel.Register(client.Close))
        {
            try
            {
                using var wire = client.GetStream();
                using var headersTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                var header = new StringBuilder();
                var bytes = new byte[1024];
                using (headersTimeout.Token.Register(client.Close))
                {
                    while (header.Length < 8192)
                    {
                        var n = await wire.ReadAsync(bytes, 0, bytes.Length, cancel).ConfigureAwait(false);
                        if (n == 0) return;
                        header.Append(Encoding.ASCII.GetString(bytes, 0, n));
                        if (header.ToString().Contains("\r\n\r\n")) break;
                    }
                }

                var raw = header.ToString();
                var lineEnd = raw.IndexOf("\r\n", StringComparison.Ordinal);
                if (!raw.Contains("\r\n\r\n") || lineEnd < 0 || raw.Length > 8192) return;
                var request = raw.Substring(0, lineEnd).Split(' ');
                var target = request.Length == 3 && request[0] == "GET" ? request[1] : "";
                if (!TryAuthorize(target, out var events, out var revoked))
                {
                    await WriteAsync(client, wire, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", cancel).ConfigureAwait(false);
                    return;
                }
                using var access = CancellationTokenSource.CreateLinkedTokenSource(cancel, revoked);
                using var close = access.Token.Register(client.Close);
                var authorized = access.Token;
                authorized.ThrowIfCancellationRequested();
                if (!events)
                {
                    string current;
                    lock (gate) current = snapshot;
                    await WriteAsync(client, wire, $"HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {Encoding.UTF8.GetByteCount(current)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{current}", authorized).ConfigureAwait(false);
                    return;
                }

                await WriteAsync(client, wire, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", authorized).ConfigureAwait(false);
                // A snapshot may supersede an unsent update. A slow subscriber
                // holds one socket and never queues each caret movement.
                var previous = "";
                while (!authorized.IsCancellationRequested)
                {
                    string current;
                    Task update;
                    lock (gate)
                    {
                        current = snapshot;
                        update = changed.Task;
                    }
                    if (current != previous)
                    {
                        await WriteAsync(client, wire, $"data: {current}\n\n", authorized).ConfigureAwait(false);
                        previous = current;
                    }
                    using var heartbeat = CancellationTokenSource.CreateLinkedTokenSource(authorized);
                    var delay = Task.Delay(TimeSpan.FromSeconds(10), heartbeat.Token);
                    if (await Task.WhenAny(update, delay).ConfigureAwait(false) == delay && !authorized.IsCancellationRequested)
                        await WriteAsync(client, wire, ": keepalive\n\n", authorized).ConfigureAwait(false);
                    heartbeat.Cancel();
                }
            }
            catch (IOException) { }
            catch (SocketException) { }
            catch (ObjectDisposedException) { }
            catch (OperationCanceledException) { }
            finally { slots.Release(); }
        }
    }

    private static async Task WriteAsync(TcpClient client, NetworkStream wire, string output, CancellationToken cancel)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var registration = deadline.Token.Register(client.Close);
        var bytes = Encoding.UTF8.GetBytes(output);
        await wire.WriteAsync(bytes, 0, bytes.Length, cancel).ConfigureAwait(false);
    }

    public void Dispose()
    {
        RevokeDaemonEndpoint();
        lifetime.Cancel();
        listener.Stop();
        lifetime.Dispose();
    }
}
