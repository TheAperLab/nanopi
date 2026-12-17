using System;
using System.Collections.Generic;
using System.ComponentModel.Composition;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Microsoft.VisualStudio.Language.Intellisense.AsyncCompletion;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Classification;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Text.Tagging;
using Microsoft.VisualStudio.Utilities;

namespace Nanopi.VisualStudio.Editor;

[Export(typeof(IWpfTextViewCreationListener))]
[Export(typeof(IViewTaggerProvider))]
[ContentType("text")]
[TagType(typeof(IntraTextAdornmentTag))]
[TextViewRole(PredefinedTextViewRoles.Document)]
internal sealed class InlineCompletion : IWpfTextViewCreationListener, IViewTaggerProvider
{
    [Import] internal ITextDocumentFactoryService Documents { get; set; } = null!;
    [Import] internal Workspace Workspace { get; set; } = null!;
    [Import] internal IAsyncCompletionBroker IntelliSense { get; set; } = null!;
    [Import] internal IClassificationFormatMapService Formats { get; set; } = null!;

    public void TextViewCreated(IWpfTextView view)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (Documents.TryGetTextDocument(view.TextDataModel.DocumentBuffer, out var document))
            Workspace.Track(view, document);
        GetTagger(view);
    }

    public ITagger<T>? CreateTagger<T>(ITextView view, ITextBuffer buffer) where T : ITag
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        return view is IWpfTextView wpf && view.TextBuffer == buffer ? GetTagger(wpf) as ITagger<T> : null;
    }

    private GhostText? GetTagger(IWpfTextView view)
    {
        ThreadHelper.ThrowIfNotOnUIThread();
        if (!view.Roles.Contains(PredefinedTextViewRoles.Editable)
            || !Documents.TryGetTextDocument(view.TextBuffer, out var document))
            return null;
        return view.Properties.GetOrCreateSingletonProperty(() => new GhostText(this, view, document));
    }

    private sealed class GhostText : ITagger<IntraTextAdornmentTag>
    {
        private readonly InlineCompletion owner;
        private readonly IWpfTextView view;
        private readonly ITextDocument document;
        private CancellationTokenSource? pending;
        private bool requesting;
        private SnapshotPoint? at;
        private string? suggestion;
        private IntraTextAdornmentTag? adornment;
        private bool accepting;
        private DateTime retryAfter;

        public event EventHandler<SnapshotSpanEventArgs>? TagsChanged;

        public GhostText(InlineCompletion owner, IWpfTextView view, ITextDocument document)
        {
            this.owner = owner;
            this.view = view;
            this.document = document;
            view.TextBuffer.PostChanged += BufferChanged;
            view.Caret.PositionChanged += (_, _) =>
            {
                // Editing can emit PostChanged before the caret moves past the
                // inserted text. The debounce reads the final position.
                if (requesting || at != null) Clear();
            };
            view.Selection.SelectionChanged += (_, _) => Clear();
            view.LostAggregateFocus += (_, _) => Clear();
            view.VisualElement.PreviewKeyDown += KeyPressed;
            view.Closed += (_, _) =>
            {
                view.TextBuffer.PostChanged -= BufferChanged;
                owner.Workspace.Changed -= WorkspaceChanged;
                owner.Workspace.CompletionChanged -= WorkspaceChanged;
                view.VisualElement.PreviewKeyDown -= KeyPressed;
                Clear();
            };
            owner.Workspace.Changed += WorkspaceChanged;
            owner.Workspace.CompletionChanged += WorkspaceChanged;
        }

        private void WorkspaceChanged() => Clear();

        private void BufferChanged(object sender, EventArgs args)
        {
            if (!view.VisualElement.Dispatcher.CheckAccess())
            {
                _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    BufferChanged(sender, args);
                });
                return;
            }
            Clear();
            if (accepting || view.IsClosed || !view.HasAggregateFocus || !owner.Workspace.CompletionEnabled) return;
            var next = new CancellationTokenSource();
            pending = next;
            _ = SuggestAsync(next);
        }

        private async Task SuggestAsync(CancellationTokenSource request)
        {
            var cancel = request.Token;
            try
            {
                await Task.Delay(300, cancel);
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancel);
                if (DateTime.UtcNow < retryAfter || !view.Selection.IsEmpty || view.Caret.InVirtualSpace
                    || owner.IntelliSense.IsCompletionActive(view)) return;
                var root = owner.Workspace.Root;
                var filename = root == null ? null : Workspace.RelativePath(root, document.FilePath);
                if (filename == null) return;
                var point = view.Caret.Position.BufferPosition;
                var snapshot = view.TextSnapshot;
                if (point.Snapshot != snapshot || view.TextBuffer.IsReadOnly(point.Position)) return;

                var before = Math.Max(0, point.Position - 6000);
                var prompt = new
                {
                    prefix = snapshot.GetText(before, point.Position - before),
                    suffix = snapshot.GetText(point.Position, Math.Min(1500, snapshot.Length - point.Position)),
                    filename,
                    language = Language(view.TextBuffer.ContentType.TypeName, filename),
                };
                var run = owner.Workspace.GetRun();
                owner.Workspace.ClaimCompletion();
                requesting = true;
                using var requestLifetime = CancellationTokenSource.CreateLinkedTokenSource(cancel, run.Token);
                var daemon = await run.ConnectAsync();
                requestLifetime.Token.ThrowIfCancellationRequested();
                var result = await daemon.Client.PostAsync("/completions", prompt, requestLifetime.Token);
                requestLifetime.Token.ThrowIfCancellationRequested();
                if (result.Value<string>("error") is string error)
                {
                    retryAfter = DateTime.UtcNow.AddSeconds(5);
                    Trace.TraceInformation("NanoPi completion: {0}", error);
                    return;
                }
                var text = result.Value<string>("text");
                if (text == null || string.IsNullOrWhiteSpace(text) || view.IsClosed || view.TextSnapshot != snapshot
                    || view.Caret.Position.BufferPosition != point || !view.HasAggregateFocus
                    || !owner.Workspace.CompletionEnabled || owner.IntelliSense.IsCompletionActive(view)) return;

                var format = owner.Formats.GetClassificationFormatMap(view).DefaultTextProperties;
                var ghost = new TextBlock
                {
                    Text = text.Replace("\r\n", "\n").Replace('\r', '\n'),
                    FontFamily = format.Typeface.FontFamily,
                    FontSize = format.FontRenderingEmSize,
                    Foreground = SystemColors.GrayTextBrush,
                    IsHitTestVisible = false,
                };
                at = point;
                suggestion = text;
                adornment = new IntraTextAdornmentTag(ghost, null, PositionAffinity.Successor);
                Invalidate(point);
            }
            catch (Exception) when (cancel.IsCancellationRequested) { }
            catch (Exception error)
            {
                retryAfter = DateTime.UtcNow.AddSeconds(5);
                Trace.TraceInformation("NanoPi completion: {0}", error.Message);
            }
            finally
            {
                if (pending == request)
                {
                    pending = null;
                    requesting = false;
                }
                request.Dispose();
            }
        }

        private void KeyPressed(object sender, KeyEventArgs args)
        {
            if (args.Key == Key.Escape)
            {
                args.Handled = suggestion != null && owner.Workspace.CompletionEnabled
                    && !owner.IntelliSense.IsCompletionActive(view);
                Clear();
                return;
            }
            if (args.Key != Key.Tab || Keyboard.Modifiers != ModifierKeys.None
                || !owner.Workspace.CompletionEnabled || owner.IntelliSense.IsCompletionActive(view)
                || at is not SnapshotPoint point || suggestion == null
                || view.TextSnapshot != point.Snapshot || view.Caret.Position.BufferPosition != point
                || view.TextBuffer.IsReadOnly(point.Position)) return;

            var eol = view.Options.GetOptionValue(DefaultOptions.NewLineCharacterOptionId);
            var text = suggestion.Replace("\r\n", "\n").Replace('\r', '\n').Replace("\n", eol);
            Clear();
            accepting = true;
            try
            {
                using var edit = view.TextBuffer.CreateEdit();
                if (!edit.Insert(point.Position, text)) return;
                var updated = edit.Apply();
                if (updated == point.Snapshot) return;
                view.Caret.MoveTo(new SnapshotPoint(updated, point.Position + text.Length));
                view.Caret.EnsureVisible();
                args.Handled = true;
            }
            finally { accepting = false; }
        }

        private void Clear()
        {
            pending?.Cancel();
            pending = null;
            requesting = false;
            var old = at;
            at = null;
            suggestion = null;
            adornment = null;
            if (!view.IsClosed && old is SnapshotPoint point)
                Invalidate(point.TranslateTo(view.TextSnapshot, PointTrackingMode.Negative));
        }

        private void Invalidate(SnapshotPoint point)
        {
            var line = point.GetContainingLine();
            TagsChanged?.Invoke(this, new SnapshotSpanEventArgs(line.ExtentIncludingLineBreak));
        }

        public IEnumerable<ITagSpan<IntraTextAdornmentTag>> GetTags(NormalizedSnapshotSpanCollection spans)
        {
            if (!owner.Workspace.CompletionEnabled || at is not SnapshotPoint point || adornment == null) yield break;
            foreach (var span in spans)
            {
                if (span.Snapshot != point.Snapshot || point < span.Start || point > span.End) continue;
                yield return new TagSpan<IntraTextAdornmentTag>(new SnapshotSpan(point, 0), adornment);
                yield break;
            }
        }

        private static string Language(string contentType, string file) => Path.GetExtension(file).ToLowerInvariant() switch
        {
            ".cs" => "csharp",
            ".fs" or ".fsx" => "fsharp",
            ".vb" => "vb",
            ".js" or ".mjs" or ".cjs" => "javascript",
            ".jsx" => "javascriptreact",
            ".ts" or ".mts" or ".cts" => "typescript",
            ".tsx" => "typescriptreact",
            ".cpp" or ".hpp" or ".h" => "cpp",
            ".c" => "c",
            ".py" => "python",
            ".ps1" or ".psm1" => "powershell",
            _ => contentType.ToLowerInvariant(),
        };
    }
}
