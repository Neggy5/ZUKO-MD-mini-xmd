const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const path = require("path");
const fs = require("fs");
const { useMultiFileAuthState, makeWASocket, DisconnectReason, fetchLatestBaileysVersion, Browsers } = require("baileys");
const P = require("pino");
require("dotenv").config();

const app = express();
const server = http.createServer(app);
const io = socketIo(server);
const port = process.env.PORT || 3000;

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Store active connections
const activeConnections = new Map();
const pairingCodes = new Map();

let activeSockets = 0;

// Bot configuration
const BOT_NAME = "ZUKO MD mini xmd";
const OWNER_NAME = "ZUKO MD";

// Channel JIDs (both preserved as requested)
const CHANNEL_JIDS = [
    "120363418906972955@newsletter",
    "0029VbCUOf389inrrurd6n1z@newsletter"
];
global.deletedMessagesStore = new Map();
// Default prefix
let PREFIX = process.env.PREFIX || ".";

// Serve the main page
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

// API endpoint to request pairing code
app.post("/api/pair", async (req, res) => {
    let conn;
    try {
        const { number } = req.body;
        
        if (!number) {
            return res.status(400).json({ error: "Phone number is required" });
        }

        const normalizedNumber = number.replace(/\D/g, "");
        
        const sessionDir = path.join(__dirname, "sessions", normalizedNumber);
        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, { recursive: true });
        }

        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version } = await fetchLatestBaileysVersion();
        
        conn = makeWASocket({
            logger: P({ level: "silent" }),
            printQRInTerminal: false,
            auth: state,
            version,
            browser: Browsers.macOS("Safari"),
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            markOnlineOnConnect: true,
        });

        activeConnections.set(normalizedNumber, { conn, saveCreds });
        
        setupConnectionHandlers(conn, normalizedNumber, saveCreds);

        await new Promise(resolve => setTimeout(resolve, 3000));

        const pairingCode = await conn.requestPairingCode(normalizedNumber);
        
        pairingCodes.set(normalizedNumber, { code: pairingCode, timestamp: Date.now() });

        res.json({ 
            success: true, 
            pairingCode,
            message: "Pairing code generated successfully"
        });

    } catch (error) {
        console.error("Error generating pairing code:", error);
        
        if (conn) {
            try {
                conn.ws.close();
            } catch (e) {}
        }
        
        res.status(500).json({ 
            error: "Failed to generate pairing code",
            details: error.message 
        });
    }
});

// Function to send button message
async function sendButtonMessage(conn, jid, text, buttons, quoted = null) {
    try {
        const buttonMessage = {
            text: text,
            buttons: buttons.map((btn, index) => ({
                buttonId: btn.id,
                buttonText: { displayText: btn.text },
                type: 1
            })),
            headerType: 1
        };
        
        return await conn.sendMessage(jid, buttonMessage, { quoted });
    } catch (error) {
        console.error("Error sending button message:", error);
        return null;
    }
}


