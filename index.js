// === Discord Refund Bot (MySQL versie, Node 20+) ===
import { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, PermissionFlagsBits } from "discord.js";
import express from "express";
import bodyParser from "body-parser";
import mysql from "mysql2/promise";
import { nanoid } from "nanoid";
import dotenv from "dotenv";

dotenv.config();

const TOKEN = process.env.DISCORD_TOKEN;
const OWNER = process.env.BOT_OWNER_ID;
const API_PORT = process.env.API_PORT || 3005;

if (!TOKEN) {
  console.error("❌ Geen DISCORD_TOKEN in .env gevonden");
  process.exit(1);
}

// === MySQL verbinding ===
const pool = await mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  port: process.env.DB_PORT || 3306,
  connectionLimit: 5
});

// === Tabellen aanmaken (indien niet bestaand) ===
await pool.query(`
CREATE TABLE IF NOT EXISTS licenses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  \`key\` VARCHAR(64) UNIQUE,
  owner_id VARCHAR(64),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`);
await pool.query(`
CREATE TABLE IF NOT EXISTS guilds (
  id INT AUTO_INCREMENT PRIMARY KEY,
  guild_id VARCHAR(64) UNIQUE,
  license_key VARCHAR(64),
  manager_role_id VARCHAR(64),
  channel_id VARCHAR(64),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`);
await pool.query(`
CREATE TABLE IF NOT EXISTS codes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(64) UNIQUE,
  guild_id VARCHAR(64),
  creator_id VARCHAR(64),
  payload JSON,
  used TINYINT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`);

// === Helpers ===
async function createCode(guildId, creatorId, payloadObj) {
  const code = "cd-" + nanoid(10);
  const payload = JSON.stringify(payloadObj);
  await pool.query(
    "INSERT INTO codes (code, guild_id, creator_id, payload) VALUES (?,?,?,?)",
    [code, guildId, creatorId, payload]
  );
  return { code, payload: payloadObj };
}

async function getGuildConfig(guildId) {
  const [rows] = await pool.query("SELECT * FROM guilds WHERE guild_id = ?", [guildId]);
  return rows[0];
}

// === Express REST API ===
const app = express();
app.set('trust proxy', true); // ✅ nodig om HTTPS achter nginx goed te herkennen
app.use(bodyParser.json());
app.get("/ping", (req, res) => {
  res.json({ ok: true, protocol: req.protocol });
});

app.use((req, res, next) => {
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    return next();
  } else {
    if (req.headers.host && req.headers.host.includes('localhost')) return next();
    return res.redirect('https://' + req.headers.host + req.url);
  }
});

app.post("/redeem", async (req, res) => {
  const { license_key, code, player } = req.body || {};
  if (!license_key || !code || !player)
    return res.status(400).json({ success: false, error: "license_key, code en player zijn verplicht" });

  const [licRows] = await pool.query("SELECT * FROM licenses WHERE `key` = ?", [license_key]);
  if (licRows.length === 0)
    return res.status(403).json({ success: false, error: "Ongeldige license_key" });

  const [codeRows] = await pool.query("SELECT * FROM codes WHERE code = ?", [code]);
  if (codeRows.length === 0)
    return res.status(404).json({ success: false, error: "Code niet gevonden" });
  const codeRow = codeRows[0];
  if (codeRow.used)
    return res.status(400).json({ success: false, error: "Code al gebruikt" });

  const payload = JSON.parse(codeRow.payload);
  await pool.query("UPDATE codes SET used = 1 WHERE code = ?", [code]);
  return res.json({ success: true, payload, creator_id: codeRow.creator_id, code });
});

app.listen(API_PORT || 3005, '127.0.0.1', () => 
  console.log(`🌐 API luistert intern op http://127.0.0.1:${API_PORT || 3005}`)
);

// === Discord Client ===
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

const commands = [
  new SlashCommandBuilder().setName("setup").setDescription("Configureer de bot voor deze server")
    .addStringOption(o => o.setName("license_key").setDescription("Je license key").setRequired(true))
    .addRoleOption(o => o.setName("manager_role").setDescription("Rol die codes mag maken").setRequired(true))
    .addChannelOption(o => o.setName("channel").setDescription("Kanaal voor logs").setRequired(true)),

  new SlashCommandBuilder().setName("add-license").setDescription("Voeg een nieuwe license key toe (owner only)"),

  new SlashCommandBuilder().setName("list-codes").setDescription("Toon alle actieve refund codes"),
  new SlashCommandBuilder().setName("create-money").setDescription("Maak een refund code voor geld")
    .addStringOption(o => o.setName("type").setDescription("cash of bank").setRequired(true))
    .addIntegerOption(o => o.setName("amount").setDescription("bedrag").setRequired(true)),
  new SlashCommandBuilder().setName("create-item").setDescription("Maak een refund code voor item")
    .addStringOption(o => o.setName("item_name").setDescription("item naam").setRequired(true))
    .addIntegerOption(o => o.setName("amount").setDescription("aantal").setRequired(true)),
  new SlashCommandBuilder().setName("create-car").setDescription("Maak een refund code voor auto")
    .addStringOption(o => o.setName("car_name").setDescription("autonaam").setRequired(true)),
  new SlashCommandBuilder().setName("remove-code").setDescription("Verwijder een refund code")
    .addStringOption(o => o.setName("code").setDescription("code om te verwijderen").setRequired(true))
].map(c => c.toJSON());

