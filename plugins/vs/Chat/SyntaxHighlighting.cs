using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows;
using System.Windows.Documents;
using System.Windows.Media;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using TextMateSharp.Grammars;
using TextMateSharp.Internal.Grammars.Reader;
using TextMateSharp.Internal.Themes.Reader;
using TextMateSharp.Internal.Types;
using TextMateSharp.Registry;
using TextMateSharp.Themes;

namespace Nanopi.VisualStudio.Chat;

internal static class SyntaxHighlighting
{
    private static readonly Lazy<Registry> Light = new(() => new Registry(new SyntaxRegistry("light")));
    private static readonly Lazy<Registry> Dark = new(() => new Registry(new SyntaxRegistry("dark")));
    private static readonly Dictionary<string, Brush> Colors = new(StringComparer.Ordinal);
    private static readonly HashSet<string> FailedGrammars = new(StringComparer.Ordinal);

    public static Span Code(string source, string language, bool dark)
    {
        language = language.ToLowerInvariant();
        var key = (dark ? "dark:" : "light:") + language;
        if (language.Length == 0 || source.Length > 120_000 || FailedGrammars.Contains(key))
            return new Span(new Run(source));

        try
        {
            var data = WebUiAssets.Data;
            var name = data["aliases"]?.Value<string>(language) ?? language;
            var scope = data["scopes"]?.Value<string>(name);
            if (scope == null) return new Span(new Run(source));
            var registry = dark ? Dark.Value : Light.Value;
            var grammar = registry.LoadGrammar(scope);
            if (grammar == null) return new Span(new Run(source));
            var theme = registry.GetTheme();
            var result = new Span();
            IStateStack? state = null;
            var lines = source.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            for (var index = 0; index < lines.Length; index++)
            {
                if (index != 0) result.Inlines.Add(new LineBreak());
                var line = lines[index];
                var parsed = grammar.TokenizeLine(line, state, TimeSpan.FromMilliseconds(16));
                state = parsed.RuleStack;
                var position = 0;
                foreach (var token in parsed.Tokens)
                {
                    var start = Math.Max(position, Math.Min(token.StartIndex, line.Length));
                    var end = Math.Max(start, Math.Min(token.EndIndex, line.Length));
                    if (start > position) result.Inlines.Add(new Run(line.Substring(position, start - position)));
                    if (end > start)
                    {
                        var run = new Run(line.Substring(start, end - start));
                        foreach (var rule in theme.Match(token.Scopes))
                        {
                            var color = theme.GetColor(rule.foreground);
                            if (string.IsNullOrEmpty(color)) continue;
                            run.Foreground = BrushFor(color);
                            break;
                        }
                        result.Inlines.Add(run);
                    }
                    position = end;
                }
                if (position < line.Length) result.Inlines.Add(new Run(line.Substring(position)));
            }
            return result;
        }
        catch (Exception error)
        {
            FailedGrammars.Add(key);
            Trace.TraceWarning("NanoPi syntax highlighting for {0}: {1}", language, error.Message);
            return new Span(new Run(source));
        }
    }

    private static Brush BrushFor(string color)
    {
        if (Colors.TryGetValue(color, out var existing)) return existing;
        var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(color));
        brush.Freeze();
        Colors[color] = brush;
        return brush;
    }

    private sealed class SyntaxRegistry : IRegistryOptions
    {
        private readonly string theme;

        public SyntaxRegistry(string theme) => this.theme = theme;

        public IRawTheme GetDefaultTheme() => GetTheme(theme)!;

        public IRawTheme? GetTheme(string name)
        {
            if (WebUiAssets.Data["themes"]?[name] is not JObject data) return null;
            using var reader = Open(data);
            return ThemeReader.ReadThemeSync(reader);
        }

        public IRawGrammar? GetGrammar(string scope)
        {
            if (WebUiAssets.Data["grammars"]?[scope] is not JObject data) return null;
            using var reader = Open(data);
            return GrammarReader.ReadGrammarSync(reader);
        }

        public ICollection<string> GetInjections(string scope) =>
            WebUiAssets.Data["injections"]?[scope]?.Values<string>().OfType<string>().ToArray() ?? Array.Empty<string>();

        private static StreamReader Open(JObject value) =>
            new(new MemoryStream(Encoding.UTF8.GetBytes(value.ToString(Formatting.None))));
    }
}
