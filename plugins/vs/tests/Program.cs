using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using Nanopi.VisualStudio.Chat;

var root = Directory.CreateTempSubdirectory("nanopi-xlsx-test-");
try
{
    var blankRows = string.Concat(Enumerable.Range(1, 4).Select(row =>
        $"<row r=\"{row}\"><c r=\"XFD{row}\" s=\"1\" /></row>"));
    var sparse = ReadSheet("sparse.xlsx", blankRows + """
        <row r="5"><c r="A5" t="inlineStr"><is><t>Alice</t></is></c><c r="C5"><v>17</v></c></row>
        <row r="6"><c r="B6"><v>2</v></c><c r="C6" /><c r="D6"><v>23</v></c></row>
        """);
    Equal("sparse.xlsx", sparse.Name);
    Equal("# sheet1.xml\nAlice\t\t17\n\t2\t\t23\n", sparse.Content.Replace("\r\n", "\n"));

    var wide = ReadSheet("wide.xlsx", string.Concat(Enumerable.Range(1, 5).Select(row =>
        $"<row r=\"{row}\"><c r=\"XFD{row}\"><v>{row}</v></c></row>")));
    Equal("wide.xlsx (truncated)", wide.Name);
    Equal(60_000, wide.Content.Length);
    Console.WriteLine("PASS: formatted blank rows, sparse column alignment, and XLSX text limit");
}
finally
{
    root.Delete(recursive: true);
}

Attachment ReadSheet(string name, string rows)
{
    var path = Path.Combine(root.FullName, name);
    using (var zip = ZipFile.Open(path, ZipArchiveMode.Create))
    using (var writer = new StreamWriter(zip.CreateEntry("xl/worksheets/sheet1.xml").Open()))
    {
        writer.Write($"<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>{rows}</sheetData></worksheet>");
    }
    return AttachmentReader.Read(path);
}

static void Equal<T>(T expected, T actual)
{
    if (!Equals(expected, actual)) throw new Exception($"Expected {expected}, got {actual}");
}
