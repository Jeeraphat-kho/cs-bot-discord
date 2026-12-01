import { REST, Routes } from "discord.js";
import { config, validateConfig } from "./config.js";
import { commands } from "./commands.js";

async function main(): Promise<void> {
  validateConfig();

  const body = commands.map((command) => command.data.toJSON());
  const rest = new REST({ version: "10" }).setToken(config.token);

  if (config.guildId) {
    // ลงทะเบียนแบบ guild-specific -> มีผลทันที (เหมาะกับการทดสอบ)
    const route = Routes.applicationGuildCommands(config.clientId, config.guildId);
    const result = (await rest.put(route, { body })) as Array<{ name: string }>;
    console.log(`ลงทะเบียน slash commands ของ guild ${config.guildId} สำเร็จ (${result.length} คำสั่ง)`);
  } else {
    // ลงทะเบียนแบบ global -> อาจใช้เวลาถึง 1 ชั่วโมง
    const route = Routes.applicationCommands(config.clientId);
    const result = (await rest.put(route, { body })) as Array<{ name: string }>;
    console.log(`ลงทะเบียน slash commands แบบ global สำเร็จ (${result.length} คำสั่ง)`);
  }
}

main().catch((error) => {
  console.error("ลงทะเบียนคำสั่งไม่สำเร็จ:", error);
  process.exit(1);
});
