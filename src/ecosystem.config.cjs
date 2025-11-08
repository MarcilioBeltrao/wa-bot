/** PM2 ecosystem: mantém o bot (Baileys) 24/7. */
module.exports = {
  apps: [
    {
      name: "wa-bot",
      script: "bot.js",
      args: [],
      cwd: "/root/apps/wa-bot/src",
      autorestart: true,
      max_memory_restart: "400M",
      log_date_format: "YYYY-MM-DD HH:mm:ss.SSS",
      out_file: "/root/apps/wa-bot/src/logs/wa-bot.out.log",
      error_file: "/root/apps/wa-bot/src/logs/wa-bot.err.log",
      merge_logs: true,
      env: {},
      env_production: { NODE_ENV: "production" },
      watch: false,
      ignore_watch: ["node_modules", "logs", ".cache", ".pm2"],
      exp_backoff_restart_delay: 200
      , env_file: "/root/.env"
    }
  ]
};
