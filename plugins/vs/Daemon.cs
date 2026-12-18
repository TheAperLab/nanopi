using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Nanopi.VisualStudio;

internal sealed class Daemon
{
    private static readonly Regex LaunchLine = new(@"^Open: (http://127\.0\.0\.1:\d{1,5}/\?token=[a-f0-9]+)$");
    private readonly Process process;
    public NanopiClient Client { get; }
    public bool Running => !process.HasExited;

    private Daemon(Process process, Uri launch)
    {
        this.process = process;
        Client = new NanopiClient(launch);
    }

    public static async Task<Daemon> StartAsync(string program, string cwd, string ideEndpoint, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        var executable = ResolveProgram(program);
        var scriptFile = executable.EndsWith(".js", StringComparison.OrdinalIgnoreCase);
        var commandFile = !scriptFile && (executable.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase)
            || executable.EndsWith(".bat", StringComparison.OrdinalIgnoreCase));
        var info = new ProcessStartInfo
        {
            FileName = scriptFile
                ? ResolveNode()
                : commandFile ? Path.Combine(Environment.SystemDirectory, "cmd.exe") : executable,
            Arguments = scriptFile
                ? $"\"{executable}\" webui -p 0"
                : commandFile ? "/d /v:off /s /c \"\"%NANOPI_VS_PROGRAM%\" webui -p 0\"" : "webui -p 0",
            WorkingDirectory = cwd,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        if (commandFile) info.EnvironmentVariables["NANOPI_VS_PROGRAM"] = executable;
        info.EnvironmentVariables["NANOPI_IDE_ENDPOINT"] = ideEndpoint;
        var process = new Process { StartInfo = info };
        var ready = new TaskCompletionSource<Uri>(TaskCreationOptions.RunContinuationsAsynchronously);
        var tail = new StringBuilder();
        var pipeCount = 2;

        void ReadLine(object sender, DataReceivedEventArgs line)
        {
            if (line.Data == null)
            {
                if (Interlocked.Decrement(ref pipeCount) == 0)
                {
                    lock (tail)
                        ready.TrySetException(new InvalidOperationException($"nanopi webui exited before it was ready.\n{tail}"));
                }
                return;
            }
            if (ready.Task.IsCompleted) return;
            var match = LaunchLine.Match(line.Data);
            if (match.Success && Uri.TryCreate(match.Groups[1].Value, UriKind.Absolute, out var url))
            {
                ready.TrySetResult(url);
                return;
            }
            lock (tail)
            {
                if (line.Data.StartsWith("Open:", StringComparison.Ordinal)) return;
                tail.AppendLine(line.Data);
                if (tail.Length > 4000) tail.Remove(0, tail.Length - 4000);
            }
        }

        process.OutputDataReceived += ReadLine;
        process.ErrorDataReceived += ReadLine;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        using var startup = CancellationTokenSource.CreateLinkedTokenSource(cancel, timeout.Token);
        using var registration = startup.Token.Register(() => ready.TrySetCanceled());
        try
        {
            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            var launch = await ready.Task.ConfigureAwait(false);
            cancel.ThrowIfCancellationRequested();
            return new Daemon(process, launch);
        }
        catch
        {
            await Task.Run(() => StopProcess(process)).ConfigureAwait(false);
            if (timeout.IsCancellationRequested && !cancel.IsCancellationRequested)
                throw new TimeoutException("nanopi webui did not report a loopback URL within 30 seconds.");
            throw;
        }
    }

    private static string ResolveProgram(string program)
    {
        program = Environment.ExpandEnvironmentVariables(program.Trim().Trim('"'));
        var bundled = BundledPath();
        if ((program.Length == 0 || string.Equals(program, "nanopi", StringComparison.OrdinalIgnoreCase))
            && File.Exists(bundled))
            return bundled;
        if (Path.IsPathRooted(program) && File.Exists(program)) return program;
        var found = FindOnPath(program);
        if (found != null) return found;
        throw new FileNotFoundException($"Cannot find {program}. Set the executable in Tools > Options > NanoPi.");
    }

    private static string BundledPath()
    {
        var directory = Path.GetDirectoryName(typeof(Daemon).Assembly.Location);
        return string.IsNullOrEmpty(directory) ? "nanopi.js" : Path.Combine(directory, "nanopi.js");
    }

    private static string? FindOnPath(string program)
    {
        if (program.Length == 0 || program.IndexOfAny(new[] { '\\', '/', ':' }) != -1) return null;
        var names = Path.HasExtension(program) ? new[] { program } : new[] { program + ".exe", program + ".cmd", program + ".bat" };
        foreach (var part in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            var directory = part.Trim().Trim('"');
            if (!Path.IsPathRooted(directory)) continue;
            foreach (var name in names)
            {
                var candidate = Path.Combine(directory, name);
                if (File.Exists(candidate)) return candidate;
            }
        }
        return null;
    }

    private static string ResolveNode()
    {
        return FindOnPath("node")
            ?? throw new FileNotFoundException("Cannot find node on PATH; it is needed to run the bundled nanopi.js.");
    }

    private static void StopProcess(Process process)
    {
        try
        {
            if (process.HasExited) return;
            try
            {
                using var killer = Process.Start(new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                    Arguments = $"/F /T /PID {process.Id}",
                    CreateNoWindow = true,
                    UseShellExecute = false,
                });
                if (killer != null && killer.WaitForExit(5000) && killer.ExitCode == 0 && process.HasExited) return;
            }
            catch (Win32Exception error) { Trace.TraceWarning("NanoPi taskkill: {0}", error.Message); }
            if (!process.HasExited)
            {
                process.Kill();
                if (!process.WaitForExit(5000)) Trace.TraceWarning("NanoPi daemon did not exit after termination.");
            }
            Trace.TraceWarning("NanoPi could not confirm termination of the entire daemon process tree.");
        }
        catch (InvalidOperationException) { }
        catch (Win32Exception error) { Trace.TraceWarning("NanoPi daemon cleanup: {0}", error.Message); }
        finally { process.Dispose(); }
    }

    public Task StopAsync()
    {
        Client.Dispose();
        return Task.Run(() => StopProcess(process));
    }
}
