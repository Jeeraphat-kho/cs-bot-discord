/**
 * ตั้งค่า PM2 — ใช้รันบอทแบบ background บนเครื่อง (auto-restart เมื่อพัง)
 *
 *   npx pm2 start ecosystem.config.cjs
 *   npx pm2 logs cscmu45-bot
 *   npx pm2 delete cscmu45-bot && npx pm2 save
 */
module.exports = {
  apps: [
    {
      name: "cscmu45-bot",
      script: "dist/index.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "300M",
      restart_delay: 5000,
      time: true,
      merge_logs: true,
      out_file: "logs/out.log",
      error_file: "logs/error.log",
      env: {
        NODE_ENV: "production",
      },
      env_production: {
        NODE_ENV: "production",
      },
    },
  ],
};