// Store messages for anti-delete
async function storeMessageForAntiDelete(conn, message, from) {
    try {
        if (!message.key || !message.key.id || !message.message) return;
        
        // Skip storing if anti-delete is not enabled for this chat
        if (global.antideleteSettings) {
            const groupSettings = global.antideleteSettings.get(from);
            if (!groupSettings || !groupSettings.enabled) return;
        }
        
        const messageId = message.key.id;
        const sender = message.key.participant || message.key.remoteJid;
        let messageText = '';
        let messageType = 'Unknown';
        let media = null;
        
        // Get message text and type
        if (message.message.conversation) {
            messageText = message.message.conversation;
            messageType = 'Text';
        }
        else if (message.message.extendedTextMessage?.text) {
            messageText = message.message.extendedTextMessage.text;
            messageType = 'Text';
        }
        else if (message.message.imageMessage) {
            messageText = message.message.imageMessage.caption || '[Image]';
            messageType = 'Image';
            
            // Download image for saving
            if (groupSettings?.logMedia) {
                try {
                    const stream = await conn.downloadMediaMessage(message);
                    const buffer = await streamToBuffer(stream);
                    media = { image: buffer };
                } catch (error) {
                    console.error("Failed to download image for anti-delete:", error);
                }
            }
        }
        else if (message.message.videoMessage) {
            messageText = message.message.videoMessage.caption || '[Video]';
            messageType = 'Video';
            
            if (groupSettings?.logMedia) {
                try {
                    const stream = await conn.downloadMediaMessage(message);
                    const buffer = await streamToBuffer(stream);
                    media = { video: buffer };
                } catch (error) {
                    console.error("Failed to download video for anti-delete:", error);
                }
            }
        }
        else if (message.message.audioMessage) {
            messageText = '[Audio]';
            messageType = 'Audio';
            
            if (groupSettings?.logMedia) {
                try {
                    const stream = await conn.downloadMediaMessage(message);
                    const buffer = await streamToBuffer(stream);
                    media = { audio: buffer, mimetype: 'audio/mpeg' };
                } catch (error) {
                    console.error("Failed to download audio for anti-delete:", error);
                }
            }
        }
        else if (message.message.documentMessage) {
            messageText = message.message.documentMessage.fileName || '[Document]';
            messageType = 'Document';
            
            if (groupSettings?.logMedia) {
                try {
                    const stream = await conn.downloadMediaMessage(message);
                    const buffer = await streamToBuffer(stream);
                    media = { document: buffer, mimetype: message.message.documentMessage.mimetype, filename: message.message.documentMessage.fileName };
                } catch (error) {
                    console.error("Failed to download document for anti-delete:", error);
                }
            }
        }
        else if (message.message.stickerMessage) {
            messageText = '[Sticker]';
            messageType = 'Sticker';
            
            if (groupSettings?.logMedia) {
                try {
                    const stream = await conn.downloadMediaMessage(message);
                    const buffer = await streamToBuffer(stream);
                    media = { sticker: buffer };
                } catch (error) {
                    console.error("Failed to download sticker for anti-delete:", error);
                }
            }
        }
        
        // Store message
        global.deletedMessagesStore.set(messageId, {
            text: messageText,
            type: messageType,
            media: media,
            sender: sender,
            timestamp: Date.now()
        });
        
        // Clean up old messages (keep last 500)
        if (global.deletedMessagesStore.size > 500) {
            const oldestKey = Array.from(global.deletedMessagesStore.keys())[0];
            global.deletedMessagesStore.delete(oldestKey);
        }
        
    } catch (error) {
        console.error("Error storing message for anti-delete:", error);
    }
}

// Helper function
async function streamToBuffer(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
    });
}
// Function to send list message
async function sendListMessage(conn, jid, text, title, buttonText, sections, quoted = null) {
    try {
        const listMessage = {
            text: text,
            title: title,
            buttonText: buttonText,
            sections: sections,
            footer: BOT_NAME
        };
        
        return await conn.sendMessage(jid, listMessage, { quoted });
    } catch (error) {
        console.error("Error sending list message:", error);
        return null;
    }
}

// Function to get message text
function getMessageText(message) {
    if (message.message?.conversation) return message.message.conversation;
    if (message.message?.extendedTextMessage?.text) return message.message.extendedTextMessage.text;
    if (message.message?.buttonsResponseMessage?.selectedButtonId) return message.message.buttonsResponseMessage.selectedButtonId;
    if (message.message?.listResponseMessage?.singleSelectReply?.selectedRowId) return message.message.listResponseMessage.singleSelectReply.selectedRowId;
    return "";
}

// Subscribe to channels
async function subscribeToChannels(conn) {
    for (const channelJid of CHANNEL_JIDS) {
        try {
            console.log(`📢 Subscribing to channel: ${channelJid}`);
            
            if (conn.newsletterFollow) {
                await conn.newsletterFollow(channelJid);
            } else if (conn.followNewsletter) {
                await conn.followNewsletter(channelJid);
            } else {
                await conn.sendPresenceUpdate('available', channelJid);
            }
            
            console.log(`✅ Subscribed to ${channelJid}`);
        } catch (error) {
            console.error(`❌ Failed to subscribe to ${channelJid}:`, error.message);
        }
    }
}

