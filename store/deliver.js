// Session-delivery message: the bare session ID first, then (optionally) a short text from config
// sent as a reply that quotes it. Plain WhatsApp messages only - no buttons, no links.
// `progress` remembers what has already gone out, so a retry never sends the ID twice.
async function sendSessionMessages(sock, jid, sessionId, replyText, progress = {}) {
    if (!progress.idMsg) progress.idMsg = await sock.sendMessage(jid, { text: sessionId });
    if (replyText && !progress.replySent) {
        await sock.sendMessage(jid, { text: replyText }, { quoted: progress.idMsg });
        progress.replySent = true;
    }
    return progress;
}

module.exports = { sendSessionMessages };
