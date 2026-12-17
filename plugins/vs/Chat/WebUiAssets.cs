using System;
using System.IO;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

internal static class WebUiAssets
{
    private static readonly Lazy<JObject> Loaded = new(() =>
    {
        using var input = typeof(WebUiAssets).Assembly.GetManifestResourceStream("Nanopi.VisualStudio.WebUiAssets.json")
            ?? throw new FileNotFoundException("The shared NanoPi Web UI assets were not packaged.");
        using var stream = new StreamReader(input);
        using var json = new JsonTextReader(stream) { MaxDepth = 256 };
        return JObject.Load(json);
    });

    public static JObject Data => Loaded.Value;
}