// Handle incoming messages
async function handleMessage(conn, message, sessionId) {
    try {
        if (!message.message) return;
       
       await storeMessageForAntiDelete(conn, message, message.key.remoteJid);
       
        const messageText = getMessageText(message);
        const from = message.key.remoteJid;
        const isGroup = from.endsWith('@g.us');
        const isNewsletter = from.endsWith('@newsletter');
        const isPrivate = from.endsWith('@s.whatsapp.net');
        const sender = message.key.participant || message.key.remoteJid;
        
        const from = message.key.remoteJid;
        const isGroup = from.endsWith('@g.us');
        const sender = message.key.participant || message.key.remoteJid;
        
        // Check if sender is admin
        let isAdmin = false;
        if (isGroup) {
            try {
                const groupMetadata = await conn.groupMetadata(from);
                const participant = groupMetadata.participants.find(p => p.id === sender);
                isAdmin = participant?.admin === 'admin' || participant?.admin === 'superadmin';
            } catch (error) {}
        }
        
        // ANTI-LINK CHECK - Add this before processing commands
        const { default: antiLinkHandler } = require('./events/AntiLink');
        const linkHandled = await antiLinkHandler(conn, message, from, sender, isGroup, groupMetadata, isAdmin);
        
        if (linkHandled) {
            return; // Don't process commands if link was detected
        }
        
        const from = message.key.remoteJid;
        const isGroup = from.endsWith('@g.us');
        
        // AUTO-REACT - Add this after getting message text
        const { default: autoReactHandler } = require('./events/AutoReact');
        await autoReactHandler(conn, message, from, isGroup);

        // Handle button/list responses
        if (message.message?.buttonsResponseMessage || message.message?.listResponseMessage) {
            const commandName = messageText.toLowerCase();
            console.log(`📱 Button/List response: ${commandName} from ${sender}`);
            
            // You can add button handlers here
            await conn.sendMessage(from, { 
                text: `🔄 You selected: ${commandName}\n\nThis feature is being developed.` 
            }, { quoted: message });
            return;
        }

        // Check if message starts with prefix
        if (!messageText.startsWith(PREFIX)) return;

        const args = messageText.slice(PREFIX.length).trim().split(/ +/);
        const commandName = args.shift().toLowerCase();

        console.log(`🔍 Command: ${commandName} from ${isPrivate ? 'PRIVATE' : isGroup ? 'GROUP' : 'NEWSLETTER'}`);

        // Built-in commands
        switch (commandName) {
            case 'ping':
                const start = Date.now();
                await conn.sendMessage(from, { text: "🏓 Pinging..." }, { quoted: message });
                const end = Date.now();
                const responseTime = ((end - start) / 1000).toFixed(2);
                
                await conn.sendMessage(from, { 
                    text: `⚡ *${BOT_NAME}*\n\n🏓 Pong!\n⏱️ Response: ${responseTime}s\n👤 Owner: ${OWNER_NAME}`
                }, { quoted: message });
                break;

            case 'menu':
            case 'help':
                const buttons = [
                    { id: 'ping', text: '🏓 Ping' },
                    { id: 'menu', text: '📋 Menu' },
                    { id: 'owner', text: '👤 Owner' }
                ];
                
                await sendButtonMessage(conn, from, 
                    `🤖 *${BOT_NAME}*\n\n📌 Prefix: ${PREFIX}\n👤 Owner: ${OWNER_NAME}\n\nSelect an option:`, 
                    buttons, 
                    message
                );
                break;

            case 'owner':
                await conn.sendMessage(from, { 
                    text: `👤 *Owner Information*\n\nName: ${OWNER_NAME}\nBot: ${BOT_NAME}\n\n📢 Channels:\n• Channel 1\n• Channel 2`
                }, { quoted: message });
                break;

            case 'list':
                const sections = [{
                    title: "📋 Main Menu",
                    rows: [
                        { title: "Ping", description: "Check bot speed", rowId: "ping" },
                        { title: "Menu", description: "Show this menu", rowId: "menu" },
                        { title: "Owner", description: "Bot owner info", rowId: "owner" }
                    ]
                }];
                
                await sendListMessage(conn, from, "📱 *Command List*", "ZUKO MD Menu", "Tap to see commands", sections, message);
                break;

            case 'prefix':
                await conn.sendMessage(from, { 
                    text: `📌 Current prefix: ${PREFIX}\n\nTo change prefix, use: ${PREFIX}prefix <new_prefix>` 
                }, { quoted: message });
                break;

            default:
                await conn.sendMessage(from, { 
                    text: `❌ Unknown command: ${commandName}\n\nType ${PREFIX}menu to see available commands.` 
                }, { quoted: message });
                break;
        }
    } catch (error) {
        console.error("Error handling message:", error);
    }
}

