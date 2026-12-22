namespace Nanopi.VisualStudio.Chat;

internal sealed class Attachment
{
    public Attachment(string name, string? mediaType, string content)
    {
        Name = name;
        MediaType = mediaType;
        Content = content;
    }

    public string Name { get; }
    public string? MediaType { get; }
    public string Content { get; }
}
