using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;

namespace Nanopi.VisualStudio.Chat;

internal static class AttachmentReader
{
    private const int MaxText = 60000;
    private const int MaxDocumentBytes = 12 * 1024 * 1024;
    private static readonly Encoding Latin1 = Encoding.GetEncoding(28591);
    private static readonly Regex CellReference = new(@"\A([A-Z]{1,3})[1-9][0-9]*\z", RegexOptions.CultureInvariant);

    public static Attachment Read(string path)
    {
        var info = new FileInfo(path);
        var extension = info.Extension.ToLowerInvariant();
        var mime = extension switch
        {
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            _ => null,
        };
        using var file = info.OpenRead();
        var max = mime == null ? MaxDocumentBytes : 8 * 1024 * 1024;
        if (file.Length > max) throw new IOException("The attachment is too large.");
        using var bytes = new MemoryStream((int)file.Length);
        file.CopyTo(bytes);
        if (mime != null) return new Attachment(info.Name, mime, Convert.ToBase64String(bytes.ToArray()));

        bytes.Position = 0;
        var text = extension switch
        {
            ".docx" => ReadOffice(bytes, spreadsheet: false),
            ".xlsx" => ReadOffice(bytes, spreadsheet: true),
            ".pdf" => ReadPdf(bytes.ToArray()),
            _ => ReadText(bytes),
        };
        if (string.IsNullOrWhiteSpace(text)) throw new IOException("No readable text was found.");
        var name = info.Name.Replace("\r", "").Replace("\n", "");
        return text.Length > MaxText
            ? new Attachment(name + " (truncated)", null, text.Substring(0, MaxText))
            : new Attachment(name, null, text);
    }

    private static string ReadText(Stream bytes)
    {
        using var reader = new StreamReader(bytes, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        var window = new char[MaxText + 1];
        var n = reader.ReadBlock(window, 0, window.Length);
        if (Array.IndexOf(window, '\0', 0, n) >= 0) throw new IOException("This file type is not supported.");
        return new string(window, 0, n);
    }

    private static XDocument? ReadXml(ZipArchiveEntry? entry)
    {
        if (entry == null) return null;
        if (entry.Length > MaxDocumentBytes) throw new IOException("The document expands beyond the attachment limit.");
        using var part = entry.Open();
        using var xml = XmlReader.Create(part, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, MaxCharactersInDocument = MaxDocumentBytes });
        return XDocument.Load(xml);
    }

    private static string ReadOffice(Stream bytes, bool spreadsheet)
    {
        using var zip = new ZipArchive(bytes, ZipArchiveMode.Read);
        if (!spreadsheet)
        {
            XNamespace w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
            var document = ReadXml(zip.GetEntry("word/document.xml"));
            return string.Join("\n\n", document?.Descendants(w + "p").Select(p => string.Concat(p.Descendants()
                .Select(node => node.Name == w + "t" ? node.Value : node.Name == w + "tab" ? "\t" : node.Name == w + "br" ? "\n" : "")))
                .Where(line => !string.IsNullOrWhiteSpace(line)) ?? Enumerable.Empty<string>());
        }

        XNamespace x = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        var strings = ReadXml(zip.GetEntry("xl/sharedStrings.xml"))?.Descendants(x + "si")
            .Select(item => string.Concat(item.Descendants(x + "t").Select(node => node.Value))).ToArray() ?? Array.Empty<string>();
        var content = new StringBuilder();
        foreach (var part in zip.Entries.Where(entry => entry.FullName.StartsWith("xl/worksheets/sheet", StringComparison.Ordinal)
            && entry.FullName.EndsWith(".xml", StringComparison.Ordinal)))
        {
            var doc = ReadXml(part);
            if (doc == null) continue;
            var hasRows = false;
            foreach (var row in doc.Descendants(x + "row"))
            {
                var cells = new List<(int Column, string Value)>();
                var nextColumn = 0;
                foreach (var cell in row.Elements(x + "c"))
                {
                    var column = Math.Max(nextColumn, SpreadsheetColumn((string?)cell.Attribute("r")));
                    nextColumn = column + 1;
                    var value = cell.Element(x + "v")?.Value ?? "";
                    var text = (string?)cell.Attribute("t") switch
                    {
                        "s" when int.TryParse(value, out var index) && index >= 0 && index < strings.Length => strings[index],
                        "inlineStr" => string.Concat(cell.Descendants(x + "t").Select(node => node.Value)),
                        _ => value,
                    };
                    if (text.Length > 0) cells.Add((column, text));
                }
                if (!cells.Any(cell => !string.IsNullOrWhiteSpace(cell.Value))) continue;
                if (!hasRows)
                {
                    content.AppendLine($"# {part.Name}");
                    if (content.Length > MaxText) return content.ToString();
                    hasRows = true;
                }
                var previousColumn = 0;
                foreach (var (column, value) in cells)
                {
                    content.Append('\t', Math.Min(column - previousColumn, MaxText + 1 - content.Length));
                    content.Append(value, 0, Math.Min(value.Length, MaxText + 1 - content.Length));
                    if (content.Length > MaxText) return content.ToString();
                    previousColumn = column;
                }
                content.Append('\t', Math.Min(nextColumn - 1 - previousColumn, MaxText + 1 - content.Length));
                content.AppendLine();
                if (content.Length > MaxText) return content.ToString();
            }
        }
        return content.ToString();
    }