// Setup connection event handlers
function setupConnectionHandlers(conn, sessionId, saveCreds) {
    conn.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        
        console.log(`Connection update for ${sessionId}:`, connection);
        
        if (connection === "open") {
            console.log(`✅ Connected: ${sessionId}`);
            console.log(`🤖 ${BOT_NAME} is active`);
            
            activeSockets++;
            io.emit("statsUpdate", { activeSockets });
            io.emit("linked", { sessionId });
            
            // Subscribe to channels
            setTimeout(async () => {
                await subscribeToChannels(conn);
                
                // Send welcome message
                try {
                    const userJid = `${conn.user.id.split(":")[0]}@s.whatsapp.net`;
                    await conn.sendMessage(userJid, { 
                        text: `🚀 *${BOT_NAME}*\n\n✅ Connected successfully!\n📌 Prefix: ${PREFIX}\n\nType *${PREFIX}menu* to get started.`
                    });
                } catch (error) {
                    console.error("Error sending welcome message:", error);
                }
            }, 3000);
        }
        
        if (connection === "close") {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            
            if (shouldReconnect) {
                console.log(`🔄 Reconnecting: ${sessionId}`);
                setTimeout(() => {
                    if (activeConnections.has(sessionId)) {
                        initializeConnection(sessionId);
                    }
                }, 5000);
            } else {
                console.log(`🔒 Logged out: ${sessionId}`);
                activeSockets = Math.max(0, activeSockets - 1);
                io.emit("statsUpdate", { activeSockets });
                activeConnections.delete(sessionId);
                io.emit("unlinked", { sessionId });
            }
        }
    });
    
    conn.ev.on("creds.update", async () => {
        if (saveCreds) {
            await saveCreds();
        }
    });
    
    // Handle incoming messages
    conn.ev.on("messages.upsert", async (m) => {
        try {
            const message = m.messages[0];
            
            // Skip own messages
            if (message.key.fromMe) return;
            
            await handleMessage(conn, message, sessionId);
        } catch (error) {
            console.error("Error processing message:", error);
        }
    });
}

// Initialize connection
async function initializeConnection(sessionId) {
    try {
        const sessionDir = path.join(__dirname, "sessions", sessionId);
        
        if (!fs.existsSync(sessionDir)) {
            console.log(`Session not found: ${sessionId}`);
            return;
        }
        
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version } = await fetchLatestBaileysVersion();
        
        const conn = makeWASocket({
            logger: P({ level: "silent" }),
            printQRInTerminal: false,
            auth: state,
            version,
            browser: Browsers.macOS("Safari"),
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            markOnlineOnConnect: true,
        });
        
        activeConnections.set(sessionId, { conn, saveCreds });
        setupConnectionHandlers(conn, sessionId, saveCreds);
        
    } catch (error) {
        console.error(`Error initializing ${sessionId}:`, error);
    }
}

// Reload existing sessions
async function reloadExistingSessions() {
    console.log("🔄 Loading existing sessions...");
    
    const sessionsDir = path.join(__dirname, "sessions");
    
    if (!fs.existsSync(sessionsDir)) {
        console.log("📁 No sessions found");
        return;
    }
    
    const sessions = fs.readdirSync(sessionsDir);
    
    for (const sessionId of sessions) {
        const sessionDir = path.join(sessionsDir, sessionId);
        const credsPath = path.join(sessionDir, "creds.json");
        
        if (fs.statSync(sessionDir).isDirectory() && fs.existsSync(credsPath)) {
            console.log(`🔄 Loading session: ${sessionId}`);
            await initializeConnection(sessionId);
        }
    }
}

// Stats broadcasting
function broadcastStats() {
    io.emit("statsUpdate", { activeSockets });
}

// Socket.io connection
io.on("connection", (socket) => {
    console.log("📊 Dashboard connected");
    socket.emit("statsUpdate", { activeSockets });
    
    socket.on("disconnect", () => {
        console.log("📊 Dashboard disconnected");
    });
});

// Start server
server.listen(port, async () => {
    console.log(`🚀 ${BOT_NAME} running on http://localhost:${port}`);
    console.log(`📌 Prefix: ${PREFIX}`);
    console.log(`📢 Channels: ${CHANNEL_JIDS.join(", ")}`);
    
    await reloadExistingSessions();
});

// Graceful shutdown
process.on("SIGINT", () => {
    console.log("\n🛑 Shutting down...");
    activeConnections.forEach((data, sessionId) => {
        try {
            data.conn.ws.close();
            console.log(`🔒 Closed: ${sessionId}`);
        } catch (error) {}
    });
    server.close(() => process.exit(0));
});