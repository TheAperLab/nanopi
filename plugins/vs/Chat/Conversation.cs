using System;
using System.Collections.Generic;
using System.Text;
using Newtonsoft.Json.Linq;

namespace Nanopi.VisualStudio.Chat;

internal sealed class Conversation
{
    public Conversation(string id, string project, string directory)
    {
        Id = id;
        Project = project;
        Directory = directory;
    }

    public string Id { get; }
    public string Project { get; }
    public string Directory { get; }
    public string Name { get; set; } = "";
    public string? Model { get; set; }
    public string? ThinkingLevel { get; set; }
    public string? Turn { get; set; }
    public string? LastTurn { get; set; }
    public bool Running { get; set; }
    public bool Loaded { get; set; }
    public bool Persisted { get; set; }
    public List<ChatMessage> Messages { get; } = new();
    public ChatMessage? Reply { get; set; }
    public JObject? Permission { get; set; }
    public JObject? Question { get; set; }
    public JArray? Plan { get; set; }
    public JArray? Jobs { get; set; }
    public bool? JobsExpanded { get; set; }
    public JObject? Stats { get; set; }
    public JObject? TurnStats { get; set; }
    public string? StatsUnavailable { get; set; }
    public string? Alert { get; set; }
    public bool AlertError { get; set; }
    public Queue<ChatDraft> RejectedDrafts { get; } = new();
    public long Settlement { get; set; }
}

internal sealed class ChatDraft
{
    public ChatDraft(string text, Attachment[] attachments, ContextItem[] context)
    {
        Text = text;
        Attachments = attachments;
        Context = context;
    }

    public string Text { get; }
    public Attachment[] Attachments { get; }
    public ContextItem[] Context { get; }
}

internal sealed class ChatMessage
{
    public ChatMessage(string role) => Role = role;

    public string Role { get; }
    public string? Model { get; set; }
    public JObject? Usage { get; set; }
    public JArray? Images { get; set; }
    public int Version { get; set; }
    public Dictionary<string, bool> Disclosure { get; } = new();
    public List<MessageBlock> Blocks { get; } = new();

    public void Append(string type, string? text)
    {
        if (string.IsNullOrEmpty(text)) return;
        var last = Blocks.Count == 0 ? null : Blocks[Blocks.Count - 1];
        if (last == null || last.Type != type || last.Id != null)
        {
            last = new MessageBlock(type);
            Blocks.Add(last);
        }
        last.Text.Append(text);
    }
}

internal sealed class MessageBlock
{
    public MessageBlock(string type) => Type = type;
    public string Type { get; }
    public string? Id { get; set; }
    public string? Name { get; set; }
    public string? Details { get; set; }
    public string? Arguments { get; set; }
    public string? Progress { get; set; }
    public JObject? Job { get; set; }
    public bool Running { get; set; }
    public bool Failed { get; set; }
    public StringBuilder Text { get; } = new();
}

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
