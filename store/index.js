const fs = require('fs');

function juneId(num = 4) {
    let result = "";
    const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    for (let i = 0; i < num; i++) {
        result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
}

function generateRandomCode() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < 8; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

async function removeFile(FilePath) {
    if (!fs.existsSync(FilePath)) return false;
    await fs.promises.rm(FilePath, { recursive: true, force: true });
    return true;
}

// "ubuntu:Chrome" / "macos:Safari" / "windows:Edge" -> Baileys browser tuple
function parseBrowser(spec) {
    const { Browsers } = require('@whiskeysockets/baileys');
    const [os, name] = String(spec || 'ubuntu:Chrome').split(':');
    const fn = { ubuntu: Browsers.ubuntu, macos: Browsers.macOS, windows: Browsers.windows }[String(os).toLowerCase()] || Browsers.ubuntu;
    return fn(name || 'Chrome');
}

module.exports = { juneId, removeFile, generateRandomCode, parseBrowser };
