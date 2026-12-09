// Reads a forwarded Discord message as the scout's own message.
'use strict';

const { Collection, MessageReferenceType } = require('discord.js');

const FORWARD = MessageReferenceType?.Forward ?? 1;

// Discord keeps a forward's text, files and embeds in a snapshot of the original message, and the forward's reference
// points at that original, which is not a reply. The view joins the forward's own text and files with the snapshot's
// and drops the reference; any other message is returned unchanged.
function withForwardedContent(message) {
    const snapshot = message?.messageSnapshots?.first?.();
    if (!snapshot || message.reference?.type !== FORWARD) return message;
    const view = Object.create(message);
    Object.defineProperties(view, {
        content: { value: [message.content, snapshot.content].filter(Boolean).join('\n'), enumerable: true, writable: true },
        attachments: { value: new Collection([...(message.attachments || []), ...(snapshot.attachments || [])]),
            enumerable: true, writable: true },
        embeds: { value: [...(message.embeds || []), ...(snapshot.embeds || [])], enumerable: true, writable: true },
        reference: { value: null, enumerable: true, writable: true }
    });
    return view;
}

module.exports = { withForwardedContent };