// === Slash-commands registreren bij servers ===
client.once("ready", async () => {
  console.log(`🤖 Ingelogd als ${client.user.tag}`);
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  const guildIds = client.guilds.cache.map(g => g.id);
  for (const guildId of guildIds) {
    await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body: commands });
    console.log(`✅ Commands geregistreerd in guild ${guildId}`);
  }
  console.log("✅ Slash commands volledig geregistreerd!");
});

// === Command-handlers ===
client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;
  const guildId = interaction.guildId;

  if (cmd === "setup") {
    const license_key = interaction.options.getString("license_key");
    const role = interaction.options.getRole("manager_role");
    const channel = interaction.options.getChannel("channel");

    const [licRows] = await pool.query("SELECT * FROM licenses WHERE `key` = ?", [license_key]);
    if (licRows.length === 0)
      return interaction.reply({ content: "❌ Ongeldige license key.", ephemeral: true });

    await pool.query(
      "INSERT INTO guilds (guild_id, license_key, manager_role_id, channel_id) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE license_key=?, manager_role_id=?, channel_id=?",
      [guildId, license_key, role.id, channel.id, license_key, role.id, channel.id]
    );

    return interaction.reply({ content: `✅ Setup voltooid!\nManager-rol: <@&${role.id}>\nKanaal: <#${channel.id}>`, ephemeral: true });
  }

  if (cmd === "add-license") {
    if (interaction.user.id !== OWNER)
      return interaction.reply({ content: "Alleen de bot-eigenaar kan dit doen.", ephemeral: true });
    const key = "lc-" + nanoid(10);
    await pool.query("INSERT INTO licenses (`key`, owner_id) VALUES (?, ?)", [key, interaction.user.id]);
    return interaction.reply({ content: `🔑 Nieuwe license aangemaakt:\n\`\`\`${key}\`\`\`\nGebruik deze bij /setup.`, ephemeral: true });
  }

  const [cfgRows] = await pool.query("SELECT * FROM guilds WHERE guild_id = ?", [guildId]);
  if (cfgRows.length === 0)
    return interaction.reply({ content: "⚠️ Deze server is nog niet geconfigureerd. Gebruik /setup.", ephemeral: true });

  const gcfg = cfgRows[0];
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const hasRole = member.roles.cache.has(gcfg.manager_role_id);
  const isAdmin = member.permissions.has(PermissionFlagsBits.Administrator);
  if (!hasRole && !isAdmin)
    return interaction.reply({ content: "🚫 Jij hebt geen rechten om dit te gebruiken.", ephemeral: true });
  if (interaction.channelId !== gcfg.channel_id)
    return interaction.reply({ content: `❌ Gebruik deze command alleen in <#${gcfg.channel_id}>`, ephemeral: true });

  if (cmd === "create-item") {
    const item = interaction.options.getString("item_name");
    const amount = interaction.options.getInteger("amount");
    const result = await createCode(guildId, interaction.user.id, { kind: "item", item, amount });
    return interaction.reply({ content: `📦 Code aangemaakt: **${result.code}** — ${amount}× ${item}` });
  }

  if (cmd === "create-money") {
    const type = interaction.options.getString("type").toLowerCase();
    const amount = interaction.options.getInteger("amount");
    if (!["cash", "bank"].includes(type))
      return interaction.reply({ content: "❌ Type moet 'cash' of 'bank' zijn.", ephemeral: true });
    const result = await createCode(guildId, interaction.user.id, { kind: "money", subtype: type, amount });
    return interaction.reply({ content: `💸 Code aangemaakt: **${result.code}** — ${amount} ${type}` });
  }

  if (cmd === "create-car") {
    const car = interaction.options.getString("car_name");
    const result = await createCode(guildId, interaction.user.id, { kind: "car", car });
    return interaction.reply({ content: `🚗 Code aangemaakt: **${result.code}** — ${car}` });
  }

  if (cmd === "list-codes") {
    const [rows] = await pool.query("SELECT code, payload, creator_id FROM codes WHERE guild_id = ? AND used = 0", [guildId]);
    if (rows.length === 0) return interaction.reply({ content: "Geen actieve codes.", ephemeral: true });
    const lines = rows.map(r => `${r.code} — ${r.payload} — door <@${r.creator_id}>`);
    return interaction.reply({ content: lines.join("\n") });
  }

  if (cmd === "remove-code") {
    const code = interaction.options.getString("code");
    const [del] = await pool.query("DELETE FROM codes WHERE code = ? AND guild_id = ?", [code, guildId]);
    if (del.affectedRows > 0) return interaction.reply({ content: "🗑️ Code verwijderd." });
    return interaction.reply({ content: "❌ Code niet gevonden.", ephemeral: true });
  }
});

client.login(TOKEN);