    private static int SpreadsheetColumn(string? reference)
    {
        if (reference == null) return -1;
        var match = CellReference.Match(reference);
        if (!match.Success) return -1;
        var column = 0;
        foreach (var letter in match.Groups[1].Value) column = column * 26 + letter - 'A' + 1;
        // Excel columns run from A to XFD, inclusive.
        return column <= 16384 ? column - 1 : -1;
    }

    private static string ReadPdf(byte[] bytes)
    {
        var source = Latin1.GetString(bytes);
        var output = new StringBuilder();
        var timeout = TimeSpan.FromSeconds(2);
        // Same text-stream subset as the browser attachment reader. Image-only
        // pages have no text operands and return an empty attachment.
        var stream = new Regex(@"(?<!end)stream\r?\n", RegexOptions.CultureInvariant, timeout);
        var operands = new Regex(@"(?:\[((?:\\.|[^\]\\])*)\]\s*TJ)|(?:\(((?:\\.|[^)\\])*)\)\s*Tj)|(?:T\*|\bT[dD]\b|\bET\b)", RegexOptions.CultureInvariant, timeout);
        var strings = new Regex(@"\(((?:\\.|[^)\\])*)\)", RegexOptions.CultureInvariant, timeout);
        foreach (Match match in stream.Matches(source))
        {
            var start = match.Index + match.Length;
            var end = source.IndexOf("endstream", start, StringComparison.Ordinal);
            if (end < 0) break;
            while (end > start && (bytes[end - 1] == 10 || bytes[end - 1] == 13)) end--;
            var raw = source.Substring(start, end - start);
            if (end - start > 6 && bytes[start] == 0x78)
            {
                try
                {
                    using var piece = new MemoryStream(bytes, start + 2, end - start - 6);
                    using var inflater = new DeflateStream(piece, CompressionMode.Decompress);
                    using var reader = new StreamReader(inflater, Latin1);
                    var text = new char[MaxDocumentBytes];
                    var n = reader.ReadBlock(text, 0, text.Length);
                    raw = new string(text, 0, n);
                }
                catch (InvalidDataException) { continue; }
            }
            foreach (Match op in operands.Matches(raw))
            {
                if (op.Groups[1].Success)
                {
                    foreach (Match value in strings.Matches(op.Groups[1].Value))
                        output.Append(PdfString(value.Groups[1].Value));
                }
                else if (op.Groups[2].Success) output.Append(PdfString(op.Groups[2].Value));
                else output.AppendLine();
                if (output.Length > MaxText) return output.ToString();
            }
        }
        return output.ToString();
    }

    private static string PdfString(string raw)
    {
        var text = Regex.Replace(raw, @"\\([nrtbf()\\])", value => value.Groups[1].Value switch
        {
            "n" => "\n", "r" => "\r", "t" => "\t", "b" => "\b", "f" => "\f", _ => value.Groups[1].Value,
        });
        return text.StartsWith("\u00fe\u00ff", StringComparison.Ordinal)
            ? Encoding.BigEndianUnicode.GetString(Latin1.GetBytes(text.Substring(2))) : text;
    }
}
